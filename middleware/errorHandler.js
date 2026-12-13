const errorHandler = (err, req, res, next) => {
    err.statusCode = err.statusCode || 500;
    err.status = err.status || 'error';

    // pino-http picks this up, so each failed request is logged exactly once.
    res.err = err;

    if (process.env.NODE_ENV === 'development') {
        res.status(err.statusCode).json({
            status: err.status,
            error: err,
            message: err.message,
            stack: err.stack
        });
    } else {
        if (err.isOperational) {
            res.status(err.statusCode).json({
                status: err.status,
                message: err.message
            });
        } else if (err.expose && err.statusCode >= 400 && err.statusCode < 500) {
            // Client errors raised by body parsing (bad JSON, payload too large, etc.)
            res.status(err.statusCode).json({
                status: 'fail',
                message: err.type === 'entity.parse.failed' ? 'Invalid JSON in request body' : err.message
            });
        } else {
            res.status(500).json({
                status: 'error',
                message: 'Something went very wrong!'
            });
        }
    }
};

module.exports = errorHandler;
