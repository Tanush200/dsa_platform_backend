// Email ownership: nothing of value (session, welcome tokens, referral) is given out before it is proven.
const crypto = require('crypto');
const User = require('../models/User');
const TokenTransaction = require('../models/TokenTransaction');
const logger = require('../utils/logger');
const referralService = require('./referralService');
const { sendVerificationEmail } = require('./emailService');
const { del } = require('./redis');

const WELCOME_BONUS = 50;
const LINK_TTL_MS = 24 * 60 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;

const hashToken = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Emails a fresh link. Returns false if it could not be sent; the account can ask again. */
async function sendVerificationLink(user) {
  const token = crypto.randomBytes(32).toString('hex');
  await User.updateOne(
    { _id: user._id },
    { $set: { verificationToken: hashToken(token), verificationExpires: new Date(Date.now() + LINK_TTL_MS), verificationSentAt: new Date() } }
  );
  try {
    await sendVerificationEmail(user.email, token, user.username);
    return true;
  } catch (err) {
    logger.error({ err }, 'Verification email was not sent');
    return false;
  }
}

/** Sends another link unless one went out in the last minute. */
async function resendVerification(user) {
  if (user.isVerified) return;
  if (user.verificationSentAt && Date.now() - user.verificationSentAt.getTime() < RESEND_COOLDOWN_MS) return;
  await sendVerificationLink(user);
}

/** Call once ownership of the address is proven. Safe to call repeatedly. */
async function activateUser(userId) {
  await User.updateOne(
    { _id: userId },
    { $set: { isVerified: true }, $unset: { verificationExpires: 1 }, verificationToken: null }
  );

  // Matching on the flag means parallel requests cannot pay the bonus twice.
  const paid = await User.findOneAndUpdate(
    { _id: userId, loginBonusClaimed: { $ne: true } },
    { $set: { loginBonusClaimed: true }, $inc: { tokens: WELCOME_BONUS } },
    { returnDocument: 'after' }
  );
  if (paid) {
    await TokenTransaction.create({
      userId,
      type: 'login_bonus',
      amount: WELCOME_BONUS,
      balanceAfter: paid.tokens,
      description: `Welcome sign-up bonus (+${WELCOME_BONUS} tokens)`,
      status: 'completed',
    }).catch((err) => logger.error({ err }, 'Welcome bonus ledger error'));
  }

  const pending = await User.findOneAndUpdate(
    { _id: userId, pendingReferralCode: { $ne: null } },
    { $set: { pendingReferralCode: null } }
  );
  if (pending) {
    await referralService.processReferral(await User.findById(userId), pending.pendingReferralCode)
      .catch((err) => logger.error({ err }, 'Referral processing failed'));
  }

  await del(`user:session:${userId}`).catch(() => {});
  return User.findById(userId);
}

module.exports = { hashToken, sendVerificationLink, resendVerification, activateUser };
