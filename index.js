const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const dotenv = require('dotenv');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const http = require('http');
const { Server } = require('socket.io');
const compression = require('compression');
const pinoHttp = require('pino-http');
const logger = require('./utils/logger');
const errorHandler = require('./middleware/errorHandler');


dotenv.config();

const app = express();
const server = http.createServer(app);

app.set('trust proxy', 1);

const baseOrigins = [
  "https://peak.repliapp.work",
  "https://www.peak.repliapp.work",
  "https://dsa-platform-frontend-jlafv07cb-tanush200s-projects.vercel.app",
  "https://dsa-platform-frontend-nu.vercel.app",
  "https://elix.it.com",
  "https://www.elix.it.com"
];
const allowedOrigins = process.env.CORS_ORIGINS
  ? [...new Set([...process.env.CORS_ORIGINS.split(',').map(o => o.trim().replace(/\/+$/, '')), ...baseOrigins])]
  : baseOrigins;

const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  if (process.env.NODE_ENV !== 'production') return true;
  const normalized = origin.replace(/\/+$/, '');
  const isVercelPreview = /^https:\/\/dsa-platform-frontend-[a-z0-9-]+-tanush200s-projects\.vercel\.app$/.test(normalized);
  const allowLocalDev = process.env.ALLOW_LOCAL_CORS === 'true' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized);
  return allowedOrigins.includes(normalized) || isVercelPreview || allowLocalDev;
};

logger.info({ allowedOrigins }, "CORS configuration initialized");


const requiredEnv = ['JWT_SECRET', 'MONGODB_URI'];
const missing = requiredEnv.filter(k => !process.env[k]);
if (missing.length > 0) {
  logger.fatal(`FATAL: Missing critical environment variables: ${missing.join(', ')}. Server induction aborted.`);
  process.exit(1);
}



const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) return callback(null, true);
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true
  },
  pingInterval: 10000,
  pingTimeout: 5000
});

global.io = io;


const botPatterns = [
  /\.php$/, /\.env$/, /\.sql$/, /\.aspx$/, /^\/actuator/,
  /^\/wp-/, /^\/backup/, /^\/_profiler/, /^\/config/,
  /^\/owa/, /^\/auth/, /^\/admin/, /^\/web-console/,
  /^\/invoker/, /^\/jmx-console/
];


app.use(pinoHttp({
  logger,
  serializers: {
    req: (req) => ({
      id: req.id,
      method: req.method,
      url: req.url,
      headers: {
        host: req.headers.host,
        'user-agent': req.headers['user-agent'],
        referer: req.headers.referer,
        origin: req.headers.origin
      }
    }),
    res: (res) => {
      if (!res) return res;
      const headers = {};
      if (typeof res.getHeader === 'function') {
        const contentType = res.getHeader('content-type');
        const contentLength = res.getHeader('content-length');
        if (contentType) headers['content-type'] = contentType;
        if (contentLength) headers['content-length'] = contentLength;
      }
      return {
        statusCode: res.statusCode,
        headers
      };
    }
  },
  customSuccessMessage: (req, res) => `GRID_SYNC: ${req.method} ${req.url} - ${res.statusCode}`,
  customErrorMessage: (req, res, err) => `GRID_BREACH: ${req.method} ${req.url} - ${res.statusCode}`,

  redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
  autoLogging: {
    ignore: (req) => botPatterns.some(p => p.test(req.path))
  },
  customLogLevel: function (req, res, err) {
    if (res.statusCode >= 500 || err) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'silent';
  }
}));

app.use(compression());
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

const corsOptions = {
  origin: function (origin, callback) {
    if (isAllowedOrigin(origin)) {
      callback(null, true);
    } else {
      logger.warn({ origin }, "CORS REJECTED: Unauthorized origin attempt");
      callback(new Error(`CORS policy: This origin '${origin}' is not allowed.`));
    }
  },
  credentials: true,
  maxAge: 86400,
};

app.use(cors(corsOptions));

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5000,
  message: { status: 'fail', message: 'Too many requests, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS' || process.env.NODE_ENV !== 'production',
});
app.use('/api/', globalLimiter);


const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  message: { status: 'fail', message: 'Too many authentication attempts, please try again in 15 minutes' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS' || process.env.NODE_ENV !== 'production',
});
app.use('/api/auth', authLimiter);

const credentialActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  message: { status: 'fail', message: 'Too many sensitive account attempts. Please wait 15 minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS' || process.env.NODE_ENV !== 'production',
});
app.use('/api/auth/login', credentialActionLimiter);
app.use('/api/auth/register', credentialActionLimiter);
app.use('/api/auth/forgot-password', credentialActionLimiter);
app.use('/api/auth/reset-password', credentialActionLimiter);
app.use('/api/user/request-deletion', credentialActionLimiter);
app.use('/api/user/restore-account', credentialActionLimiter);

// In-place recursive NoSQL operator & null-byte sanitizer (Express 5 safe)
function sanitizeObjectInPlace(target) {
  if (!target || typeof target !== 'object') return;
  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      if (typeof target[i] === 'string') {
        target[i] = target[i].replace(/\0/g, '');
      } else {
        sanitizeObjectInPlace(target[i]);
      }
    }
    return;
  }
  for (const key of Object.keys(target)) {
    if (key.startsWith('$') || key.includes('.')) {
      delete target[key];
      continue;
    }
    const val = target[key];
    if (typeof val === 'string') {
      target[key] = val.replace(/\0/g, '');
    } else if (val && typeof val === 'object') {
      sanitizeObjectInPlace(val);
    }
  }
}

app.use((req, res, next) => {
  sanitizeObjectInPlace(req.body);
  sanitizeObjectInPlace(req.query);
  sanitizeObjectInPlace(req.params);
  next();
});

app.use(cookieParser());
app.use(express.json({ limit: '10kb' }));


// Cache management - handled by individual routers or specifically grouped below
const { noCache } = require('./middleware/cache');



app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'success',
    message: 'Elite Syntax Backend is running successfully',
    timestamp: new Date().toISOString()
  });
});

app.get('/favicon.ico', (req, res) => res.status(204).end());
app.get('/robots.txt', (req, res) => res.type('text/plain').send("User-agent: *\nAllow: /"));
app.get('/', (req, res) => res.status(200).send("Elite Syntax API - Secure & Healthy"));



app.use('/api/auth', noCache, require('./routes/auth'));
app.use('/api/user', noCache, require('./routes/user'));
app.use('/api/problems', require('./routes/problems'));
app.use('/api/progress', noCache, require('./routes/progress'));
app.use('/api/settings', noCache, require('./routes/settings'));
app.use('/api/interview', noCache, require('./routes/interview'));
app.use('/api/duel', require('./routes/duel'));
app.use('/api/survival', require('./routes/survival'));
app.use('/api/referral', noCache, require('./routes/referral'));
app.use('/api/clan', require('./routes/clan'));
app.use('/api/quests', require('./routes/questRoutes'));
app.use('/api/video', require('./routes/video'));
app.use('/api/quiz', noCache, require('./routes/quiz'));
app.use('/api/wallet', noCache, require('./routes/wallet'));



app.all('/*path', (req, res) => {
  const isBot = botPatterns.some(p => p.test(req.path));
  if (!isBot) {
    logger.warn(`🔍 404 Attempted access to non-existent route: ${req.originalUrl}`);
  }
  res.status(404).json({
    status: 'fail',
    message: `Can't find ${req.originalUrl} on this server!`
  });
});


app.use(errorHandler);


logger.info('Socket.IO initialized with in-memory adapter (Redis disabled)');


const attachDuelSocket = require('./sockets/duelSocket');
attachDuelSocket(io);

const attachSurvivalSocket = require('./sockets/survivalSocket');
attachSurvivalSocket(io);

const attachFriendlySocket = require('./sockets/friendlySocket');
attachFriendlySocket(io);

const attachClanSocket = require('./sockets/clanSocket');
attachClanSocket(io);

require('./workers/survivalWorker');
require('./workers/friendlyWorker');
require('./workers/clanResetWorker');
require('./workers/questWorker');
require('./workers/quizWorker');


const { purgeExpiredPendingDeletions } = require('./services/accountDeletionService');
const TokenTransaction = require('./models/TokenTransaction');

mongoose.connect(process.env.MONGODB_URI, {
  maxPoolSize: 50,
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 45000,
})
  .then(() => {
    logger.info('MongoDB connected');
    TokenTransaction.ensurePlayTokenPartialIndex().catch((err) =>
      logger.error(err, 'TokenTransaction index sync error')
    );
    purgeExpiredPendingDeletions().catch((err) =>
      logger.error(err, 'Initial 90-day deletion purge error')
    );
    setInterval(() => {
      purgeExpiredPendingDeletions().catch((err) =>
        logger.error(err, 'Scheduled 90-day deletion purge error')
      );
    }, 6 * 60 * 60 * 1000).unref();
  })
  .catch(err => logger.error(err, 'MongoDB connection error:'));

const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
  logger.info(`Server running on port ${PORT}`);
});


process.on('uncaughtException', (err) => {
  logger.fatal(err, '💥 UNCAUGHT EXCEPTION! Shutting down...');
  process.exit(1);
});

process.on('unhandledRejection', (err) => {
  logger.fatal(err, '💥 UNHANDLED REJECTION! Shutting down...');
  process.exit(1);
});
