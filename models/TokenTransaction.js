const mongoose = require('mongoose');

const TokenTransactionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: {
    type: String,
    enum: ['login_bonus', 'razorpay_topup', 'quiz_entry', 'quiz_reward', 'admin_adjustment'],
    required: true,
  },
  amount: { type: Number, required: true },
  balanceAfter: { type: Number, required: true },
  description: { type: String, default: '' },
  razorpayOrderId: { type: String, default: null, index: true },
  razorpayPaymentId: { type: String, default: null, index: true },
  razorpaySignature: { type: String, default: null },
  amountInr: { type: Number, default: null },
  status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'completed' },
  sessionKey: { type: String, default: null },
}, { timestamps: true });

module.exports = mongoose.model('TokenTransaction', TokenTransactionSchema);
