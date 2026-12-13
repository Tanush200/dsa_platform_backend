const logger = require('../utils/logger');
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { noCache } = require('../middleware/cache');

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isSafeHttpUrl = (val) => {
  if (!val) return true;
  try {
    const parsed = new URL(val.startsWith('http://') || val.startsWith('https://') ? val : `https://${val}`);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};


router.use(noCache);
const { ADMIN_EMAILS } = require('../utils/adminEmails');
const { sendVerificationLink } = require('../services/verificationService');

const User = require('../models/User');
const { auth, admin, verifySessionToken, isStaleToken } = require('../middleware/auth');
const { del } = require('../services/redis');
const {
  RETENTION_DAYS,
  formatDeletionRecord,
  scheduleUserDeletion,
  restoreUserAccount,
  permanentlyDeleteUser,
  purgeExpiredPendingDeletions,
} = require('../services/accountDeletionService');

async function resolveVerifiedUser(req) {
  const bearer = req.header('Authorization')?.split(' ')[1];
  if (bearer) {
    try {
      const decoded = verifySessionToken(bearer);
      const user = await User.findById(decoded.id);
      if (!user) return { errorStatus: 404, errorMessage: 'Account not found.' };
      if (isStaleToken(decoded, user)) throw new Error('stale');
      return { user, via: 'token' };
    } catch {
      return { errorStatus: 401, errorMessage: 'Session expired. Please use email and password.' };
    }
  }

  if (typeof req.body?.email !== 'string' || typeof req.body?.password !== 'string') {
    return { errorStatus: 400, errorMessage: 'Registered email and password are required.' };
  }
  const email = req.body.email.trim().toLowerCase();
  const password = req.body.password;
  if (!email || !password) {
    return { errorStatus: 400, errorMessage: 'Registered email and password are required.' };
  }

  const user = await User.findOne({ email });
  if (!user) {
    return { errorStatus: 401, errorMessage: 'Invalid email or password.' };
  }
  const ok = await user.comparePassword(password);
  if (!ok) {
    return { errorStatus: 401, errorMessage: 'Invalid email or password.' };
  }
  return { user, via: 'credentials' };
}

router.get('/me', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id)
      .select('-password -solveHistory -verificationToken -resetPasswordToken -resetPasswordExpires')
      .populate('clanId', 'slug name tag');
    res.json(user);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

/**
 * POST /api/user/request-deletion
 * Marks an account as pending_deletion for 90 days and sends it to the admin queue.
 */
router.post('/request-deletion', async (req, res) => {
  try {
    const resolved = await resolveVerifiedUser(req);
    if (resolved.errorStatus) {
      return res.status(resolved.errorStatus).json({ message: resolved.errorMessage });
    }

    const { user, via } = resolved;
    if (user.role === 'admin') {
      return res.status(400).json({ message: 'Admin accounts cannot be scheduled for self-deletion.' });
    }

    const reason = String(req.body?.reason || '').trim();
    const source = req.body?.source || (via === 'token' ? 'mobile' : 'web');

    await scheduleUserDeletion(user, { reason, source });

    res.json({
      message: `Account scheduled for deletion. Your request has been sent to Peak Admin and your data will be permanently deleted after ${RETENTION_DAYS} days unless restored.`,
      record: formatDeletionRecord(user),
    });
  } catch (err) {
    logger.error({ err }, 'Request deletion error');
    res.status(500).json({ message: 'Failed to schedule account deletion.' });
  }
});

/**
 * POST /api/user/restore-account
 * Restores a pending_deletion account if within the 90-day retention window.
 */
router.post('/restore-account', async (req, res) => {
  try {
    const resolved = await resolveVerifiedUser(req);
    if (resolved.errorStatus) {
      return res.status(resolved.errorStatus).json({ message: resolved.errorMessage });
    }

    const { user } = resolved;
    if (!user.isVerified) {
      return res.status(403).json({ code: 'EMAIL_NOT_VERIFIED', email: user.email, message: 'Verify your email before signing in.' });
    }
    if (user.accountStatus !== 'pending_deletion') {
      const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '7d' });
      return res.json({
        message: 'Your Peak account is already active.',
        token,
        user: {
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
          accountStatus: 'active',
        },
      });
    }

    if (user.deletionScheduledFor && new Date(user.deletionScheduledFor) <= new Date()) {
      await permanentlyDeleteUser(user._id);
      return res.status(410).json({
        message: `The ${RETENTION_DAYS}-day restore window expired and the account was permanently deleted.`,
      });
    }

    await restoreUserAccount(user);
    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '7d' });

    res.json({
      message: 'Welcome back! Your Peak account and tokens have been restored.',
      token,
      user: {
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
        accountStatus: 'active',
      },
    });
  } catch (err) {
    logger.error({ err }, 'Restore account error');
    res.status(500).json({ message: 'Failed to restore account.' });
  }
});

/**
 * GET /api/user/admin/deletion-requests
 * Lists accounts awaiting 90-day deletion for Admin review.
 */
router.get('/admin/deletion-requests', auth, admin, async (req, res) => {
  try {
    await purgeExpiredPendingDeletions();

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 50)) : 10;
    const skip = (page - 1) * limit;

    const filter = { accountStatus: 'pending_deletion' };
    const [users, total] = await Promise.all([
      User.find(filter)
        .select('username fullName email tokens accountStatus deletionRequestedAt deletionScheduledFor deletionReason deletionRequestedSource')
        .sort({ deletionRequestedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      User.countDocuments(filter),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.json({
      requests: users.map(formatDeletionRecord),
      retentionDays: RETENTION_DAYS,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasMore: page < totalPages,
      },
    });
  } catch (err) {
    logger.error({ err }, 'Admin deletion requests list error');
    res.status(500).json({ message: 'Failed to load deletion requests.' });
  }
});

/**
 * POST /api/user/admin/deletion-requests/:userId/restore
 * Admin restores a pending-deletion account.
 */
router.post('/admin/deletion-requests/:userId/restore', auth, admin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ message: 'Invalid user ID.' });
    }
    const user = await User.findById(req.params.userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found or already permanently deleted.' });
    }
    await restoreUserAccount(user);
    res.json({
      message: `Account for ${user.email} has been restored to active status.`,
      record: formatDeletionRecord(user),
    });
  } catch (err) {
    logger.error({ err }, 'Admin restore account error');
    res.status(500).json({ message: 'Failed to restore account.' });
  }
});

/**
 * DELETE /api/user/admin/deletion-requests/:userId
 * Admin immediately purges a pending-deletion account.
 */
router.delete('/admin/deletion-requests/:userId', auth, admin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ message: 'Invalid user ID.' });
    }
    const target = await User.findById(req.params.userId).select('email role');
    if (!target) {
      return res.status(404).json({ message: 'User not found or already deleted.' });
    }
    if (target.role === 'admin') {
      return res.status(400).json({ message: 'Cannot purge an admin account.' });
    }
    await permanentlyDeleteUser(req.params.userId);
    res.json({ message: `User ${target.email} permanently deleted.` });
  } catch (err) {
    logger.error({ err }, 'Admin immediate purge error');
    res.status(500).json({ message: 'Failed to purge user account.' });
  }
});

router.get('/solve-history', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('solveHistory currentStreak maxStreak lastSolvedDate');

    if (user && user.lastSolvedDate && user.currentStreak > 0) {
      const istNow = new Date();
      const istTodayStr = istNow.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

      const lastSolved = new Date(user.lastSolvedDate);
      const lastSolvedStr = lastSolved.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

      if (istTodayStr !== lastSolvedStr) {
        const yesterday = new Date(istNow);
        yesterday.setDate(yesterday.getDate() - 1);
        const istYesterdayStr = yesterday.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

        if (lastSolvedStr !== istYesterdayStr) {
          user.currentStreak = 0;
          await user.save();
        }
      }
    }

    res.json(user);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/onboarding', auth, async (req, res) => {
  try {
    const { fullName, age } = req.body;
    const trimmedName = String(fullName || '').trim();
    const numericAge = Number(age);

    if (trimmedName.length < 2 || trimmedName.length > 60) {
      return res.status(400).json({ message: 'Please enter your full name (2-60 characters).' });
    }
    if (!Number.isInteger(numericAge) || numericAge < 10 || numericAge > 100) {
      return res.status(400).json({ message: 'Please enter a valid age between 10 and 100.' });
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      {
        fullName: trimmedName,
        age: numericAge,
        onboardingCompleted: true,
      },
      { returnDocument: 'after' }
    ).select('-password -solveHistory');

    if (user) {
      await del(`user:session:${req.user.id}`).catch(() => {});
    }

    res.json({
      message: 'Onboarding completed',
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        isVerified: user.isVerified,
        fullName: user.fullName,
        age: user.age,
        avatar: user.avatar || '',
        onboardingCompleted: user.onboardingCompleted,
        tokens: user.tokens ?? 0,
        role: user.role,
        bannedNextSessionKey: user.bannedNextSessionKey || null,
      },
    });
  } catch (err) {
    logger.error({ err }, 'Onboarding update error');
    res.status(500).json({ message: 'Failed to save onboarding details' });
  }
});

// Ids of the avatars bundled with the app (ElixMobile/components/Avatar.tsx).
const AVATAR_IDS = ['fox', 'owl', 'tiger', 'panda', 'elephant', 'peacock', 'frog', 'cat', 'bear', 'rabbit', 'penguin', 'lion'];

router.put('/profile', auth, async (req, res) => {
  try {
    const trimmedName = String(req.body?.fullName || '').trim();
    const numericAge = Number(req.body?.age);
    const avatar = String(req.body?.avatar || '');

    if (trimmedName.length < 2 || trimmedName.length > 60) {
      return res.status(400).json({ message: 'Please enter your full name (2-60 characters).' });
    }
    if (!Number.isInteger(numericAge) || numericAge < 10 || numericAge > 100) {
      return res.status(400).json({ message: 'Please enter a valid age between 10 and 100.' });
    }
    if (avatar && !AVATAR_IDS.includes(avatar)) {
      return res.status(400).json({ message: 'Please choose one of the available avatars.' });
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { fullName: trimmedName, age: numericAge, avatar },
      { returnDocument: 'after' }
    ).select('fullName age avatar');

    if (!user) {
      return res.status(404).json({ message: 'Account not found.' });
    }
    await del(`user:session:${req.user.id}`).catch(() => {});

    res.json({
      message: 'Profile updated',
      user: { fullName: user.fullName, age: user.age, avatar: user.avatar },
    });
  } catch (err) {
    logger.error({ err }, 'Profile update error');
    res.status(500).json({ message: 'Failed to save your profile.' });
  }
});

router.put('/timeline', auth, async (req, res) => {
  try {
    const parsedDays = Number(req.body?.durationDays);
    if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
      return res.status(400).json({ message: 'durationDays must be an integer between 1 and 3650.' });
    }
    const user = await User.findByIdAndUpdate(
      req.user.id,
      {
        targetDurationDays: parsedDays,
        startDate: new Date()
      },
      { returnDocument: 'after' }
    ).select('-password');

    await del(`user:session:${req.user.id}`).catch(() => {});
    res.json(user);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/nickname', auth, async (req, res) => {
  try {
    const { nickname } = req.body;
    if (typeof nickname !== 'string' || nickname.length < 3 || nickname.length > 15) {
      return res.status(400).json({ message: 'Nickname must be between 3 and 15 characters' });
    }

    if (!/^[a-zA-Z0-9_]+$/.test(nickname)) {
      return res.status(400).json({ message: 'Nickname can only contain letters, numbers, and underscores' });
    }

    const existing = await User.findOne({
      nickname: { $regex: new RegExp(`^${escapeRegex(nickname)}$`, 'i') },
      _id: { $ne: req.user.id }
    });
    if (existing) {
      return res.status(409).json({ message: 'This nickname is already taken. Please choose another.' });
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { nickname },
      { returnDocument: 'after' }
    ).select('-password');
    if (user) {
      await del(`user:session:${req.user.id}`).catch(() => { });
    }

    res.json(user);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/email', auth, async (req, res) => {
  try {
    if (typeof req.body?.email !== 'string') {
      return res.status(400).json({ message: 'Valid email is required' });
    }
    const cleanEmail = req.body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ message: 'Valid email is required' });
    }

    // Changing the sign-in address takes over the account, so prove knowledge of the password.
    const current = await User.findById(req.user.id);
    if (typeof req.body.password !== 'string' || !current || !(await current.comparePassword(req.body.password))) {
      return res.status(403).json({ message: 'Enter your current password to change your email.' });
    }
    const reserved = [current.email, cleanEmail].some((e) => ADMIN_EMAILS.has(e));
    if (reserved) {
      return res.status(400).json({ message: 'This email address cannot be used.' });
    }

    const existingUser = await User.findOne({ email: cleanEmail, _id: { $ne: req.user.id } });
    if (existingUser) {
      return res.status(400).json({ message: 'Email already in use' });
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      {
        email: cleanEmail,
        isVerified: false,
      },
      { returnDocument: 'after' }
    ).select('-password');

    if (user) {
      await del(`user:session:${req.user.id}`).catch(() => { });
    }

    if (user) await sendVerificationLink(user);

    res.json({
      message: 'Uplink updated. Please verify your new address via your dashboard or inbox.',
      user
    });
  } catch (err) {
    logger.error({ err }, 'Email update error');
    res.status(500).json({ message: 'Server error' });
  }
});


router.put('/profile-meta', auth, async (req, res) => {
  try {
    const allowed = ['bio', 'githubHandle', 'linkedinHandle', 'portfolioUrl', 'languages', 'skills'];
    const updates = {};

    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        if (key === 'portfolioUrl') {
          const rawUrl = String(req.body[key]).trim().substring(0, 300);
          if (rawUrl && !isSafeHttpUrl(rawUrl)) {
            return res.status(400).json({ message: 'Portfolio URL must use http:// or https://.' });
          }
          updates.portfolioUrl = rawUrl;
        } else if (Array.isArray(req.body[key])) {
          updates[key] = req.body[key].slice(0, 10).map(s => String(s).trim()).filter(Boolean);
        } else {
          updates[key] = String(req.body[key]).trim().substring(0, 300);
        }
      }
    }

    const user = await User.findByIdAndUpdate(
      req.user.id,
      updates,
      { returnDocument: 'after' }
    ).select('-password -solveHistory');

    if (req.user.id) {
      await del(`user:session:${req.user.id}`).catch(() => { });
    }

    res.json(user);
  } catch (err) {
    logger.error({ err }, 'Profile meta update error');
    res.status(500).json({ message: 'Server error' });
  }
});


router.post('/fcm-token', auth, async (req, res) => {
  try {
    const rawToken = typeof req.body?.fcmToken === 'string' ? req.body.fcmToken.trim() : '';
    const platform = ['android', 'ios', 'web'].includes(req.body?.platform)
      ? req.body.platform
      : 'android';

    if (!rawToken || rawToken.length > 512) {
      return res.status(400).json({ message: 'Valid fcmToken is required.' });
    }

    // Remove this device token from any other user or stale entry on this user
    await User.updateMany(
      { 'fcmTokens.token': rawToken },
      { $pull: { fcmTokens: { token: rawToken } } }
    );

    await User.findByIdAndUpdate(req.user._id, {
      $push: {
        fcmTokens: {
          $each: [{ token: rawToken, platform, updatedAt: new Date() }],
          $slice: -5,
        },
      },
    });

    res.json({ success: true });
  } catch (err) {
    logger.error({ err }, 'FCM token save error');
    res.status(500).json({ message: 'Failed to save notification token.' });
  }
});

router.delete('/fcm-token', auth, async (req, res) => {
  try {
    const rawToken = typeof req.body?.fcmToken === 'string' ? req.body.fcmToken.trim() : '';
    if (rawToken) {
      await User.findByIdAndUpdate(req.user._id, {
        $pull: { fcmTokens: { token: rawToken } },
      });
    } else {
      await User.findByIdAndUpdate(req.user._id, { $set: { fcmTokens: [] } });
    }
    res.json({ success: true });
  } catch (err) {
    logger.error({ err }, 'FCM token delete error');
    res.status(500).json({ message: 'Failed to remove notification token.' });
  }
});

router.delete('/me', auth, async (req, res) => {
  try {
    const userId = req.user.id;

    const Progress = require('../models/Progress');
    const DuelProfile = require('../models/DuelProfile');
    const Referral = require('../models/Referral');

    await Promise.all([
      Progress.deleteMany({ userId }),
      DuelProfile.findOneAndDelete({ userId }),
      Referral.deleteMany({ $or: [{ referrer: userId }, { referred: userId }] }),
      User.findByIdAndDelete(userId)
    ]);

    if (req.user.id) {
      await del(`user:session:${req.user.id}`).catch(() => { });
    }

    res.json({ message: 'Identity purged from the Arena. Your data has been erased.' });
  } catch (err) {
    logger.error({ err }, 'Erasure failure');
    res.status(500).json({ message: 'Failed to purge identity. Critical system error.' });
  }
});


router.get('/profile/:nickname', async (req, res) => {
  try {
    const rawNickname = String(req.params.nickname || '').trim();
    if (!rawNickname || rawNickname.length > 40) {
      return res.status(400).json({ message: 'Invalid nickname.' });
    }
    const user = await User.findOne({
      nickname: { $regex: new RegExp(`^${escapeRegex(rawNickname)}$`, 'i') }
    }).select('nickname bio githubHandle linkedinHandle portfolioUrl languages skills solveHistory currentStreak maxStreak lastSolvedDate');

    if (!user) {
      return res.status(404).json({ message: 'Profile not found. This operator does not exist in the Arena.' });
    }

    const Progress = require('../models/Progress');
    const Problem = require('../models/Problem');

    const [progress, problems, duelProfile] = await Promise.all([
      Progress.find({ userId: user._id }).select('problemId status -_id').lean(),
      Problem.find({}).select('_id title topic difficulty').lean(),
      require('../models/DuelProfile').findOne({ user: user._id })
        .select('survivalElo survivalRank survivalWins survivalLosses survivalBestStreak survivalTotalDuels')
        .lean(),
    ]);

    const solvedIds = new Set(progress.filter(p => p.status === 'Solved').map(p => String(p.problemId)));

    const calcDiff = (diff) => {
      const total = problems.filter(p => p.difficulty === diff).length;
      const solved = problems.filter(p => p.difficulty === diff && solvedIds.has(String(p._id))).length;
      return { solved, total };
    };
    const statsBreakdown = [
      { label: 'Easy', ...calcDiff('Easy') },
      { label: 'Medium', ...calcDiff('Medium') },
      { label: 'Hard', ...calcDiff('Hard') },
    ];

    const topicMap = {};
    problems.forEach(p => {
      const t = p.topic || 'General';
      if (!topicMap[t]) topicMap[t] = { name: t, total: 0, solved: 0 };
      topicMap[t].total++;
      if (solvedIds.has(String(p._id))) topicMap[t].solved++;
    });
    const topicBreakdown = Object.values(topicMap).sort((a, b) => a.name.localeCompare(b.name));

    res.json({
      user: {
        nickname: user.nickname,
        bio: user.bio || '',
        githubHandle: user.githubHandle || '',
        linkedinHandle: user.linkedinHandle || '',
        portfolioUrl: user.portfolioUrl || '',
        languages: user.languages || [],
        skills: user.skills || [],
      },
      solveHistory: user.solveHistory || [],
      currentStreak: user.currentStreak || 0,
      maxStreak: user.maxStreak || 0,
      totalSolved: solvedIds.size,
      totalProblems: problems.length,
      statsBreakdown,
      topicBreakdown,
      duelProfile: duelProfile || {
        survivalElo: 1000,
        survivalRank: 'Recruit',
        survivalWins: 0,
        survivalLosses: 0,
        survivalBestStreak: 0,
        survivalTotalDuels: 0
      }
    });
  } catch (err) {
    logger.error({ err }, 'Public profile error');
    res.status(500).json({ message: 'Server error' });
  }
});


module.exports = router;
