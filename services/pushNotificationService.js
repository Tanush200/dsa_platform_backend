const logger = require('../utils/logger');
const { messaging } = require('../lib/firebaseAdmin');
const User = require('../models/User');

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

function stringifyData(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined && v !== null) {
      out[String(k)] = String(v);
    }
  }
  return out;
}

/**
 * Send FCM push notifications in batches of 500 and prune unregistered/invalid tokens.
 */
async function sendFcmMulticast({ tokens, title, body, data = {} }) {
  const uniqueTokens = Array.from(
    new Set((tokens || []).map((t) => String(t || '').trim()).filter(Boolean))
  );
  if (uniqueTokens.length === 0) {
    return { sent: 0, failed: 0, total: 0 };
  }

  let sent = 0;
  let failed = 0;
  const invalidTokens = [];
  const cleanData = stringifyData(data);

  for (let i = 0; i < uniqueTokens.length; i += 500) {
    const batch = uniqueTokens.slice(i, i + 500);
    try {
      const response = await messaging.sendEachForMulticast({
        tokens: batch,
        notification: {
          title: String(title),
          body: String(body),
        },
        data: cleanData,
        android: {
          priority: 'high',
          notification: {
            channelId: 'peak_quiz_alerts',
            color: '#005B45',
            sound: 'default',
          },
        },
      });

      sent += response.successCount;
      failed += response.failureCount;

      response.responses.forEach((resp, idx) => {
        if (!resp.success && INVALID_TOKEN_CODES.has(resp.error?.code)) {
          invalidTokens.push(batch[idx]);
        }
      });
    } catch (err) {
      logger.error({ err }, '[FCM] sendEachForMulticast error');
      failed += batch.length;
    }
  }

  if (invalidTokens.length > 0) {
    await User.updateMany(
      { 'fcmTokens.token': { $in: invalidTokens } },
      { $pull: { fcmTokens: { token: { $in: invalidTokens } } } }
    ).catch((err) => {
      logger.error({ err }, '[FCM] Prune invalid tokens error');
    });
  }

  return { sent, failed, total: uniqueTokens.length, pruned: invalidTokens.length };
}

async function sendFcmToAllUsers({ title, body, data = {} }) {
  const users = await User.find({
    accountStatus: { $ne: 'pending_deletion' },
    'fcmTokens.0': { $exists: true },
  })
    .select('fcmTokens.token')
    .lean();

  const tokens = users.flatMap((u) => (u.fcmTokens || []).map((entry) => entry.token));
  return sendFcmMulticast({ tokens, title, body, data });
}

async function sendFcmToUserIds({ userIds, title, body, data = {} }) {
  if (!Array.isArray(userIds) || userIds.length === 0) {
    return { sent: 0, failed: 0, total: 0 };
  }
  const users = await User.find({
    _id: { $in: userIds },
    accountStatus: { $ne: 'pending_deletion' },
    'fcmTokens.0': { $exists: true },
  })
    .select('fcmTokens.token')
    .lean();

  const tokens = users.flatMap((u) => (u.fcmTokens || []).map((entry) => entry.token));
  return sendFcmMulticast({ tokens, title, body, data });
}

module.exports = {
  sendFcmMulticast,
  sendFcmToAllUsers,
  sendFcmToUserIds,
};
