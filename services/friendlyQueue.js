const logger = require('../utils/logger');
const activeTimers = new Map();

function scheduleTimer(jobId, fn, delay) {
  if (activeTimers.has(jobId)) {
    clearTimeout(activeTimers.get(jobId));
  }
  const handle = setTimeout(async () => {
    activeTimers.delete(jobId);
    try {
      await fn();
    } catch (err) {
      logger.error({ err }, `[Friendly Queue] Timer ${jobId} failed`);
    }
  }, delay);
  activeTimers.set(jobId, handle);
}

async function runWithRetry(fn, attempts = 3, baseDelay = 1000) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, baseDelay * Math.pow(2, i)));
    }
  }
}

async function addFriendlyQuestionTimer(roomId, userId, qIndex, delay) {
  const jobId = `friendly-q-${roomId}-${userId}-${qIndex}`;
  scheduleTimer(
    jobId,
    async () => {
      const { handleFriendlyQuestionTimeout } = require('../workers/friendlyWorker');
      await handleFriendlyQuestionTimeout({ roomId, userId, qIndex });
    },
    delay
  );
}

async function addFriendlyEndMatchJob(data) {
  setImmediate(async () => {
    try {
      const { saveFriendlyMatchResult } = require('../workers/friendlyWorker');
      await runWithRetry(() => saveFriendlyMatchResult(data), 3, 1000);
    } catch (err) {
      logger.error({ err }, '[Friendly Queue] Save Match failed after retries');
    }
  });
}

module.exports = { addFriendlyQuestionTimer, addFriendlyEndMatchJob };
