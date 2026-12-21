import { randomUUID } from 'node:crypto';

const WINDOW_MS = 60_000;

export class RateLimitError extends Error {
  constructor(message, { code = 'RATE_LIMIT', status = 429, retryAfterMs = 1000, apiId = '' } = {}) {
    super(message);
    this.name = 'RateLimitError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = Math.max(0, Math.round(retryAfterMs));
    this.apiId = apiId;
  }
}

function createAbortError(signal, apiId) {
  const reason = signal?.reason;
  const msg = reason instanceof Error ? reason.message : (typeof reason === 'string' && reason ? reason : 'Request aborted');
  const err = new Error(msg);
  err.name = 'AbortError';
  err.code = 'ABORTED';
  err.status = 499;
  err.apiId = apiId;
  return err;
}

export class ApiBucket {
  constructor(limits, {
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id)
  } = {}) {
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this.apiId = limits.id ?? '';
    this.maxConcurrency = Math.max(1, Number(limits.maxConcurrency ?? 1));
    this.rpm = Math.max(0, Number(limits.rpm ?? 0));
    this.onLimit = limits.onLimit === 'reject' ? 'reject' : 'queue';
    this.queueTimeoutMs = Math.max(1000, Number(limits.queueTimeoutMs ?? 60_000));
    this.maxQueueSize = Math.max(1, Number(limits.maxQueueSize ?? 50));

    this.active = 0;
    this.timestamps = [];
    this.queue = [];
    this.rpmTimer = null;
    this.disposed = false;

    this.totalRequests = 0;
    this.totalQueued = 0;
    this.totalRejected = 0;
    this.totalErrors = 0;
  }

  _prune(now = this._now()) {
    const cutoff = now - WINDOW_MS;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
  }

  _clearRpmTimer() {
    if (this.rpmTimer !== null) {
      this._clearTimer(this.rpmTimer);
      this.rpmTimer = null;
    }
  }

  _nextResetMs(now = this._now()) {
    this._prune(now);
    if (this.rpm <= 0 || this.timestamps.length < this.rpm) return 0;
    return Math.max(1, this.timestamps[0] + WINDOW_MS - now);
  }

  _scheduleRpmTimer(now = this._now()) {
    if (this.disposed || this.queue.length === 0) {
      this._clearRpmTimer();
      return;
    }
    if (this.active >= this.maxConcurrency) {
      this._clearRpmTimer();
      return;
    }
    const waitMs = this._nextResetMs(now);
    if (waitMs <= 0) {
      this._clearRpmTimer();
      return;
    }
    this._clearRpmTimer();
    this.rpmTimer = this._setTimer(() => {
      this.rpmTimer = null;
      this._drain();
    }, waitMs);
    if (typeof this.rpmTimer?.unref === 'function') {
      // Keep event loop behavior friendly during shutdown if disposed properly.
    }
  }

  _canAcquire(now) {
    this._prune(now);
    if (this.active >= this.maxConcurrency) return false;
    if (this.rpm > 0 && this.timestamps.length >= this.rpm) return false;
    return true;
  }

  _grant(enqueuedAt, now) {
    this.active += 1;
    this.timestamps.push(now);
    this.totalRequests += 1;
    const startedAt = now;
    const waitedMs = Math.max(0, startedAt - enqueuedAt);
    let released = false;
    const release = ({ errored = false } = {}) => {
      if (released) return;
      released = true;
      if (errored) this.totalErrors += 1;
      if (this.active > 0) this.active -= 1;
      this._drain();
    };
    return { release, waitedMs, startedAt };
  }

  _drain() {
    if (this.disposed) return;
    while (this.queue.length > 0) {
      const now = this._now();
      if (!this._canAcquire(now)) {
        this._scheduleRpmTimer(now);
        return;
      }
      const waiter = this.queue.shift();
      waiter.cleanup();
      waiter.resolve(this._grant(waiter.enqueuedAt, now));
    }
    this._clearRpmTimer();
  }

  acquire({ signal } = {}) {
    if (this.disposed) {
      return Promise.reject(new RateLimitError(`API "${this.apiId}" bucket has been disposed`, {
        code: 'BUCKET_DISPOSED',
        status: 503,
        retryAfterMs: 1000,
        apiId: this.apiId
      }));
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal, this.apiId));
    }

    const now = this._now();
    if (this.queue.length === 0 && this._canAcquire(now)) {
      return Promise.resolve(this._grant(now, now));
    }

    const retryAfterMs = this.rpm > 0 && this.timestamps.length >= this.rpm
      ? Math.max(1, this.timestamps[0] + WINDOW_MS - now)
      : 1000;

    if (this.onLimit === 'reject') {
      this.totalRejected += 1;
      const reason = this.active >= this.maxConcurrency
        ? `concurrency limit reached (${this.maxConcurrency})`
        : `RPM limit reached (${this.rpm}/min)`;
      return Promise.reject(new RateLimitError(`API "${this.apiId}" rate limited: ${reason}`, {
        code: 'RATE_LIMIT',
        status: 429,
        retryAfterMs,
        apiId: this.apiId
      }));
    }

    if (this.queue.length >= this.maxQueueSize) {
      this.totalRejected += 1;
      return Promise.reject(new RateLimitError(
        `API "${this.apiId}" queue full (${this.maxQueueSize})`,
        {
          code: 'QUEUE_FULL',
          status: 429,
          retryAfterMs,
          apiId: this.apiId
        }
      ));
    }

    this.totalQueued += 1;
    return new Promise((resolve, reject) => {
      const waiter = {
        enqueuedAt: now,
        resolve,
        reject,
        timeoutId: null,
        onAbort: null,
        cleanup() {
          if (waiter.timeoutId !== null) {
            self._clearTimer(waiter.timeoutId);
            waiter.timeoutId = null;
          }
          if (signal && waiter.onAbort) {
            signal.removeEventListener('abort', waiter.onAbort);
            waiter.onAbort = null;
          }
        }
      };
      const self = this;

      const removeWaiter = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        waiter.cleanup();
        this._drain();
      };

      if (signal) {
        waiter.onAbort = () => {
          removeWaiter();
          reject(createAbortError(signal, this.apiId));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      waiter.timeoutId = this._setTimer(() => {
        this.totalRejected += 1;
        removeWaiter();
        reject(new RateLimitError(
          `API "${this.apiId}" timed out waiting in queue (${this.queueTimeoutMs}ms)`,
          {
            code: 'QUEUE_TIMEOUT',
            status: 429,
            retryAfterMs: this._nextResetMs() || 1000,
            apiId: this.apiId
          }
        ));
      }, this.queueTimeoutMs);

      this.queue.push(waiter);
      this._scheduleRpmTimer(now);
    });
  }

  updateLimits(limits) {
    this.maxConcurrency = Math.max(1, Number(limits.maxConcurrency ?? this.maxConcurrency));
    this.rpm = Math.max(0, Number(limits.rpm ?? this.rpm));
    this.onLimit = limits.onLimit === 'reject' ? 'reject' : 'queue';
    this.queueTimeoutMs = Math.max(1000, Number(limits.queueTimeoutMs ?? this.queueTimeoutMs));
    this.maxQueueSize = Math.max(1, Number(limits.maxQueueSize ?? this.maxQueueSize));
    this._drain();
  }

  resetStats() {
    this.totalRequests = 0;
    this.totalQueued = 0;
    this.totalRejected = 0;
    this.totalErrors = 0;
  }

  stats(now = this._now()) {
    this._prune(now);
    return {
      apiId: this.apiId,
      active: this.active,
      queued: this.queue.length,
      rpmUsed: this.timestamps.length,
      rpmLimit: this.rpm,
      maxConcurrency: this.maxConcurrency,
      onLimit: this.onLimit,
      queueTimeoutMs: this.queueTimeoutMs,
      maxQueueSize: this.maxQueueSize,
      nextResetMs: this._nextResetMs(now),
      totalRequests: this.totalRequests,
      totalQueued: this.totalQueued,
      totalRejected: this.totalRejected,
      totalErrors: this.totalErrors
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._clearRpmTimer();
    const pending = this.queue.splice(0);
    for (const waiter of pending) {
      waiter.cleanup();
      waiter.reject(new RateLimitError(`API "${this.apiId}" removed or gateway shutting down`, {
        code: 'BUCKET_DISPOSED',
        status: 503,
        retryAfterMs: 1000,
        apiId: this.apiId
      }));
    }
  }
}

export class RateLimiter {
  constructor(clockOptions = {}) {
    this._clockOptions = clockOptions;
    this.buckets = new Map();
  }

  syncApis(apis = []) {
    const activeIds = new Set();
    for (const api of apis) {
      activeIds.add(api.id);
      const existing = this.buckets.get(api.id);
      if (existing) {
        existing.updateLimits(api);
      } else {
        this.buckets.set(api.id, new ApiBucket(api, this._clockOptions));
      }
    }
    for (const [id, bucket] of this.buckets) {
      if (!activeIds.has(id)) {
        bucket.dispose();
        this.buckets.delete(id);
      }
    }
  }

  ensureBucket(api) {
    let bucket = this.buckets.get(api.id);
    if (!bucket) {
      bucket = new ApiBucket(api, this._clockOptions);
      this.buckets.set(api.id, bucket);
    }
    return bucket;
  }

  acquire(apiId, options = {}) {
    const bucket = this.buckets.get(apiId);
    if (!bucket) {
      return Promise.reject(new RateLimitError(`API "${apiId}" is not configured`, {
        code: 'NOT_FOUND',
        status: 404,
        retryAfterMs: 0,
        apiId
      }));
    }
    return bucket.acquire(options);
  }

  getStats() {
    const out = {};
    for (const [id, bucket] of this.buckets) {
      out[id] = bucket.stats();
    }
    return out;
  }

  resetStats() {
    for (const bucket of this.buckets.values()) {
      bucket.resetStats();
    }
  }

  dispose() {
    for (const bucket of this.buckets.values()) {
      bucket.dispose();
    }
    this.buckets.clear();
  }
}

export class RequestLogBuffer {
  constructor({ maxEntries = 100 } = {}) {
    this.maxEntries = Math.max(1, maxEntries);
    this.entries = [];
  }

  add(entry) {
    const record = {
      id: entry.id ?? randomUUID(),
      ts: entry.ts ?? new Date().toISOString(),
      apiId: String(entry.apiId ?? ''),
      source: String(entry.source ?? 'http-proxy'),
      method: String(entry.method ?? 'POST'),
      path: String(entry.path ?? ''),
      model: String(entry.model ?? ''),
      status: Number(entry.status ?? 0),
      waitedMs: Math.max(0, Math.round(Number(entry.waitedMs ?? 0))),
      durationMs: Math.max(0, Math.round(Number(entry.durationMs ?? 0))),
      ok: Boolean(entry.ok),
      error: entry.error ? String(entry.error).slice(0, 400) : ''
    };
    this.entries.push(record);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    return record;
  }

  list(limit = 50) {
    const n = Math.max(1, Math.min(this.maxEntries, Number(limit) || 50));
    return this.entries.slice(-n).reverse();
  }

  clear() {
    this.entries.length = 0;
  }
}
