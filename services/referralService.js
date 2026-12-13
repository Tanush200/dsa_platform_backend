// A referral pays both people once, when a new account uses someone's code.
const User = require('../models/User');
const Referral = require('../models/Referral');
const TokenTransaction = require('../models/TokenTransaction');
const logger = require('../utils/logger');
const { del } = require('./redis');
const { cleanCode } = require('./referralCode');

const REFERRAL_REWARD = 100;

/** Treats dot and +tag variants of one Gmail address as the same person. */
const normalizeEmail = (email) => {
  if (!email) return '';
  const [local, domain] = email.toLowerCase().split('@');
  let base = local.split('+')[0];
  if (domain === 'gmail.com') {
    base = base.replace(/\./g, '');
  }
  return `${base}@${domain}`;
};

/** First name only: this is shown to people who are not signed in. */
const displayName = (user) => String(user?.fullName || user?.username || 'a Peak player').trim().split(/[\s_]+/)[0];

async function findReferrer(code) {
  const referralCode = cleanCode(code);
  if (referralCode.length !== 8) return null;
  const referrer = await User.findOne({ referralCode });
  return referrer && referrer.accountStatus !== 'pending_deletion' ? referrer : null;
}

async function processReferral(referredUser, code) {
  const fail = (reason) => ({ success: false, reason });
  if (!code) return fail('Enter a referral code.');

  const referrer = await findReferrer(code);
  if (!referrer) return fail('That referral code does not exist.');
  if (String(referrer._id) === String(referredUser._id)) return fail('You cannot use your own code.');
  if (referredUser.referredBy) return fail('You have already used a referral code.');
  if (String(referrer.referredBy || '') === String(referredUser._id)) {
    return fail('You cannot use the code of someone you invited.');
  }
  if (normalizeEmail(referrer.email) === normalizeEmail(referredUser.email)) {
    logger.warn({ ref: referrer._id, user: referredUser._id }, 'Suspicious referral: email match');
    return fail('This code cannot be used on this account.');
  }

  try {
    // `referred` is unique, so only one request can ever get past this line.
    await Referral.create({ referrer: referrer._id, referred: referredUser._id, tokensAwarded: REFERRAL_REWARD });
  } catch (err) {
    if (err.code === 11000) return fail('You have already used a referral code.');
    throw err;
  }

  const [joined, inviter] = await Promise.all([
    User.findByIdAndUpdate(
      referredUser._id,
      { $set: { referredBy: referrer._id }, $inc: { tokens: REFERRAL_REWARD } },
      { returnDocument: 'after' }
    ),
    User.findByIdAndUpdate(
      referrer._id,
      { $inc: { tokens: REFERRAL_REWARD, referralCount: 1 } },
      { returnDocument: 'after' }
    ),
  ]);

  const entry = (user, description) => ({
    userId: user._id,
    type: 'referral_bonus',
    amount: REFERRAL_REWARD,
    balanceAfter: user.tokens,
    description,
  });
  await Promise.all([
    TokenTransaction.create(entry(joined, `Referral bonus: joined with ${displayName(referrer)}'s code`)),
    TokenTransaction.create(entry(inviter, `Referral bonus: ${displayName(referredUser)} joined with your code`)),
    del(`user:session:${joined._id}`),
    del(`user:session:${inviter._id}`),
  ]).catch((err) => logger.error(err, 'Referral ledger or cache update failed'));

  logger.info({ ref: referrer._id, user: referredUser._id }, 'Referral bonus awarded');
  return { success: true, referrerName: displayName(referrer), reward: REFERRAL_REWARD, tokens: joined.tokens };
}

module.exports = { REFERRAL_REWARD, processReferral, findReferrer, normalizeEmail, displayName };
