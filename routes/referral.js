const express = require('express');
const router = express.Router();
const { noCache } = require('../middleware/cache');
const { auth } = require('../middleware/auth');
const User = require('../models/User');
const Referral = require('../models/Referral');
const logger = require('../utils/logger');
const { ensureReferralCode } = require('../services/referralCode');
const { REFERRAL_REWARD, processReferral, findReferrer, displayName } = require('../services/referralService');

const APPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

router.use(noCache);

/** Everything the invite screen needs. */
router.get('/my-code', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('referralCode referralCount createdAt referredBy tokens');
    if (!user) return res.status(404).json({ message: 'User not found.' });

    const referralCode = await ensureReferralCode(User, user);
    const referrals = await Referral.find({ referrer: user._id })
      .populate('referred', 'username fullName')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      referralCode,
      referralCount: referrals.length,
      tokensEarned: referrals.reduce((sum, r) => sum + (r.tokensAwarded || 0), 0),
      reward: REFERRAL_REWARD,
      tokens: user.tokens || 0,
      alreadyReferred: Boolean(user.referredBy),
      canApply: !user.referredBy && Date.now() - new Date(user.createdAt).getTime() < APPLY_WINDOW_MS,
      referrals: referrals.map((r) => ({
        name: r.referred ? displayName(r.referred) : 'Deleted account',
        joinedAt: r.createdAt,
        tokens: r.tokensAwarded || 0,
      })),
    });
  } catch (err) {
    logger.error(err, 'Failed to fetch referral code');
    res.status(500).json({ message: 'Failed to load your referral code.' });
  }
});

/** Public: lets the sign-up screen check a code before the account exists. */
router.get('/validate/:code', async (req, res) => {
  try {
    const referrer = await findReferrer(req.params.code);
    if (!referrer) return res.status(404).json({ valid: false, message: 'That referral code does not exist.' });
    const name = displayName(referrer);
    res.json({ valid: true, referrerName: name, referrerUsername: name, reward: REFERRAL_REWARD });
  } catch (err) {
    logger.error(err, 'Failed to validate referral code');
    res.status(500).json({ message: 'Could not check the code. Try again.' });
  }
});

/** For people who signed up first and have a code to add, within 24 hours. */
router.post('/apply', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (Date.now() - new Date(user.createdAt).getTime() >= APPLY_WINDOW_MS) {
      return res.status(400).json({ message: 'Referral codes can only be added within 24 hours of signing up.' });
    }

    const result = await processReferral(user, req.body?.referralCode);
    if (!result.success) return res.status(400).json({ message: result.reason });

    res.json({
      message: `You and ${result.referrerName} each received ${result.reward} tokens.`,
      reward: result.reward,
      tokens: result.tokens,
    });
  } catch (err) {
    logger.error(err, 'Failed to apply referral');
    res.status(500).json({ message: 'Failed to apply the code.' });
  }
});

module.exports = router;
