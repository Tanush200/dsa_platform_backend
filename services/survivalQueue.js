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
      logger.error({ err }, `[Survival Queue] Timer ${jobId} failed`);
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

async function addQuestionTimer(roomId, userId, qIndex, delay) {
  const jobId = `q-${roomId}-${userId}-${qIndex}`;
  scheduleTimer(
    jobId,
    async () => {
      const { handleQuestionTimeout } = require('../workers/survivalWorker');
      await handleQuestionTimeout({ roomId, userId, qIndex });
    },
    delay
  );
}

async function addGlobalTimer(roomId, delay) {
  const jobId = `global-${roomId}`;
  scheduleTimer(
    jobId,
    async () => {
      const { handleGlobalTimeout } = require('../workers/survivalWorker');
      await handleGlobalTimeout({ roomId });
    },
    delay
  );
}

async function addEndMatchJob(data) {
  setImmediate(async () => {
    try {
      const { saveMatchResult } = require('../workers/survivalWorker');
      await runWithRetry(() => saveMatchResult(data), 3, 1000);
    } catch (err) {
      logger.error({ err }, '[Survival Queue] Save Match failed after retries');
    }
  });
}

async function addBotTurn(roomId, botId, delay) {
  const jobId = `bot-${roomId}-${botId}-${Date.now()}`;
  scheduleTimer(
    jobId,
    async () => {
      const { handleBotTurn } = require('../workers/survivalWorker');
      await handleBotTurn({ roomId, userId: botId });
    },
    delay
  );
}

async function addAbandonmentTimer(roomId, userId, delay) {
  const jobId = `abandon-${roomId}-${userId}`;
  scheduleTimer(
    jobId,
    async () => {
      const { handleAbandonmentTimeout } = require('../workers/survivalWorker');
      await handleAbandonmentTimeout({ roomId, userId });
    },
    delay
  );
}

module.exports = {
  addQuestionTimer,
  addGlobalTimer,
  addEndMatchJob,
  addBotTurn,
  addAbandonmentTimer,
};
