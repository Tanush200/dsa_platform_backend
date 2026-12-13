const logger = require('../utils/logger');
// Daily check-in: 1 token per IST day, plus a bonus on every 7th day of an unbroken streak.
const User = require('../models/User');
const TokenTransaction = require('../models/TokenTransaction');

const CHECKIN_REWARD = 1;
const WEEK_DAYS = 7;
const WEEK_BONUS = 7;
const DAY_MS = 86400000;
const IST_MS = 5.5 * 60 * 60 * 1000;

const istDay = (now = Date.now()) => new Date(now + IST_MS).toISOString().slice(0, 10);

const bonusFor = (streak) => (streak > 0 && streak % WEEK_DAYS === 0 ? WEEK_BONUS : 0);
/** Total tokens paid for the check-in that makes the streak this long. */
const rewardFor = (streak) => CHECKIN_REWARD + bonusFor(streak);

/** The next IST midnight, as a real instant. */
const nextIstMidnight = (now = Date.now()) =>
  Math.floor((now + IST_MS) / DAY_MS + 1) * DAY_MS - IST_MS;

function checkinStatus(user, now = Date.now()) {
  const claimedToday = user.lastCheckinDay === istDay(now);
  // A streak survives until the end of the day after the last check-in.
  const alive = claimedToday || user.lastCheckinDay === istDay(now - DAY_MS);
  const streak = alive ? user.checkinStreak || 0 : 0;
  return {
    claimedToday,
    streak,
    bestStreak: user.bestCheckinStreak || 0,
    tokens: user.tokens || 0,
    // What today's claim paid, or what it will pay if not claimed yet.
    reward: rewardFor(claimedToday ? streak : streak + 1),
    weekBonus: WEEK_BONUS,
    msToNextDay: nextIstMidnight(now) - now,
  };
}

/** Claims today's token. Safe to call twice: only the first call per day pays. */
async function claimCheckin(userId, now = Date.now()) {
  const today = istDay(now);
  const yesterday = istDay(now - DAY_MS);
  const user = await User.findById(userId).select('tokens checkinStreak bestCheckinStreak lastCheckinDay');
  if (!user) return null;
  if (user.lastCheckinDay === today) return { ...checkinStatus(user, now), claimed: false };

  const streak = user.lastCheckinDay === yesterday ? (user.checkinStreak || 0) + 1 : 1;
  // Matching on the day we just read means two requests at once cannot both pay.
  const updated = await User.findOneAndUpdate(
    { _id: userId, lastCheckinDay: user.lastCheckinDay || null },
    {
      $set: { lastCheckinDay: today, checkinStreak: streak },
      $max: { bestCheckinStreak: streak },
      $inc: { tokens: rewardFor(streak) },
    },
    { returnDocument: 'after' }
  );
  if (!updated) {
    const latest = await User.findById(userId).select('tokens checkinStreak bestCheckinStreak lastCheckinDay');
    return latest && { ...checkinStatus(latest, now), claimed: false };
  }

  // The bonus gets its own wallet line so players can see it.
  const bonus = bonusFor(streak);
  const entry = (amount, balanceAfter, description) =>
    TokenTransaction.create({ userId, type: 'daily_checkin', amount, balanceAfter, description })
      .catch((err) => logger.error({ err }, 'checkin ledger error'));
  await entry(CHECKIN_REWARD, updated.tokens - bonus, `Daily check-in, day ${streak}`);
  if (bonus) await entry(bonus, updated.tokens, `${streak}-day streak bonus`);

  return { ...checkinStatus(updated, now), claimed: true };
}

module.exports = { CHECKIN_REWARD, WEEK_BONUS, rewardFor, istDay, nextIstMidnight, checkinStatus, claimCheckin };
