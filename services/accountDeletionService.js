const User = require('../models/User');
const QuizEntry = require('../models/QuizEntry');
const Progress = require('../models/Progress');
const DuelProfile = require('../models/DuelProfile');
const TokenTransaction = require('../models/TokenTransaction');
const firebaseAdmin = require('../lib/firebaseAdmin');
const { del } = require('./redis');

const RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = RETENTION_DAYS * DAY_MS;

function computeDaysRemaining(deletionScheduledFor) {
  if (!deletionScheduledFor) return RETENTION_DAYS;
  const diff = new Date(deletionScheduledFor).getTime() - Date.now();
  return Math.max(0, Math.ceil(diff / DAY_MS));
}

function formatDeletionRecord(user) {
  return {
    id: user._id,
    username: user.username,
    fullName: user.fullName || '',
    email: user.email,
    tokens: user.tokens ?? 0,
    accountStatus: user.accountStatus || 'active',
    deletionRequestedAt: user.deletionRequestedAt,
    deletionScheduledFor: user.deletionScheduledFor,
    deletionReason: user.deletionReason || '',
    deletionRequestedSource: user.deletionRequestedSource || 'web',
    daysRemaining: computeDaysRemaining(user.deletionScheduledFor),
    retentionDays: RETENTION_DAYS,
  };
}

async function scheduleUserDeletion(user, { reason = '', source = 'web' } = {}) {
  const now = new Date();
  const scheduled = new Date(now.getTime() + RETENTION_MS);

  user.accountStatus = 'pending_deletion';
  user.deletionRequestedAt = user.deletionRequestedAt || now;
  user.deletionScheduledFor = user.deletionScheduledFor || scheduled;
  if (reason && String(reason).trim()) {
    user.deletionReason = String(reason).trim().slice(0, 500);
  }
  user.deletionRequestedSource = ['web', 'mobile', 'admin'].includes(source) ? source : 'web';

  await user.save();
  await del(`user:session:${user._id}`).catch(() => {});
  return user;
}

async function restoreUserAccount(user) {
  user.accountStatus = 'active';
  user.deletionRequestedAt = null;
  user.deletionScheduledFor = null;
  user.deletionReason = '';
  user.deletionRequestedSource = null;
  user.restoredAt = new Date();

  await user.save();
  await del(`user:session:${user._id}`).catch(() => {});
  return user;
}

async function permanentlyDeleteUser(userId) {
  const user = await User.findById(userId);
  if (!user) return false;

  if (user.firebaseUid) {
    await firebaseAdmin.auth().deleteUser(user.firebaseUid).catch(() => {});
  }

  await Promise.all([
    QuizEntry.deleteMany({ userId: user._id }).catch(() => {}),
    Progress.deleteMany({ userId: user._id }).catch(() => {}),
    DuelProfile.deleteMany({ user: user._id }).catch(() => {}),
    // Keep only Play billing audit records (anonymized description) and remove non-billing token ledger rows
    TokenTransaction.deleteMany({
      userId: user._id,
      type: { $ne: 'google_play_topup' },
    }).catch(() => {}),
    TokenTransaction.updateMany(
      { userId: user._id, type: 'google_play_topup' },
      { $set: { description: 'Deleted user Play purchase audit record' } }
    ).catch(() => {}),
    del(`user:session:${user._id}`).catch(() => {}),
  ]);

  await User.deleteOne({ _id: user._id });
  return true;
}

async function purgeExpiredPendingDeletions() {
  const now = new Date();
  const expiredUsers = await User.find({
    accountStatus: 'pending_deletion',
    deletionScheduledFor: { $lte: now },
  }).select('_id');

  let purgedCount = 0;
  for (const u of expiredUsers) {
    const ok = await permanentlyDeleteUser(u._id);
    if (ok) purgedCount++;
  }
  return purgedCount;
}

module.exports = {
  RETENTION_DAYS,
  computeDaysRemaining,
  formatDeletionRecord,
  scheduleUserDeletion,
  restoreUserAccount,
  permanentlyDeleteUser,
  purgeExpiredPendingDeletions,
};
