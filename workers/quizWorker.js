const QuizSession = require('../models/QuizSession');
const { finalizeSessionResults } = require('../controllers/quizController');

async function checkPendingQuizResults() {
  try {
    const now = new Date();
    const pendingSessions = await QuizSession.find({
      resultAt: { $lte: now },
      rewardsDistributed: false,
    }).select('sessionKey');

    for (const s of pendingSessions) {
      await finalizeSessionResults(s.sessionKey);
    }
  } catch (err) {
    console.error('[Quiz Worker] Finalize check error:', err);
  }
}

setInterval(() => {
  checkPendingQuizResults().catch(console.error);
}, 30 * 1000).unref();

console.log('[Quiz Worker] Scheduled GS session finalizer active (30s interval)');

module.exports = { checkPendingQuizResults };
