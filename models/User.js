const mongoose = require('mongoose');
const { newReferralCode } = require('../services/referralCode');
const bcrypt = require('bcryptjs');

const UserSchema = new mongoose.Schema({
  username: {
    type: String,
    required: true,
    unique: true
  },
  firebaseUid: {
    type: String,
    unique: true,
    sparse: true,
    index: true
  },
  email: {
    type: String,
    unique: true,
    lowercase: true,
    trim: true
  },
  isVerified: {
    type: Boolean,
    default: false
  },
  verificationToken: {
    type: String,
    default: null
  },
  verificationExpires: {
    type: Date
  },
  verificationSentAt: {
    type: Date
  },
  pendingReferralCode: {
    type: String,
    default: null
  },
  resetPasswordToken: {
    type: String,
    default: null
  },
  resetPasswordExpires: {
    type: Date,
    default: null
  },
  password: {
    type: String,
    required: false
  },
  passwordChangedAt: {
    type: Date,
    default: null
  },
  nickname: {
    type: String,
    sparse: true,
    unique: true,
    index: true
  },
  bio: {
    type: String,
    default: "",
    maxlength: 200
  },
  githubHandle: {
    type: String,
    default: ""
  },
  linkedinHandle: {
    type: String,
    default: ""
  },
  portfolioUrl: {
    type: String,
    default: ""
  },
  languages: {
    type: [String],
    default: []
  },
  skills: {
    type: [String],
    default: []
  },
  role: {
    type: String,
    enum: ['student', 'admin'],
    default: 'student'
  },
  startDate: {
    type: Date
  },
  targetDurationDays: {
    type: Number
  },
  currentStreak: {
    type: Number,
    default: 0
  },
  maxStreak: {
    type: Number,
    default: 0
  },
  lastSolvedDate: {
    type: Date,
    default: null
  },
  solveHistory: [{
    date: { type: String },
    count: { type: Number, default: 0 }
  }],
  referralCode: {
    type: String,
    unique: true,
    sparse: true,
    index: true
  },
  referredBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  referralCount: {
    type: Number,
    default: 0
  },
  clanId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Clan',
    default: null,
    index: true
  },
  clanRole: {
    type: String,
    enum: ['leader', 'member', null],
    default: null
  },
  lastClanCreatedAt: {
    type: Date,
    default: null
  },
  fullName: {
    type: String,
    default: ''
  },
  age: {
    type: Number,
    default: null
  },
  avatar: {
    type: String,
    default: ''
  },
  onboardingCompleted: {
    type: Boolean,
    default: false
  },
  tokens: {
    type: Number,
    default: 0
  },
  checkinStreak: {
    type: Number,
    default: 0
  },
  bestCheckinStreak: {
    type: Number,
    default: 0
  },
  lastCheckinDay: {
    type: String, // IST calendar day, YYYY-MM-DD
    default: null
  },
  loginBonusClaimed: {
    type: Boolean,
    default: false
  },
  bannedNextSessionKey: {
    type: String,
    default: null
  },
  cheatStrikes: {
    type: Number,
    default: 0
  },
  accountStatus: {
    type: String,
    enum: ['active', 'pending_deletion'],
    default: 'active',
    index: true
  },
  deletionRequestedAt: {
    type: Date,
    default: null
  },
  deletionScheduledFor: {
    type: Date,
    default: null,
    index: true
  },
  deletionReason: {
    type: String,
    default: '',
    maxlength: 500
  },
  deletionRequestedSource: {
    type: String,
    enum: ['web', 'mobile', 'admin', null],
    default: null
  },
  restoredAt: {
    type: Date,
    default: null
  },
  fcmTokens: {
    type: [
      {
        token: { type: String, required: true, trim: true },
        platform: { type: String, enum: ['android', 'ios', 'web'], default: 'android' },
        updatedAt: { type: Date, default: Date.now },
      },
    ],
    default: [],
  }
}, { timestamps: true });

UserSchema.index({ 'fcmTokens.token': 1 });

UserSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.password;
    delete ret.resetPasswordToken;
    delete ret.resetPasswordExpires;
    delete ret.verificationToken;
    delete ret.verificationExpires;
    delete ret.verificationSentAt;
    delete ret.pendingReferralCode;
    delete ret.fcmTokens;
    return ret;
  },
});

UserSchema.pre('save', async function () {
  if (this.nickname === null || this.nickname === '') {
    this.nickname = undefined;
  }
  if (this.isModified('password') && this.password) {
    this.password = await bcrypt.hash(this.password, 10);
  }
  if (!this.referralCode) {
    this.referralCode = await newReferralCode(this.constructor);
  }
});

UserSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

module.exports = mongoose.model('User', UserSchema);
