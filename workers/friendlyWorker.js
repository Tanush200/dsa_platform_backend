const logger = require('../utils/logger');
const { getJson } = require('../services/redis');
const Duel = require('../models/Duel');

async function handleFriendlyQuestionTimeout({ roomId, userId, qIndex }) {
  const { evaluateFriendlyAnswer } = require('../sockets/friendlySocket');
  const room = await getJson(`friendly:duel:${roomId}`);
  if (room && room.players[userId]?.qIndex === qIndex) {
    logger.info(`[Friendly] Timeout for user ${userId} in room ${roomId}`);
    await evaluateFriendlyAnswer(roomId, userId, undefined, global.io);
  }
}

async function saveFriendlyMatchResult({ roomId, winnerId, mode, shortId, players }) {
  try {
    const pIds = Object.keys(players);
    const duel = new Duel({
      players: pIds,
      status: 'finished',
      winner: winnerId,
      mode,
      isFriendly: true,
      finishedAt: new Date(),
      roomId: shortId,
    });
    await duel.save();
    logger.info(`[Friendly Worker] Duel saved: ${roomId}`);
  } catch (err) {
    logger.error({ err }, '[Friendly Worker] Save Error');
    throw err;
  }
}

logger.info('Friendly Worker started successfully (in-memory mode)');

module.exports = {
  handleFriendlyQuestionTimeout,
  saveFriendlyMatchResult,
};
