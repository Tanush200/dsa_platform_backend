const mongoose = require('mongoose');

const TokenTransactionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: {
    type: String,
    enum: ['login_bonus', 'google_play_topup', 'razorpay_topup', 'quiz_entry', 'quiz_reward', 'admin_adjustment'],
    required: true,
  },
  amount: { type: Number, required: true },
  balanceAfter: { type: Number, required: true },
  description: { type: String, default: '' },
  playProductId: { type: String, default: null, index: true },
  playPurchaseToken: { type: String, default: null, unique: true, sparse: true },
  playOrderId: { type: String, default: null, index: true },
  amountInr: { type: Number, default: null },
  status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'completed' },
  sessionKey: { type: String, default: null },
}, { timestamps: true });

module.exports = mongoose.model('TokenTransaction', TokenTransactionSchema);
