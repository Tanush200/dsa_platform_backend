const mongoose = require('mongoose');

const QuizAnswerItemSchema = new mongoose.Schema({
  questionIndex: { type: Number, required: true },
  selectedOption: { type: Number, default: null },
  timeSpentMs: { type: Number, default: 0 },
}, { _id: false });

const QuizEntrySchema = new mongoose.Schema({
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuizSession', required: true, index: true },
  sessionKey: { type: String, required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  entryMethod: { type: String, enum: ['tokens', 'ad'], required: true },
  tokensSpent: { type: Number, default: 0 },
  adVerified: { type: Boolean, default: false },
  joinedLobbyAt: { type: Date, default: Date.now },
  startedQuizAt: { type: Date, default: null },
  submittedAt: { type: Date, default: null },
  answers: { type: [QuizAnswerItemSchema], default: [] },
  score: { type: Number, default: 0 },
  correctCount: { type: Number, default: 0 },
  wrongCount: { type: Number, default: 0 },
  totalTimeMs: { type: Number, default: 0 },
  cheatWarnings: { type: Number, default: 0 },
  disqualified: { type: Boolean, default: false },
  disqualifiedReason: { type: String, default: '' },
  postQuizAdWatched: { type: Boolean, default: false },
  rank: { type: Number, default: null },
  rewardTokens: { type: Number, default: 0 },
  rewardCredited: { type: Boolean, default: false },
}, { timestamps: true });

QuizEntrySchema.index({ sessionKey: 1, userId: 1 }, { unique: true });
QuizEntrySchema.index({ sessionKey: 1, disqualified: 1, score: -1, totalTimeMs: 1 });

module.exports = mongoose.model('QuizEntry', QuizEntrySchema);
