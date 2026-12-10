const mongoose = require('mongoose');

const QuizQuestionItemSchema = new mongoose.Schema({
  questionText: { type: String, required: true, trim: true },
  options: {
    type: [String],
    validate: [(arr) => Array.isArray(arr) && arr.length >= 2 && arr.length <= 6, 'Provide 2-6 options'],
    required: true,
  },
  correctAnswer: { type: Number, required: true, min: 0 },
  topic: { type: String, default: 'General Awareness' },
  explanation: { type: String, default: '' },
}, { _id: true });

const QuizSessionSchema = new mongoose.Schema({
  sessionKey: { type: String, required: true, unique: true, index: true },
  dateStr: { type: String, required: true, index: true }, // YYYY-MM-DD (IST)
  slot: { type: String, enum: ['morning', 'evening'], required: true },
  title: { type: String, default: 'Live GS Quiz Arena' },
  description: {
    type: String,
    default: '15 General Awareness Questions • 360 Seconds • Live Leaderboard & Token Rewards',
  },
  lobbyOpenAt: { type: Date, required: true },
  startTime: { type: Date, required: true },
  endTime: { type: Date, required: true },
  resultAt: { type: Date, required: true },
  durationSeconds: { type: Number, default: 360 },
  entryFeeTokens: { type: Number, default: 7 },
  questions: { type: [QuizQuestionItemSchema], default: [] },
  resultsFinalized: { type: Boolean, default: false },
  rewardsDistributed: { type: Boolean, default: false },
  lobbyPushSent: { type: Boolean, default: false },
  resultPushSent: { type: Boolean, default: false },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

module.exports = mongoose.model('QuizSession', QuizSessionSchema);
