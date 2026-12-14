'use strict';

function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 20, maxEntries = 10000 } = {}) {
  const buckets = new Map();

  function prune(now) {
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
    while (buckets.size >= maxEntries) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  function check(key, now = Date.now()) {
    if (!key) {
      return { allowed: true, remaining: max, retryAfterSeconds: 0 };
    }
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (!existing && buckets.size >= maxEntries) {
        prune(now);
      }
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, remaining: Math.max(0, max - 1), retryAfterSeconds: 0 };
    }
    if (existing.count >= max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }
    existing.count += 1;
    return { allowed: true, remaining: Math.max(0, max - existing.count), retryAfterSeconds: 0 };
  }

  function reset() {
    buckets.clear();
  }

  return { check, reset };
}

function getClientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function createAuthRateLimitMiddleware({
  windowMs = 15 * 60 * 1000,
  maxPerIp = 25,
  maxPerEmail = 8,
  keyPrefix = 'auth',
} = {}) {
  const ipLimiter = createRateLimiter({ windowMs, max: maxPerIp });
  const emailLimiter = createRateLimiter({ windowMs, max: maxPerEmail });

  const middleware = (req, res, next) => {
    const now = Date.now();
    const ip = getClientIp(req);
    const ipRes = ipLimiter.check(`${keyPrefix}:ip:${ip}`, now);
    if (!ipRes.allowed) {
      res.set('Retry-After', String(ipRes.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many requests, please try again later' });
    }

    const rawEmail = req.body && typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (rawEmail) {
      const emailRes = emailLimiter.check(`${keyPrefix}:email:${rawEmail}`, now);
      if (!emailRes.allowed) {
        res.set('Retry-After', String(emailRes.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many requests, please try again later' });
      }
    }

    return next();
  };

  middleware.reset = () => {
    ipLimiter.reset();
    emailLimiter.reset();
  };

  return middleware;
}

module.exports = {
  createRateLimiter,
  createAuthRateLimitMiddleware,
  getClientIp,
};
