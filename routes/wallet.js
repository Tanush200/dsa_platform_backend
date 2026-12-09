const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const axios = require('axios');
const { auth } = require('../middleware/auth');
const { noCache } = require('../middleware/cache');
const User = require('../models/User');
const TokenTransaction = require('../models/TokenTransaction');
const { TOKEN_PACKS } = require('../utils/quizSchedule');
const { del } = require('../services/redis');

router.use(noCache);

const getRazorpayCreds = () => ({
  keyId: process.env.RAZORPAY_KEY_ID || '',
  keySecret: process.env.RAZORPAY_KEY_SECRET || '',
});

const getSafeAppRedirect = (rawUrl) => {
  if (typeof rawUrl === 'string' && /^(elix|exp|exps):\/\//i.test(rawUrl.trim())) {
    return rawUrl.trim();
  }
  return 'elix://payment-result';
};

const verifyRazorpaySignature = (orderId, paymentId, signature, keySecret) => {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const getPublicBackendBase = (req) => {
  if (process.env.BACKEND_PUBLIC_URL) {
    return process.env.BACKEND_PUBLIC_URL.replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
};

async function creditCompletedOrder(orderId, paymentId, signature) {
  const tx = await TokenTransaction.findOneAndUpdate(
    { razorpayOrderId: orderId, status: 'pending' },
    {
      $set: {
        status: 'completed',
        razorpayPaymentId: paymentId,
        razorpaySignature: signature,
      },
    },
    { new: true }
  );

  if (!tx) {
    const existing = await TokenTransaction.findOne({ razorpayOrderId: orderId });
    if (existing && existing.status === 'completed') {
      const user = await User.findById(existing.userId).select('tokens');
      return { alreadyProcessed: true, tokens: user?.tokens ?? existing.balanceAfter, added: existing.amount };
    }
    return null;
  }

  const user = await User.findByIdAndUpdate(
    tx.userId,
    { $inc: { tokens: tx.amount } },
    { new: true }
  );

  if (user) {
    tx.balanceAfter = user.tokens;
    await tx.save();
    await del(`user:session:${user._id}`).catch(() => {});
  }

  return {
    alreadyProcessed: false,
    tokens: user?.tokens ?? tx.balanceAfter,
    added: tx.amount,
  };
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

    const { keyId, keySecret } = getRazorpayCreds();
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
      razorpayConfigured: Boolean(keyId && keySecret),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load wallet balance' });
  }
});

/**
 * POST /api/wallet/create-order
 * Fixed packs only; minimum ₹9 top-up => 100 tokens.
 */
const MIN_TOPUP_INR = 9;

router.post('/create-order', auth, async (req, res) => {
  try {
    const { packId, amountInr: rawAmount } = req.body;

    if (rawAmount !== undefined && Number(rawAmount) < MIN_TOPUP_INR) {
      return res.status(400).json({
        code: 'BELOW_MIN_TOPUP',
        message: `Minimum top-up is ₹${MIN_TOPUP_INR} (100 tokens). Users cannot top up below ₹${MIN_TOPUP_INR}.`,
      });
    }

    if (rawAmount !== undefined && !packId) {
      return res.status(400).json({
        code: 'CUSTOM_TOPUP_DISABLED',
        message: `Custom amount top-up is disabled. Please choose a token pack (minimum ₹${MIN_TOPUP_INR}).`,
      });
    }

    const selectedPack = TOKEN_PACKS.find((p) => p.id === packId);
    if (!selectedPack) {
      return res.status(400).json({
        code: 'INVALID_PACK',
        message: `Please select a valid token pack (minimum ₹${MIN_TOPUP_INR}).`,
      });
    }

    if (selectedPack.amountInr < MIN_TOPUP_INR) {
      return res.status(400).json({
        code: 'BELOW_MIN_TOPUP',
        message: `Minimum top-up is ₹${MIN_TOPUP_INR} (100 tokens).`,
      });
    }

    const { keyId, keySecret } = getRazorpayCreds();
    if (!keyId || !keySecret) {
      return res.status(503).json({
        code: 'RAZORPAY_NOT_CONFIGURED',
        message: 'Razorpay payment keys are not configured on the server yet.',
      });
    }

    const amountPaise = selectedPack.amountInr * 100;
    const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');

    const rzpRes = await axios.post(
      'https://api.razorpay.com/v1/orders',
      {
        amount: amountPaise,
        currency: 'INR',
        receipt: `elix_${String(req.user._id).slice(-6)}_${Date.now()}`,
        notes: {
          userId: String(req.user._id),
          tokens: String(selectedPack.tokens),
          packId: selectedPack.id,
        },
      },
      {
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const order = rzpRes.data;
    const user = await User.findById(req.user._id).select('tokens email fullName username');

    await TokenTransaction.create({
      userId: req.user._id,
      type: 'razorpay_topup',
      amount: selectedPack.tokens,
      balanceAfter: user?.tokens ?? 0,
      description: `${selectedPack.label} (₹${selectedPack.amountInr})`,
      razorpayOrderId: order.id,
      amountInr: selectedPack.amountInr,
      status: 'pending',
    });

    const backendBase = getPublicBackendBase(req);
    const appRedirect = getSafeAppRedirect(req.body?.redirectUri);

    res.json({
      orderId: order.id,
      amountPaise,
      currency: 'INR',
      keyId,
      tokens: selectedPack.tokens,
      amountInr: selectedPack.amountInr,
      checkoutUrl: `${backendBase}/api/wallet/checkout/${order.id}?redirect=${encodeURIComponent(appRedirect)}`,
    });
  } catch (err) {
    console.error('Razorpay create-order error:', err.response?.data || err.message);
    res.status(500).json({ message: 'Failed to create Razorpay order' });
  }
});

/**
 * GET /api/wallet/checkout/:orderId
 * Hosted Razorpay Standard Checkout page for Expo WebBrowser / mobile deep link redirect.
 */
router.get('/checkout/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    const tx = await TokenTransaction.findOne({ razorpayOrderId: orderId });
    if (!tx) {
      return res.status(404).send('<h2>Order not found</h2>');
    }

    const user = await User.findById(tx.userId).select('email fullName username');
    const { keyId } = getRazorpayCreds();
    const backendBase = getPublicBackendBase(req);
    const appRedirect = getSafeAppRedirect(req.query.redirect);
    const amountPaise = (tx.amountInr || 9) * 100;

    // Allow Razorpay Checkout JS + iframe + inline handler despite global helmet() CSP
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self' https://*.razorpay.com; script-src 'self' 'unsafe-inline' https://checkout.razorpay.com https://*.razorpay.com; frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://*.razorpay.com; connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com https://*.razorpay.com; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https:;"
    );

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Peak — Token Top-Up</title>
  <script src="https://checkout.razorpay.com/v1/checkout.js"></script>
  <style>
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif;
      background: #003B2F; color: #fff; min-height: 100vh;
      display: flex; align-items: center; justify-content: center; padding: 20px;
    }
    .card {
      width: 100%; max-width: 380px; background: #002B22; border: 2px solid #C8F2E4;
      border-radius: 20px; padding: 28px; text-align: center;
    }
    .badge {
      display: inline-block; background: #C8F2E4; color: #003B2F; font-size: 11px;
      font-weight: 900; padding: 4px 12px; border-radius: 999px; letter-spacing: 1px;
    }
    h1 { font-size: 24px; margin: 16px 0 6px; }
    p { color: #C8F2E4; font-size: 14px; margin: 0 0 22px; }
    button {
      width: 100%; background: #C8F2E4; color: #003B2F; border: none; border-radius: 14px;
      padding: 15px; font-size: 15px; font-weight: 900; cursor: pointer;
    }
    .cancelLink {
      display: inline-block; margin-top: 14px; color: #C8F2E4; font-size: 12px;
      font-weight: 700; text-decoration: underline;
    }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">PEAK WALLET</span>
    <h1>+${tx.amount} Tokens</h1>
    <p>Total Payable: ₹${tx.amountInr} INR</p>
    <button id="payBtn">Pay ₹${tx.amountInr} with Razorpay</button>
    <p id="statusMsg" style="margin-top:14px;font-size:12px;"></p>
    <a class="cancelLink" href=${JSON.stringify(`${appRedirect}?status=cancelled`)}>Return to Peak App</a>
  </div>
  <script>
    var appRedirect = ${JSON.stringify(appRedirect)};
    var sep = appRedirect.indexOf('?') === -1 ? '?' : '&';
    function launchCheckout() {
      if (typeof Razorpay === 'undefined') {
        document.getElementById('statusMsg').innerText = 'Unable to load Razorpay SDK. Check network connection.';
        return;
      }
      var options = {
        key: ${JSON.stringify(keyId)},
        amount: ${amountPaise},
        currency: "INR",
        name: "Peak",
        description: ${JSON.stringify(`${tx.amount} Peak Tokens`)},
        order_id: ${JSON.stringify(orderId)},
        prefill: {
          name: ${JSON.stringify(user?.fullName || user?.username || '')},
          email: ${JSON.stringify(user?.email || '')}
        },
        theme: { color: "#003B2F" },
        handler: function (response) {
          document.getElementById('statusMsg').innerText = 'Verifying payment...';
          fetch(${JSON.stringify(`${backendBase}/api/wallet/verify-callback`)}, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(response)
          })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            if (data.success) {
              window.location.href = appRedirect + sep + 'status=success&orderId=' + encodeURIComponent(${JSON.stringify(orderId)}) + '&tokens=' + encodeURIComponent(data.tokens);
            } else {
              window.location.href = appRedirect + sep + 'status=failed';
            }
          })
          .catch(function() {
            window.location.href = appRedirect + sep + 'status=failed';
          });
        },
        modal: {
          ondismiss: function () {
            document.getElementById('statusMsg').innerText = 'Payment cancelled. Tap button to retry.';
          }
        }
      };
      var rzp = new Razorpay(options);
      rzp.open();
    }
    document.getElementById('payBtn').addEventListener('click', launchCheckout);
    window.addEventListener('load', launchCheckout);
  </script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    res.status(500).send('Failed to load checkout');
  }
});

/**
 * POST /api/wallet/verify-callback (called by hosted checkout page)
 */
router.post('/verify-callback', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const { keySecret } = getRazorpayCreds();

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !keySecret) {
      return res.status(400).json({ success: false, message: 'Missing Razorpay payload' });
    }

    if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature, keySecret)) {
      return res.status(400).json({ success: false, message: 'Invalid payment signature' });
    }

    const result = await creditCompletedOrder(razorpay_order_id, razorpay_payment_id, razorpay_signature);
    if (!result) return res.status(404).json({ success: false, message: 'Order not found' });

    res.json({ success: true, tokens: result.tokens, added: result.added });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Payment verification failed' });
  }
});

/**
 * POST /api/wallet/verify-payment (authenticated client verification)
 */
router.post('/verify-payment', auth, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const { keySecret } = getRazorpayCreds();

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !keySecret) {
      return res.status(400).json({ message: 'Missing Razorpay verification fields' });
    }

    if (!verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature, keySecret)) {
      return res.status(400).json({ message: 'Invalid payment signature' });
    }

    const result = await creditCompletedOrder(razorpay_order_id, razorpay_payment_id, razorpay_signature);
    if (!result) return res.status(404).json({ message: 'Order not found' });

    res.json({ message: 'Tokens credited successfully!', tokens: result.tokens, added: result.added });
  } catch (err) {
    res.status(500).json({ message: 'Payment verification error' });
  }
});

/**
 * GET /api/wallet/order-status/:orderId
 * Reconciles pending orders directly with Razorpay Orders API if callback didn't finish.
 */
router.get('/order-status/:orderId', auth, async (req, res) => {
  try {
    const { orderId } = req.params;
    let tx = await TokenTransaction.findOne({
      razorpayOrderId: orderId,
      userId: req.user._id,
    }).lean();
    if (!tx) return res.status(404).json({ message: 'Order not found' });

    if (tx.status === 'pending') {
      const { keyId, keySecret } = getRazorpayCreds();
      if (keyId && keySecret) {
        try {
          const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
          const rzpPayments = await axios.get(
            `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}/payments`,
            { headers: { Authorization: `Basic ${authHeader}` } }
          );
          const captured = (rzpPayments.data?.items || []).find(
            (p) => p.status === 'captured'
          );
          if (captured) {
            await creditCompletedOrder(orderId, captured.id, 'server_reconciled');
            tx = await TokenTransaction.findOne({
              razorpayOrderId: orderId,
              userId: req.user._id,
            }).lean();
          }
        } catch (syncErr) {
          console.error('Razorpay order-status sync error:', syncErr.message);
        }
      }
    }

    const user = await User.findById(req.user._id).select('tokens').lean();
    res.json({ status: tx.status, tokens: user?.tokens ?? 0, added: tx.amount });
  } catch (err) {
    res.status(500).json({ message: 'Failed to check order status' });
  }
});

module.exports = router;
