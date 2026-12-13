const logger = require('../utils/logger');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { getJson, setJson, del } = require('../services/redis');

/** Verifies a login token. Socket tickets are not login tokens. */
function verifySessionToken(token) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  if (decoded.type) throw new Error('Not a session token');
  return decoded;
}

/** True when the token was issued before the last password change. */
const isStaleToken = (decoded, user) =>
  Boolean(user?.passwordChangedAt) &&
  decoded.iat < Math.floor(new Date(user.passwordChangedAt).getTime() / 1000);

async function auth(req, res, next) {
  const token = req.header('Authorization')?.split(' ')[1];

  if (!token) {
    return res.status(401).json({ message: 'Access denied. No token provided.' });
  }

  try {
    const decoded = verifySessionToken(token);

    const cacheKey = `user:session:${decoded.id}`;
    let user = await getJson(cacheKey);

    if (!user) {
      user = await User.findById(decoded.id)
        .select('_id email role username isVerified accountStatus deletionScheduledFor passwordChangedAt')
        .lean();

      if (user) {
        await setJson(cacheKey, user, 600).catch(() => { });
      }
    }

    if (!user) {
      return res.status(401).json({ message: 'Identity invalid or profile deleted.' });
    }

    if (isStaleToken(decoded, user)) {
      return res.status(401).json({ message: 'Core session expired. Re-authenticate.' });
    }

    if (user.accountStatus === 'pending_deletion') {
      return res.status(403).json({
        code: 'ACCOUNT_PENDING_DELETION',
        message: 'Account is scheduled for deletion. Restore your account to continue.',
      });
    }

    req.user = {
      id: user._id,
      _id: user._id,
      email: user.email,
      role: user.role,
      username: user.username,
      isVerified: user.isVerified
    };

    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Core session expired. Re-authenticate.' });
    }
    logger.error({ err: error }, 'Auth Middleware Error');
    res.status(401).json({ message: 'Invalid identity token.' });
  }
}

async function adminMiddleware(req, res, next) {
  try {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Administrative authority required.' });
    }
    next();
  } catch (error) {
    res.status(500).json({ message: 'Server error verifying admin status.' });
  }
}

module.exports = { auth, admin: adminMiddleware, verifySessionToken, isStaleToken };
