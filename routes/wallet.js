const logger = require('../utils/logger');
const express = require('express');
const router = express.Router();
const axios = require('axios');
const { GoogleAuth } = require('google-auth-library');
const { auth } = require('../middleware/auth');
const { noCache } = require('../middleware/cache');
const User = require('../models/User');
const TokenTransaction = require('../models/TokenTransaction');
const { TOKEN_PACKS } = require('../utils/quizSchedule');
const { del } = require('../services/redis');
const { checkinStatus, claimCheckin } = require('../services/dailyCheckin');

router.use(noCache);

const PLAY_PACKAGE_NAME = process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.gs.peak';
const MIN_TOPUP_INR = 9;

function getPlayServiceAccountCredentials() {
  if (process.env.GOOGLE_PLAY_SERVICE_ACCOUNT) {
    try {
      return JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT);
    } catch (err) {
      logger.error({ err }, 'GOOGLE_PLAY_SERVICE_ACCOUNT_PARSE_ERROR');
      return null;
    }
  }
  try {
    return require('../google-play-service-account.json');
  } catch {
    return null;
  }
}

async function getPlayPublisherAccessToken() {
  const credentials = getPlayServiceAccountCredentials();
  if (!credentials) return null;

  const googleAuth = new GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/androidpublisher'],
  });
  const client = await googleAuth.getClient();
  const tokenRes = await client.getAccessToken();
  return tokenRes?.token || null;
}

/**
 * GET /api/wallet/balance
 */
router.get('/balance', auth, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 50)) : 10;
    const skip = (page - 1) * limit;

    const filter = { userId: req.user._id, status: 'completed' };
    const [user, transactions, total] = await Promise.all([
      User.findById(req.user._id).select('tokens fullName email'),
      TokenTransaction.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      TokenTransaction.countDocuments(filter),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.json({
      tokens: user?.tokens ?? 0,
      packs: TOKEN_PACKS,
      transactions,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasMore: page < totalPages,
      },
      playPackageName: PLAY_PACKAGE_NAME,
      playBillingConfigured: Boolean(getPlayServiceAccountCredentials()),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load wallet balance' });
  }
});

/**
 * GET /api/wallet/checkin
 * Today's check-in state and streak.
 */
router.get('/checkin', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('tokens checkinStreak bestCheckinStreak lastCheckinDay');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(checkinStatus(user));
  } catch (err) {
    logger.error({ err }, 'checkin status error');
    res.status(500).json({ message: 'Failed to load daily check-in.' });
  }
});

/**
 * POST /api/wallet/checkin
 * Credits the daily token (and any 7-day bonus) once per IST day.
 */
router.post('/checkin', auth, async (req, res) => {
  try {
    const result = await claimCheckin(req.user._id);
    if (!result) return res.status(404).json({ message: 'User not found' });
    if (result.claimed) await del(`user:session:${req.user._id}`).catch(() => {});
    res.json(result);
  } catch (err) {
    logger.error({ err }, 'checkin claim error');
    res.status(500).json({ message: 'Could not claim today\'s token. Please try again.' });
  }
});

/**
 * POST /api/wallet/verify-play-purchase
 * Verifies Google Play consumable purchase via Android Publisher API and credits tokens idempotently.
 */
router.post('/verify-play-purchase', auth, async (req, res) => {
  try {
    const { productId, purchaseToken, orderId } = req.body;

    if (!productId || !purchaseToken) {
      return res.status(400).json({
        code: 'MISSING_PLAY_PURCHASE',
        message: 'productId and purchaseToken are required.',
      });
    }

    const selectedPack = TOKEN_PACKS.find((p) => p.id === productId);
    if (!selectedPack) {
      return res.status(400).json({
        code: 'INVALID_PACK',
        message: 'Unknown Google Play token pack.',
      });
    }
    if (selectedPack.amountInr < MIN_TOPUP_INR) {
      return res.status(400).json({
        code: 'BELOW_MIN_TOPUP',
        message: `Minimum top-up is ₹${MIN_TOPUP_INR}.`,
      });
    }

    const cleanToken = String(purchaseToken).trim();

    // Anti-replay / idempotency check
    const existing = await TokenTransaction.findOne({ playPurchaseToken: cleanToken }).lean();
    if (existing) {
      if (String(existing.userId) !== String(req.user._id)) {
        return res.status(409).json({
          code: 'PURCHASE_ALREADY_CLAIMED',
          message: 'This Google Play purchase has already been credited to another account.',
        });
      }
      const currentUser = await User.findById(req.user._id).select('tokens').lean();
      return res.json({
        success: true,
        alreadyProcessed: true,
        tokens: currentUser?.tokens ?? existing.balanceAfter,
        added: existing.amount,
      });
    }

    const accessToken = await getPlayPublisherAccessToken();
    if (!accessToken) {
      return res.status(503).json({
        code: 'PLAY_BILLING_NOT_CONFIGURED',
        message: 'Google Play Developer API service account is not configured on the server yet.',
      });
    }

    const verifyUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(
      PLAY_PACKAGE_NAME
    )}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(cleanToken)}`;

    let playData;
    try {
      const playRes = await axios.get(verifyUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      playData = playRes.data;
    } catch (apiErr) {
      logger.error({ err: apiErr, details: apiErr.response?.data }, 'Google Play verify API error');
      return res.status(400).json({
        code: 'PLAY_VERIFICATION_FAILED',
        message: 'Could not verify purchase with Google Play.',
      });
    }

    // purchaseState: 0 = Purchased, 1 = Canceled, 2 = Pending
    if (playData?.purchaseState !== 0) {
      return res.status(400).json({
        code: 'PURCHASE_NOT_COMPLETED',
        message: 'Google Play purchase is pending or cancelled.',
      });
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $inc: { tokens: selectedPack.tokens } },
      { returnDocument: 'after' }
    );

    if (!updatedUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    try {
      await TokenTransaction.create({
        userId: req.user._id,
        type: 'google_play_topup',
        amount: selectedPack.tokens,
        balanceAfter: updatedUser.tokens,
        description: `${selectedPack.label} (Google Play • ₹${selectedPack.amountInr})`,
        playProductId: productId,
        playPurchaseToken: cleanToken,
        playOrderId: playData.orderId || orderId || null,
        amountInr: selectedPack.amountInr,
        status: 'completed',
      });
    } catch (dupErr) {
      if (dupErr?.code === 11000) {
        // Concurrent request already recorded this purchaseToken — revert extra increment
        const reverted = await User.findByIdAndUpdate(
          req.user._id,
          { $inc: { tokens: -selectedPack.tokens } },
          { returnDocument: 'after' }
        );
        return res.json({
          success: true,
          alreadyProcessed: true,
          tokens: reverted?.tokens ?? updatedUser.tokens - selectedPack.tokens,
          added: selectedPack.tokens,
        });
      }
      throw dupErr;
    }

    await del(`user:session:${req.user._id}`).catch(() => {});

    // Best-effort server consume so product can be repurchased cleanly
    if (playData?.consumptionState !== 1) {
      axios
        .post(`${verifyUrl}:consume`, {}, { headers: { Authorization: `Bearer ${accessToken}` } })
        .catch(() => {});
    }

    res.json({
      success: true,
      tokens: updatedUser.tokens,
      added: selectedPack.tokens,
    });
  } catch (err) {
    logger.error({ err }, 'verify-play-purchase error');
    res.status(500).json({ message: 'Failed to process Google Play purchase.' });
  }
});

module.exports = router;
