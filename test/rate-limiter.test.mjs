import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiBucket, RateLimiter, RateLimitError } from '../src/rate-limiter.mjs';

function createFakeClock(start = 1_000_000) {
  let nowMs = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, at: nowMs + Math.max(0, ms), fn });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    advance(ms) {
      const target = nowMs + ms;
      while (true) {
        let earliest = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id))) {
            earliest = t;
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        nowMs = earliest.at;
        earliest.fn();
      }
      nowMs = target;
    },
    pendingTimers: () => timers.size
  };
}

test('ApiBucket enforces maxConcurrency in FIFO order', async () => {
  const bucket = new ApiBucket({ id: 'c-test', maxConcurrency: 2, rpm: 0, onLimit: 'queue' });
  const order = [];
  let activeNow = 0;
  let peakActive = 0;

  const task = async (id, holdMs) => {
    const lease = await bucket.acquire();
    order.push(`start:${id}`);
    activeNow += 1;
    peakActive = Math.max(peakActive, activeNow);
    await new Promise((r) => setTimeout(r, holdMs));
    activeNow -= 1;
    order.push(`end:${id}`);
    lease.release();
    // Idempotent second release must not break active count
    lease.release();
  };

  await Promise.all([
    task(1, 25),
    task(2, 35),
    task(3, 15),
    task(4, 15),
    task(5, 10)
  ]);

  assert.equal(peakActive, 2);
  assert.deepEqual(
    order.filter((x) => x.startsWith('start:')),
    ['start:1', 'start:2', 'start:3', 'start:4', 'start:5']
  );
  assert.equal(bucket.stats().active, 0);
  assert.equal(bucket.stats().queued, 0);
  assert.equal(bucket.stats().totalRequests, 5);
  assert.equal(bucket.stats().totalQueued, 3);
  bucket.dispose();
});

test('ApiBucket enforces 60s sliding-window RPM with fake clock', async () => {
  const clock = createFakeClock(0);
  const bucket = new ApiBucket(
    { id: 'rpm-test', maxConcurrency: 5, rpm: 2, onLimit: 'queue', queueTimeoutMs: 120_000 },
    clock
  );

  const l1 = await bucket.acquire();
  l1.release();
  clock.advance(10_000);
  const l2 = await bucket.acquire();
  l2.release();

  let thirdAcquired = false;
  const p3 = bucket.acquire().then((lease) => {
    thirdAcquired = true;
    return lease;
  });

  await Promise.resolve();
  assert.equal(thirdAcquired, false);
  assert.equal(bucket.stats().queued, 1);

  // At t=59,999ms window still has 2 hits
  clock.advance(49_999);
  await Promise.resolve();
  assert.equal(thirdAcquired, false);

  // At t=60,000ms oldest timestamp expires -> 3rd proceeds
  clock.advance(1);
  const l3 = await p3;
  assert.equal(thirdAcquired, true);
  assert.equal(l3.waitedMs, 50_000);
  l3.release();
  assert.equal(clock.pendingTimers(), 0);
  bucket.dispose();
});

test('ApiBucket reject mode returns immediate RateLimitError', async () => {
  const clock = createFakeClock(1000);
  const bucket = new ApiBucket({ id: 'rej', maxConcurrency: 1, rpm: 1, onLimit: 'reject' }, clock);
  const l1 = await bucket.acquire();

  await assert.rejects(
    () => bucket.acquire(),
    (err) => {
      assert.ok(err instanceof RateLimitError);
      assert.equal(err.code, 'RATE_LIMIT');
      assert.equal(err.status, 429);
      return true;
    }
  );
  l1.release();
  clock.advance(5_000);
  // Now concurrency is free, but RPM window is still full for 55s
  await assert.rejects(
    () => bucket.acquire(),
    (err) => {
      assert.ok(err instanceof RateLimitError);
      assert.equal(err.retryAfterMs, 55_000);
      return true;
    }
  );
  assert.equal(bucket.stats().totalRejected, 2);
  bucket.dispose();
});

test('ApiBucket handles queueTimeoutMs and maxQueueSize', async () => {
  const clock = createFakeClock(0);
  const bucket = new ApiBucket(
    { id: 'q-test', maxConcurrency: 1, rpm: 0, onLimit: 'queue', queueTimeoutMs: 5000, maxQueueSize: 1 },
    clock
  );
  const l1 = await bucket.acquire();
  const p2 = bucket.acquire();

  await assert.rejects(
    () => bucket.acquire(),
    (err) => err instanceof RateLimitError && err.code === 'QUEUE_FULL' && err.status === 429
  );

  clock.advance(5000);
  await assert.rejects(
    () => p2,
    (err) => err instanceof RateLimitError && err.code === 'QUEUE_TIMEOUT' && err.status === 429
  );

  l1.release();
  assert.equal(bucket.stats().active, 0);
  assert.equal(bucket.stats().queued, 0);
  bucket.dispose();
});

test('ApiBucket abort while queued removes waiter without consuming RPM', async () => {
  const clock = createFakeClock(0);
  const bucket = new ApiBucket(
    { id: 'ab-test', maxConcurrency: 1, rpm: 2, onLimit: 'queue', queueTimeoutMs: 60_000 },
    clock
  );
  const l1 = await bucket.acquire();
  const ac = new AbortController();
  const p2 = bucket.acquire({ signal: ac.signal });
  assert.equal(bucket.stats().queued, 1);

  ac.abort(new Error('user cancelled'));
  await assert.rejects(() => p2, (err) => err.code === 'ABORTED');
  assert.equal(bucket.stats().queued, 0);
  assert.equal(bucket.stats().rpmUsed, 1);

  l1.release();
  const l2 = await bucket.acquire();
  assert.equal(bucket.stats().rpmUsed, 2);
  l2.release();
  bucket.dispose();
});

test('ApiBucket updateLimits wakes queued waiters and RateLimiter disposes removed buckets', async () => {
  const clock = createFakeClock(0);
  const limiter = new RateLimiter(clock);
  limiter.syncApis([{ id: 'a', maxConcurrency: 1, rpm: 0, onLimit: 'queue', queueTimeoutMs: 60_000 }]);

  const l1 = await limiter.acquire('a');
  let woke = false;
  const p2 = limiter.acquire('a').then((lease) => {
    woke = true;
    return lease;
  });

  await Promise.resolve();
  assert.equal(woke, false);

  limiter.syncApis([{ id: 'a', maxConcurrency: 2, rpm: 0, onLimit: 'queue', queueTimeoutMs: 60_000 }]);
  const l2 = await p2;
  assert.equal(woke, true);
  l1.release();
  l2.release();

  // Removing API disposes queued waiters
  const l3 = await limiter.acquire('a');
  const l4 = await limiter.acquire('a');
  const p5 = limiter.acquire('a');
  limiter.syncApis([]);
  await assert.rejects(() => p5, (err) => err instanceof RateLimitError && err.code === 'BUCKET_DISPOSED');
  l3.release();
  l4.release();
  limiter.dispose();
});
