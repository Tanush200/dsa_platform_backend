const logger = require('../utils/logger');
const QuizSession = require('../models/QuizSession');
const QuizEntry = require('../models/QuizEntry');
const { finalizeSessionResults, ensureSessionDoc } = require('../controllers/quizController');
const { getCurrentScheduleState } = require('../utils/quizSchedule');
const { sendFcmToAllUsers, sendFcmToUserIds } = require('../services/pushNotificationService');

async function checkLobbyPushNotifications() {
  try {
    const now = new Date();
    const schedule = getCurrentScheduleState(now);
    if (schedule.phase !== 'LOBBY' || !schedule.activeSession) {
      return;
    }

    const { dateStr, slot, sessionKey, title } = schedule.activeSession;
    await ensureSessionDoc(dateStr, slot);

    const claimed = await QuizSession.findOneAndUpdate(
      {
        sessionKey,
        lobbyPushSent: { $ne: true },
        startTime: { $gt: now },
      },
      { $set: { lobbyPushSent: true } },
      { returnDocument: 'after' }
    );

    if (!claimed) return;

    const cleanTitle = String(title || 'GS Arena').replace(/\s*\([^)]*\)\s*/g, '').trim();
    const res = await sendFcmToAllUsers({
      title: `Waiting Lobby Open — ${cleanTitle}`,
      body: '15 minutes left! Join now with 7 tokens or watch an ad — Top 100 win rewards up to 600 tokens.',
      data: {
        screen: 'home',
        sessionKey,
        type: 'lobby_open',
      },
    });
    logger.info({ result: res }, `[Quiz Worker] Lobby push for ${sessionKey}`);
  } catch (err) {
    logger.error({ err }, '[Quiz Worker] Lobby push error');
  }
}

async function checkPendingQuizResults() {
  try {
    const now = new Date();
    const pendingSessions = await QuizSession.find({
      resultAt: { $lte: now },
      rewardsDistributed: false,
    }).select('sessionKey title');

    for (const s of pendingSessions) {
      await finalizeSessionResults(s.sessionKey);

      const claimedPush = await QuizSession.findOneAndUpdate(
        { sessionKey: s.sessionKey, resultPushSent: { $ne: true } },
        { $set: { resultPushSent: true } },
        { returnDocument: 'after' }
      );
      if (claimedPush) {
        const entries = await QuizEntry.find({ sessionKey: s.sessionKey })
          .select('userId')
          .lean();
        const userIds = entries.map((e) => e.userId);
        if (userIds.length > 0) {
          const cleanTitle = String(s.title || 'GS Arena').replace(/\s*\([^)]*\)\s*/g, '').trim();
          await sendFcmToUserIds({
            userIds,
            title: `Results Unlocked — ${cleanTitle}`,
            body: 'Session rankings and Top-100 token rewards are live. Check your rank now!',
            data: {
              screen: 'ranking',
              sessionKey: s.sessionKey,
              type: 'results_out',
            },
          });
        }
      }
    }
  } catch (err) {
    logger.error({ err }, '[Quiz Worker] Finalize check error');
  }
}

setInterval(() => {
  checkLobbyPushNotifications().catch((err) => logger.error({ err }, 'quizWorker error'));
  checkPendingQuizResults().catch((err) => logger.error({ err }, 'quizWorker error'));
}, 30 * 1000).unref();

logger.info('[Quiz Worker] Scheduled GS session finalizer & FCM lobby alerts active (30s interval)');

module.exports = { checkPendingQuizResults, checkLobbyPushNotifications };
