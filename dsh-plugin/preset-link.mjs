import { randomUUID } from 'node:crypto';
import { PROVIDER_ID, resolveExposedRoute } from '../src/llm-adapter.mjs';

const ERRORS = {
  PRESET_UNAVAILABLE: 'Check that preset-enhance is enabled and compatible.',
  SESSION_UNVERIFIED: 'Could not verify the newly created subagent.',
  PAGE_UNAVAILABLE: 'Open a logged-in DSH page for this instance and keep it responsive, then try again.',
  LOGIN_REQUIRED: 'Restore the DSH page login and try again.',
  PRESET_MISSING: 'The selected preset no longer exists. Update the model preset selection.',
  BINDING_CONFLICT: 'The session has another explicit selection or the preset was edited concurrently.',
  LINK_TIMEOUT: 'Preset binding timed out. The session write may have been committed; try a new dispatch.',
  LINK_BUSY: 'Too many subagents are waiting for preset binding.',
  VERIFY_FAILED: 'The model route or effective session preset changed. Check the selection and try again.'
};
const PAGE_ERRORS = new Set(Object.keys(ERRORS));

function linkError(code) {
  return Object.assign(new Error(`EasyProxy ${code}: ${ERRORS[code]}`), { code });
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

// A cancelled wait must settle even if an optional service ignores its signal.
async function abortable(operation, signal) {
  signal.throwIfAborted();
  let onAbort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
      operation()
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class PresetLink {
  constructor({ getConfig, getService, ensureLoaded, logger, budgetMs = 10000, pollMs = 20000, maxJobs = 16 }) {
    Object.assign(this, { getConfig, getService, ensureLoaded, logger, budgetMs, pollMs, maxJobs });
    this.jobs = [];
    this.waiters = [];
    this.pending = new WeakMap();
    this.cancellations = new WeakMap();
    this.expected = new WeakMap();
    this.channel = null;
    this.lastErrorCode = null;
    this.verifiedCount = 0;
  }

  get reader() {
    const reader = this.getService('presetReader');
    return reader?.apiVersion === 1 && typeof reader.read === 'function' ? reader : null;
  }

  mappedRoutes() {
    const config = this.getConfig();
    return config.apis.flatMap((api) => [api.id, ...api.extraModels.map((extra) => `${api.id}/${extra}`)])
      .filter((id) => resolveExposedRoute(config, id)?.binding).length;
  }

  status() {
    return {
      bridgeVersion: 1,
      channelAvailable: Boolean(this.channel),
      readerAvailable: Boolean(this.reader),
      mappedRoutes: this.mappedRoutes(),
      waitingClients: this.waiters.length,
      pendingJobs: this.jobs.length,
      verifiedCount: this.verifiedCount,
      lastErrorCode: this.lastErrorCode
    };
  }

  connect() {
    this.disconnect();
    const channel = new AbortController();
    this.channel = channel;
    return () => {
      if (this.channel === channel) this.disconnect();
    };
  }

  disconnect() {
    const channel = this.channel;
    this.channel = null;
    channel?.abort(linkError('PAGE_UNAVAILABLE'));
    for (const waiter of [...this.waiters]) waiter.complete({ ok: true, job: null, idle: true });
  }

  configChanged() {
    for (const job of this.jobs) {
      if (job.finished) continue;
      try {
        this.checkExpected(job.agent, job.expected);
      } catch (error) {
        job.finished = true;
        job.receive(PAGE_ERRORS.has(error?.code) ? error.code : 'VERIFY_FAILED');
      }
    }
    this.pump();
  }

  checkIdentity(agent) {
    const session = agent.session;
    if (!session?.id || this.getService('agents')?.get(session.id) !== agent
        || this.getService('sessions')?.get(session.id) !== session) {
      throw linkError('SESSION_UNVERIFIED');
    }
  }

  checkExpected(agent, expected) {
    this.checkIdentity(agent);
    const choice = agent.model.current();
    const route = resolveExposedRoute(this.getConfig(), expected.routeId);
    if (agent.session.id !== expected.sessionId || choice?.provider !== PROVIDER_ID
        || choice.model !== expected.routeId || route?.upstreamModel !== expected.upstreamModel
        || route.binding?.presetId !== expected.presetId) throw linkError('VERIFY_FAILED');
    if (!this.channel || this.channel !== expected.channel || this.reader !== expected.reader) {
      throw linkError('PRESET_UNAVAILABLE');
    }
  }

  async readCurrent(agent, expected, signal, requireBinding) {
    this.checkExpected(agent, expected);
    let result;
    try {
      result = await abortable(() => expected.reader.read(agent, { action: 'current' }, signal), signal);
    } catch {
      signal.throwIfAborted();
      throw linkError('PRESET_UNAVAILABLE');
    }
    this.checkExpected(agent, expected);
    if (result?.apiVersion !== 1 || result.sessionId !== expected.sessionId || typeof result.enabled !== 'boolean'
        || (result.presetId !== null && typeof result.presetId !== 'string')) {
      throw linkError('SESSION_UNVERIFIED');
    }
    if (requireBinding && (!result.enabled || result.presetId !== expected.presetId)) throw linkError('VERIFY_FAILED');
  }

  async created({ agent, source, signal }) {
    const session = agent?.session;
    if (source !== 'startup' || session?.header?.origin !== 'subagent' || session.header.isSeeded) return;
    const choice = agent.model?.current?.();
    if (choice?.provider !== PROVIDER_ID) return;
    await this.ensureLoaded();
    signal?.throwIfAborted();
    const route = resolveExposedRoute(this.getConfig(), choice.model);
    if (!route?.binding) return;
    if (this.pending.has(agent)) {
      await this.pending.get(agent);
      return;
    }
    if (this.expected.has(agent)) return;
    const started = performance.now();
    const run = this.bind(agent, session, route, signal);
    this.pending.set(agent, run);
    try {
      await run;
    } catch (error) {
      this.lastErrorCode = PAGE_ERRORS.has(error?.code) ? error.code : 'SESSION_UNVERIFIED';
      this.logger?.warn?.('[easy-proxy] preset link', this.lastErrorCode, route.routeId, Math.round(performance.now() - started));
      if (signal?.aborted || PAGE_ERRORS.has(error?.code)) throw error;
      throw linkError('SESSION_UNVERIFIED');
    } finally {
      this.pending.delete(agent);
    }
  }

  async bind(agent, session, route, callerSignal) {
    this.checkIdentity(agent);
    const deadline = performance.now() + this.budgetMs;
    const timeout = new AbortController();
    const cancellation = new AbortController();
    this.cancellations.set(agent, cancellation);
    const timer = setTimeout(() => timeout.abort(linkError('LINK_TIMEOUT')), this.budgetMs);
    const channel = this.channel;
    const signal = AbortSignal.any([timeout.signal, cancellation.signal, ...(callerSignal ? [callerSignal] : []), ...(channel ? [channel.signal] : [])]);
    try {
      const events = await abortable(() => session.readEvents(session.inheritedEventCount, session.seq), signal);
      const descriptor = events.find((event) => event.type === 'subagent/descriptor')?.data;
      if (descriptor?.provider === 'fork') return;
      if (!session.header.parentSession || !descriptor?.provider) throw linkError('SESSION_UNVERIFIED');
      if (descriptor.provider !== 'spawn') return;
      const reader = this.reader;
      if (!reader) throw linkError('PRESET_UNAVAILABLE');
      if (!channel) throw linkError('PAGE_UNAVAILABLE');
      const expected = {
        sessionId: session.id, routeId: route.routeId, upstreamModel: route.upstreamModel,
        presetId: route.binding.presetId, channel, reader
      };
      await this.readCurrent(agent, expected, signal, false);
      if (this.jobs.length >= this.maxJobs) throw linkError('LINK_BUSY');
      let receive;
      const receipt = new Promise((resolve) => { receive = resolve; });
      const job = { id: randomUUID(), expected, agent, deadline, signal, receive, delivered: false, finished: false };
      this.jobs.push(job);
      try {
        this.pump();
        const result = await abortable(() => receipt, signal);
        if (result !== 'bound') throw linkError(result);
        await this.readCurrent(agent, expected, signal, true);
        this.expected.set(agent, expected);
        this.verifiedCount += 1;
        this.lastErrorCode = null;
      } catch (error) {
        if (error?.code === 'LINK_TIMEOUT' && !job.delivered) throw linkError('PAGE_UNAVAILABLE');
        throw error;
      } finally {
        this.jobs.splice(this.jobs.indexOf(job), 1);
        this.pump();
      }
    } finally {
      clearTimeout(timer);
      this.cancellations.delete(agent);
    }
  }

  async request({ agent, turn, signal }, next) {
    const config = await next();
    const expected = this.expected.get(agent);
    if (expected) {
      if (expected.turn !== undefined && expected.turn !== turn) {
        this.expected.delete(agent);
        return config;
      }
      expected.turn = turn;
      if (config.provider !== PROVIDER_ID || config.model !== expected.routeId) throw linkError('VERIFY_FAILED');
      const verifySignal = AbortSignal.any([...(signal ? [signal] : []), expected.channel.signal, AbortSignal.timeout(this.budgetMs)]);
      try {
        await this.readCurrent(agent, expected, verifySignal, true);
      } catch (error) {
        this.lastErrorCode = PAGE_ERRORS.has(error?.code) ? error.code : 'VERIFY_FAILED';
        this.logger?.warn?.('[easy-proxy] preset link', this.lastErrorCode, expected.routeId);
        if (signal?.aborted || PAGE_ERRORS.has(error?.code)) throw error;
        throw linkError('VERIFY_FAILED');
      }
    }
    return config;
  }

  statusChanged({ agent, status }) {
    // Idle is emitted only after the driver has finished the turn, including retries.
    if (status === 'idle') this.expected.delete(agent);
  }

  disposed({ agent }) {
    this.cancellations.get(agent)?.abort(linkError('SESSION_UNVERIFIED'));
    this.expected.delete(agent);
  }

  pump() {
    if (!this.channel || this.mappedRoutes() === 0) {
      for (const waiter of [...this.waiters]) waiter.complete({ ok: true, job: null, idle: true });
    }
    const job = this.jobs[0];
    if (!job || job.delivered || job.finished || this.waiters.length === 0) return;
    const remainingMs = Math.floor(job.deadline - performance.now());
    if (job.signal.aborted || remainingMs <= 0) return;
    try {
      this.checkExpected(job.agent, job.expected);
    } catch (error) {
      job.finished = true;
      job.receive(PAGE_ERRORS.has(error?.code) ? error.code : 'VERIFY_FAILED');
      return;
    }
    job.delivered = true;
    this.waiters[0].complete({
      ok: true,
      job: { jobId: job.id, sessionId: job.expected.sessionId, presetId: job.expected.presetId, remainingMs }
    });
  }

  async next(req) {
    const body = await req.json().catch(() => null);
    if (body?.v !== 1 || Object.keys(body).length !== 1) return json({ ok: false }, 400);
    if (!this.channel || !this.mappedRoutes()) return json({ ok: true, job: null, idle: true });
    if (this.waiters.length >= this.maxJobs) return json({ ok: false }, 429);
    if (req.signal.aborted) return json({ ok: true, job: null });
    return new Promise((resolve) => {
      const waiter = {
        complete: (value) => {
          clearTimeout(timer);
          req.signal.removeEventListener('abort', onAbort);
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          resolve(json(value));
        }
      };
      const onAbort = () => waiter.complete({ ok: true, job: null });
      const timer = setTimeout(onAbort, this.pollMs);
      this.waiters.push(waiter);
      req.signal.addEventListener('abort', onAbort, { once: true });
      this.pump();
    });
  }

  async finish(req) {
    const body = await req.json().catch(() => null);
    const bound = body?.outcome === 'bound' && Object.keys(body).length === 3;
    const failed = body?.outcome === 'failed' && PAGE_ERRORS.has(body.code) && Object.keys(body).length === 4;
    if (body?.v !== 1 || typeof body.jobId !== 'string' || (!bound && !failed)) return json({ ok: false }, 400);
    const job = this.jobs[0];
    if (!job || job.id !== body.jobId || !job.delivered || job.finished || job.signal.aborted
        || performance.now() >= job.deadline) return json({ ok: false }, 409);
    job.finished = true;
    job.receive(bound ? 'bound' : body.code);
    return json({ ok: true });
  }
}
