const logger = require('../utils/logger');
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { noCache } = require('../middleware/cache');
const User = require('../models/User');
const TokenTransaction = require('../models/TokenTransaction');
const { sendMigrationEmail, sendPasswordResetEmail } = require('../services/emailService');
const { auth: protect, verifySessionToken } = require('../middleware/auth');
const { hashToken, sendVerificationLink, resendVerification, activateUser } = require('../services/verificationService');
const firebaseAdmin = require('../lib/firebaseAdmin');
const verifyGate = require('../middleware/verifyGate');
const referralService = require('../services/referralService');
const { del } = require('../services/redis');
const {
  computeDaysRemaining,
  permanentlyDeleteUser,
} = require('../services/accountDeletionService');

const { ADMIN_EMAILS } = require('../utils/adminEmails');

const isAdminEmail = (email) => Boolean(email && ADMIN_EMAILS.has(String(email).trim().toLowerCase()));

const formatAuthUser = (user) => ({
  id: user._id,
  username: user.username,
  email: user.email,
  isVerified: user.isVerified,
  fullName: user.fullName || '',
  age: user.age || null,
  avatar: user.avatar || '',
  onboardingCompleted: Boolean(user.onboardingCompleted),
  tokens: user.tokens ?? 0,
  role: user.role,
  bannedNextSessionKey: user.bannedNextSessionKey || null,
  accountStatus: user.accountStatus || 'active',
  deletionScheduledFor: user.deletionScheduledFor || null
});

async function buildUniqueUsername(preferred, email) {
  const raw = (preferred || (email ? email.split('@')[0] : 'player'))
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_.-]/g, '') || 'player';
  let candidate = raw;
  let counter = 1;
  while (await User.findOne({ username: candidate })) {
    candidate = `${raw}_${Math.floor(1000 + Math.random() * 9000)}`;
    counter++;
    if (counter > 8) break;
  }
  return candidate;
}

router.use(noCache);

/**
 * Simple Email + Password Registration
 */
router.post('/register', async (req, res) => {
  try {
    const { username, email, password, referralCode } = req.body;
    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ message: 'Email and password must be strings.' });
    }
    const normalizedEmail = email.trim().toLowerCase();

    if (!normalizedEmail || !password) {
      return res.status(400).json({ message: 'Email and password are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ message: 'Please enter a valid email address.' });
    }
    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ message: 'Password must be between 6 and 128 characters.' });
    }

    const existingEmail = await User.findOne({ email: normalizedEmail });
    if (existingEmail) {
      return res.status(400).json({ message: 'Account already exists with this email. Please sign in.' });
    }

    const trimmedUsername = username ? String(username).trim() : '';
    if (trimmedUsername && !/^[\w .-]{2,30}$/.test(trimmedUsername)) {
      return res.status(400).json({ message: 'Username must be 2-30 letters, numbers, spaces, dots or dashes.' });
    }
    if (trimmedUsername) {
      const existingName = await User.findOne({ username: trimmedUsername });
      if (existingName) {
        return res.status(400).json({ message: 'Username already in use. Choose another or leave blank.' });
      }
    }

    // Check the code before creating anything, so a typo never costs the new user the bonus.
    if (referralCode && !(await referralService.findReferrer(referralCode))) {
      return res.status(400).json({ code: 'INVALID_REFERRAL', message: 'That referral code does not exist. Check it, or sign up without one.' });
    }

    const finalUsername = trimmedUsername || await buildUniqueUsername('', normalizedEmail);
    // No session, tokens or referral reward until the address is verified.
    const user = new User({
      username: finalUsername,
      email: normalizedEmail,
      password,
      isVerified: false,
      role: 'student',
      pendingReferralCode: referralCode ? String(referralCode).slice(0, 20) : null
    });
    await user.save();

    const emailSent = await sendVerificationLink(user);

    res.status(201).json({
      code: 'VERIFICATION_REQUIRED',
      email: user.email,
      emailSent,
      message: emailSent
        ? 'Account created. Open the link we emailed you, then sign in.'
        : 'Account created, but the verification email could not be sent. Use "Resend email".'
    });
  } catch (error) {
    logger.error({ err: error }, 'Registration error');
    res.status(500).json({ message: 'Failed to create account.' });
  }
});


router.post('/login', async (req, res) => {
  try {
    if (typeof req.body?.email !== 'string' || typeof req.body?.password !== 'string') {
      return res.status(400).json({ message: 'Email and password are required.' });
    }
    const normalizedEmail = req.body.email.trim().toLowerCase();
    const password = req.body.password;

    if (!normalizedEmail || !password) {
      return res.status(400).json({ message: 'Email and password are required.' });
    }

    const user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      return res.status(401).json({ message: 'Invalid email or password.' });
    }

    if (!user.password && user.firebaseUid) {
      const tempPass = `ELIX-${crypto.randomBytes(12).toString('base64url')}`;
      user.password = tempPass;
      await user.save();

      await sendMigrationEmail(normalizedEmail, tempPass, user.username);

      return res.status(403).json({
        code: 'MIGRATION_REQUIRED',
        message: 'Google-only account detected. A new password has been sent to your email.'
      });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid email or password.' });
    }

    if (user.accountStatus === 'pending_deletion') {
      if (user.deletionScheduledFor && new Date(user.deletionScheduledFor) <= new Date()) {
        await permanentlyDeleteUser(user._id);
        return res.status(401).json({ message: 'Account retention window expired and data was permanently deleted.' });
      }
      const daysRemaining = computeDaysRemaining(user.deletionScheduledFor);
      return res.status(403).json({
        code: 'ACCOUNT_PENDING_DELETION',
        message: `Your account is scheduled for deletion (${daysRemaining} days remaining). Restore it to sign in.`,
        deletionScheduledFor: user.deletionScheduledFor,
        daysRemaining,
      });
    }

    if (!user.isVerified) {
      return res.status(403).json({
        code: 'EMAIL_NOT_VERIFIED',
        email: user.email,
        message: 'Verify your email before signing in. Check your inbox or resend the link.'
      });
    }

    const active = user.loginBonusClaimed ? user : await activateUser(user._id);
    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '7d' });

    res.json({
      token,
      user: formatAuthUser(active)
    });
  } catch (error) {
    logger.error({ err: error }, 'Login error');
    res.status(500).json({ message: 'Authentication failure.' });
  }
});

/**
 * Google Social Login (Firebase Proxy)
 */
router.post('/google-login', async (req, res) => {
  try {
    const { idToken, referralCode } = req.body;
    if (!idToken) return res.status(400).json({ message: 'Identity token required.' });

    const decoded = await firebaseAdmin.verifyIdToken(idToken);
    const { email, name, picture, uid } = decoded;
    const normalizedEmail = email ? String(email).trim().toLowerCase() : null;

    // Without this, anyone could create a Firebase password account for someone else's
    // address and be signed in to their Peak account. GitHub only shares addresses of
    // accounts it has verified, but Firebase does not mark them as such.
    const provider = decoded.firebase?.sign_in_provider;
    if (decoded.email_verified !== true && provider !== 'github.com') {
      return res.status(403).json({ code: 'EMAIL_NOT_VERIFIED', message: 'Your email address is not verified with this sign-in provider.' });
    }
    const mayBeAdmin = decoded.email_verified === true && isAdminEmail(normalizedEmail);

    let user = normalizedEmail ? await User.findOne({ email: normalizedEmail }) : null;
    let isNewUser = false;

    if (!user) {
      if (!normalizedEmail) {
        return res.status(400).json({ message: 'Social profile does not provide a public email. Please check your GitHub/Google privacy settings.' });
      }

      isNewUser = true;

      let baseUsername = name ? name.replace(/\s+/g, '_') : normalizedEmail.split('@')[0];
      let finalUsername = baseUsername;
      let counter = 1;

      while (await User.findOne({ username: finalUsername })) {
        finalUsername = `${baseUsername}_${Math.floor(Math.random() * 9999)}`;
        counter++;
        if (counter > 5) break;
      }

      user = new User({
        username: finalUsername,
        email: normalizedEmail,
        isVerified: true,
        role: mayBeAdmin ? 'admin' : 'student',
        firebaseUid: uid,
        ...(name ? { nickname: name } : {}),
        fullName: name || "",
        tokens: 50,
        loginBonusClaimed: true
      });
      await user.save();

      await TokenTransaction.create({
        userId: user._id,
        type: 'login_bonus',
        amount: 50,
        balanceAfter: user.tokens,
        description: 'Welcome login bonus (+50 tokens)',
        status: 'completed'
      });

      if (referralCode) {
        const referral = await referralService.processReferral(user, referralCode).catch(err => {
          logger.error({ err }, 'Initial referral processing failed');
          return null;
        });
        if (referral?.success) user.tokens = referral.tokens;
      }
    } else {
      let dirty = false;
      if (!user.isVerified) {
        // Whoever set this password never proved they own the address.
        user.password = undefined;
        user.passwordChangedAt = new Date();
        dirty = true;
      }
      if (mayBeAdmin && user.role !== 'admin') {
        user.role = 'admin';
        dirty = true;
      }
      if (dirty) {
        await user.save();
        await del(`user:session:${user._id}`).catch(() => {});
      }
      if (!user.isVerified || !user.loginBonusClaimed) user = await activateUser(user._id);
    }

    if (user.accountStatus === 'pending_deletion') {
      if (user.deletionScheduledFor && new Date(user.deletionScheduledFor) <= new Date()) {
        await permanentlyDeleteUser(user._id);
        return res.status(401).json({ message: 'Account retention window expired and data was permanently deleted.' });
      }
      const daysRemaining = computeDaysRemaining(user.deletionScheduledFor);
      return res.status(403).json({
        code: 'ACCOUNT_PENDING_DELETION',
        message: `Your account is scheduled for deletion (${daysRemaining} days remaining). Restore it to sign in.`,
        deletionScheduledFor: user.deletionScheduledFor,
        daysRemaining,
      });
    }

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '7d' });

    res.json({
      token,
      isNewUser,
      user: formatAuthUser(user)
    });
  } catch (error) {
    logger.error({ err: error }, 'Google logic failure');
    res.status(401).json({ message: 'Identity verification failed. Google rejection.' });
  }
});



router.get('/verify-email/:token', async (req, res) => {
  try {
    const user = await User.findOne({
      verificationToken: hashToken(String(req.params.token)),
      verificationExpires: { $gt: new Date() }
    });
    if (!user) {
      return res.status(400).json({ message: 'This link is invalid or has expired. Sign in to get a new one.' });
    }

    await activateUser(user._id);
    res.json({ message: 'Email verified. You can sign in now.' });
  } catch (error) {
    logger.error({ err: error }, 'Email verification error');
    res.status(500).json({ message: 'Verification failure.' });
  }
});

/** Public, because an unverified account cannot sign in. A login token works too. */
router.post('/resend-verification', async (req, res) => {
  try {
    let user = null;
    const bearer = req.header('Authorization')?.split(' ')[1];
    if (typeof req.body?.email === 'string') {
      user = await User.findOne({ email: req.body.email.trim().toLowerCase() });
    } else if (bearer) {
      try {
        user = await User.findById(verifySessionToken(bearer).id);
      } catch {
        return res.status(401).json({ message: 'Session expired. Please sign in again.' });
      }
    } else {
      return res.status(400).json({ message: 'Email is required.' });
    }

    if (user) await resendVerification(user);

    // Same answer either way, so this cannot be used to find out who has an account.
    res.json({ message: 'If that account still needs verifying, a link is on its way. You can request one per minute.' });
  } catch (error) {
    logger.error({ err: error }, 'Resend verification error');
    res.status(500).json({ message: 'Could not send the email. Try again.' });
  }
});



router.post('/forgot-password', async (req, res) => {
  try {
    if (typeof req.body?.email !== 'string') {
      return res.status(400).json({ message: 'Valid email is required.' });
    }
    const normalizedEmail = req.body.email.trim().toLowerCase();
    if (!normalizedEmail) {
      return res.status(400).json({ message: 'Valid email is required.' });
    }
    const user = await User.findOne({ email: normalizedEmail });

    if (!user) {
      return res.json({ message: 'If an account exists, an override protocol has been transmitted.' });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    user.resetPasswordToken = hashToken(resetToken);
    user.resetPasswordExpires = Date.now() + 3600000;
    await user.save();

    await sendPasswordResetEmail(user.email, resetToken, user.username);

    res.json({ message: 'Override protocol transmitted. Check your inbox.' });
  } catch (error) {
    res.status(500).json({ message: 'Override request failed.' });
  }
});

/**
 * Reset Password (Execute Override)
 */
router.post('/reset-password', async (req, res) => {
  try {
    const { token, password } = req.body;
    if (typeof token !== 'string' || !/^[a-f0-9]{32,128}$/i.test(token.trim())) {
      return res.status(400).json({ message: 'Override token invalid or expired.' });
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ message: 'Password must be between 6 and 128 characters.' });
    }

    const user = await User.findOne({
      resetPasswordToken: hashToken(token.trim()),
      resetPasswordExpires: { $gt: Date.now() }
    });

    if (!user) {
      return res.status(400).json({ message: 'Override token invalid or expired.' });
    }

    user.password = password;
    user.passwordChangedAt = new Date();
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;
    await user.save();
    await del(`user:session:${user._id}`).catch(() => {});
    if (!user.isVerified) await activateUser(user._id);

    res.json({ message: 'Access Secret successfully synchronized. You may now log in.' });
  } catch (error) {
    res.status(500).json({ message: 'Access reset failed.' });
  }
});

router.post('/logout', (req, res) => {
  res.json({ message: 'Logged out from Arena persistence layer.' });
});

router.get('/socket-token', protect, verifyGate, async (req, res) => {
  try {
    const token = jwt.sign(
      {
        id: req.user._id,
        username: req.user.username,
        type: 'socket_admission'
      },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    res.json({ token });
  } catch (err) {
    res.status(500).json({ message: 'Uplink generation failed.' });
  }
});

module.exports = router;
