const logger = require('../utils/logger');
const mongoose = require('mongoose');

const TokenTransactionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: {
    type: String,
    enum: ['login_bonus', 'google_play_topup', 'razorpay_topup', 'quiz_entry', 'quiz_reward', 'daily_checkin', 'referral_bonus', 'admin_adjustment'],
    required: true,
  },
  amount: { type: Number, required: true },
  balanceAfter: { type: Number, required: true },
  description: { type: String, default: '' },
  playProductId: { type: String, default: null, index: true },
  playPurchaseToken: { type: String },
  playOrderId: { type: String, default: null, index: true },
  amountInr: { type: Number, default: null },
  status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'completed' },
  sessionKey: { type: String, default: null },
}, { timestamps: true });

TokenTransactionSchema.index(
  { playPurchaseToken: 1 },
  {
    unique: true,
    partialFilterExpression: { playPurchaseToken: { $type: 'string' } },
  }
);

const TokenTransaction = mongoose.model('TokenTransaction', TokenTransactionSchema);

/**
 * Drop legacy sparse index (`playPurchaseToken_1` with `{ playPurchaseToken: null }` duplicates)
 * and ensure the partial string-only unique index is active in MongoDB.
 */
TokenTransaction.ensurePlayTokenPartialIndex = async function ensurePlayTokenPartialIndex() {
  try {
    const col = TokenTransaction.collection;
    const indexes = await col.indexes().catch(() => []);
    const legacy = indexes.find(
      (idx) => idx.name === 'playPurchaseToken_1' && !idx.partialFilterExpression
    );
    if (legacy) {
      await col.dropIndex('playPurchaseToken_1').catch(() => {});
    }
    await col.updateMany(
      { playPurchaseToken: null },
      { $unset: { playPurchaseToken: '' } }
    );
    await TokenTransaction.syncIndexes();
  } catch (err) {
    logger.error({ err }, 'ensurePlayTokenPartialIndex warning');
  }
};

module.exports = TokenTransaction;
