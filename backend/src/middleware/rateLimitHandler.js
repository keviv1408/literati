'use strict';

function rateLimitHandler(limiter, route) {
  return (_req, res, _next, options) => {
    console.warn(`[rate-limit] ${limiter} ${route}`);
    res.status(options.statusCode).send(options.message);
  };
}

module.exports = { rateLimitHandler };
