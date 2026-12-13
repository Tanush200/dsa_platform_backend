const pino = require('pino');

// Human-readable output by default (including on Render). Set LOG_FORMAT=json for raw JSON.
const pretty = process.env.LOG_FORMAT !== 'json';

// Keep only the useful parts of an error. Some errors carry the raw request body
// (which may contain passwords) or large driver internals.
const serializeError = (error) => {
  const e = error instanceof Error ? pino.stdSerializers.err(error) : error;
  if (!e || typeof e !== 'object') return e;
  const { type, message, code, statusCode, stack } = e;
  return { type, message, code, statusCode, stack };
};

const options = {
  level: process.env.LOG_LEVEL || 'info',
  serializers: { err: serializeError },
};

let stream;
if (pretty) {
  const isProduction = process.env.NODE_ENV === 'production';
  stream = require('pino-pretty')({
    colorize: true,
    singleLine: true,
    sync: true,
    translateTime: 'SYS:HH:MM:ss',
    // The hosting dashboard already timestamps every line in production.
    // req/res/responseTime are summarised in the request message itself.
    ignore: `pid,hostname,req,res,responseTime${isProduction ? ',time' : ''}`,
  });
}

module.exports = pino(options, stream);
module.exports.serializeError = serializeError;
