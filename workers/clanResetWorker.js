const logger = require('../utils/logger');
const Clan = require('../models/Clan');

async function resetWeeklyPoints() {
  logger.info('[Clan Reset Worker] Initiating Weekly Morale Reset...');
  try {
    const result = await Clan.updateMany({}, { $set: { weeklyPoints: 0 } });
    logger.info(`[Clan Reset Worker] Reset complete. ${result.modifiedCount} divisions synchronized.`);
  } catch (err) {
    logger.error({ err }, '[Clan Reset Worker] Reset failed');
  }
}

function msUntilNextMondayMidnight() {
  const now = new Date();
  const next = new Date(now);
  // Days until next Monday (1); if today is Monday (1) at or past 00:00, schedule 7 days ahead
  const daysUntilMonday = (8 - now.getDay()) % 7 || 7;
  next.setDate(now.getDate() + daysUntilMonday);
  next.setHours(0, 0, 0, 0);
  return next.getTime() - now.getTime();
}

function scheduleNextReset() {
  const delay = msUntilNextMondayMidnight();
  setTimeout(async () => {
    await resetWeeklyPoints();
    scheduleNextReset();
  }, delay).unref();
}

scheduleNextReset();
logger.info('[Clan Reset Worker] Weekly reset scheduled for Monday 00:00 (in-memory timer)');

module.exports = { resetWeeklyPoints };
