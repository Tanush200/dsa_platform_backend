const logger = require('../utils/logger');

/**
 * In-memory key-value and list store implementing the subset of Redis commands
 * used by auth caching, clan leaderboard caching, and duel matchmaking/rooms.
 * Used when Redis is disabled (single-instance deployment).
 */
const kvStore = new Map();   // key -> { value: string, expiresAt: number | null }
const listStore = new Map(); // key -> string[]

const isExpired = (entry) =>
  entry && entry.expiresAt !== null && Date.now() >= entry.expiresAt;

const getValidEntry = (key) => {
  const entry = kvStore.get(key);
  if (!entry) return null;
  if (isExpired(entry)) {
    kvStore.delete(key);
    return null;
  }
  return entry;
};

// Periodically purge expired keys so long-lived processes do not leak memory
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of kvStore.entries()) {
    if (entry.expiresAt !== null && now >= entry.expiresAt) {
      kvStore.delete(key);
    }
  }
}, 60 * 1000).unref();

const redis = {
  async get(key) {
    const entry = getValidEntry(key);
    return entry ? entry.value : null;
  },

  async set(key, value, ...args) {
    let ttlMs = null;
    let onlyIfAbsent = false;

    for (let i = 0; i < args.length; i++) {
      const token = String(args[i]).toUpperCase();
      if (token === 'EX' && args[i + 1] !== undefined) {
        ttlMs = Number(args[++i]) * 1000;
      } else if (token === 'PX' && args[i + 1] !== undefined) {
        ttlMs = Number(args[++i]);
      } else if (token === 'NX') {
        onlyIfAbsent = true;
      }
    }

    if (onlyIfAbsent && getValidEntry(key)) {
      return null;
    }

    kvStore.set(key, {
      value: String(value),
      expiresAt: ttlMs !== null ? Date.now() + ttlMs : null,
    });
    return 'OK';
  },

  async del(...keys) {
    let removed = 0;
    for (const key of keys) {
      if (kvStore.delete(key)) removed++;
      if (listStore.delete(key)) removed++;
    }
    return removed;
  },

  async keys(pattern) {
    const escaped = String(pattern)
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    const matched = [];
    for (const key of kvStore.keys()) {
      if (getValidEntry(key) && regex.test(key)) {
        matched.push(key);
      }
    }
    return matched;
  },

  async lrange(key, start, stop) {
    const list = listStore.get(key) || [];
    const len = list.length;
    if (len === 0) return [];

    let s = start < 0 ? len + start : start;
    let e = stop < 0 ? len + stop : stop;
    if (s < 0) s = 0;
    if (e >= len) e = len - 1;
    if (s > e || s >= len) return [];

    return list.slice(s, e + 1);
  },

  async llen(key) {
    const list = listStore.get(key);
    return list ? list.length : 0;
  },

  async rpush(key, ...values) {
    let list = listStore.get(key);
    if (!list) {
      list = [];
      listStore.set(key, list);
    }
    for (const v of values) {
      list.push(String(v));
    }
    return list.length;
  },

  async lpush(key, ...values) {
    let list = listStore.get(key);
    if (!list) {
      list = [];
      listStore.set(key, list);
    }
    for (const v of values) {
      list.unshift(String(v));
    }
    return list.length;
  },

  async lrem(key, count, value) {
    const list = listStore.get(key);
    if (!list || list.length === 0) return 0;

    const target = String(value);
    let removed = 0;

    if (count === 0) {
      const next = list.filter((item) => {
        if (item === target) {
          removed++;
          return false;
        }
        return true;
      });
      if (next.length === 0) listStore.delete(key);
      else listStore.set(key, next);
      return removed;
    }

    if (count > 0) {
      const next = [];
      for (const item of list) {
        if (item === target && removed < count) {
          removed++;
        } else {
          next.push(item);
        }
      }
      if (next.length === 0) listStore.delete(key);
      else listStore.set(key, next);
      return removed;
    }

    // count < 0: remove from tail
    const limit = Math.abs(count);
    const next = [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] === target && removed < limit) {
        removed++;
      } else {
        next.unshift(list[i]);
      }
    }
    if (next.length === 0) listStore.delete(key);
    else listStore.set(key, next);
    return removed;
  },

  multi() {
    const ops = [];
    const chain = {
      lrem(key, count, value) {
        ops.push(() => redis.lrem(key, count, value));
        return chain;
      },
      rpush(key, ...values) {
        ops.push(() => redis.rpush(key, ...values));
        return chain;
      },
      lpush(key, ...values) {
        ops.push(() => redis.lpush(key, ...values));
        return chain;
      },
      del(...keys) {
        ops.push(() => redis.del(...keys));
        return chain;
      },
      set(key, value, ...args) {
        ops.push(() => redis.set(key, value, ...args));
        return chain;
      },
      async exec() {
        const results = [];
        for (const op of ops) {
          results.push([null, await op()]);
        }
        return results;
      },
    };
    return chain;
  },
};

logger.info('In-memory store initialized (Redis disabled)');

async function getJson(key) {
  const data = await redis.get(key);
  return data ? JSON.parse(data) : null;
}

async function setJson(key, data, ttlSeconds = 1800) {
  await redis.set(key, JSON.stringify(data), 'EX', ttlSeconds);
}

async function del(key) {
  await redis.del(key);
}

module.exports = { redis, getJson, setJson, del };
