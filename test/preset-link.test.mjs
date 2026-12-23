import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigStore, normalizeConfig, validateApiEntry } from '../src/config-store.mjs';
import { EasyProxyLlmAdapter, resolveExposedRoute } from '../src/llm-adapter.mjs';
import { PresetLink } from '../dsh-plugin/preset-link.mjs';
import { RateLimiter, RequestLogBuffer } from '../src/rate-limiter.mjs';

const fixtureApi = {
  id: 'studio', model: 'writer', protocol: 'openai', baseUrl: 'http://127.0.0.1:12345',
  extraModels: ['lab/visual/v2', 'general'],
  subagentPresets: [{ model: 'writer', presetId: 'A' }, { model: 'lab/visual/v2', presetId: 'B' }]
};
const json = (data, status = 200) => Response.json(data, { status });
const req = (data, signal) => new Request('https://local.test/jobs', { method: 'POST', body: JSON.stringify(data), signal });
const errorCode = (code) => (error) => error.code === code;

test('preset mappings follow actual model names, validate input, survive old clients and clone all snapshots', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'easyproxy-maps-'));
  try {
    const store = new ConfigStore({ configPath: path.join(dir, 'config.json') });
    const old = { ...fixtureApi };
    delete old.subagentPresets;
    assert.deepEqual(validateApiEntry(old).subagentPresets, []);
    await store.upsertApi({ ...fixtureApi, apiKey: 'kept-key', reasoningEfforts: ['high'] });
    const catalog = new EasyProxyLlmAdapter({ configStore: store });
    const modelsBefore = await catalog.listModels();
    await store.upsertApi({ model: 'lab/visual/v2', extraModels: ['general', 'writer'], rpm: 5 }, 'studio');
    assert.equal(resolveExposedRoute(store.getConfig(), 'studio').binding.presetId, 'B');
    assert.equal(resolveExposedRoute(store.getConfig(), 'studio/writer').binding.presetId, 'A');
    assert.equal(resolveExposedRoute(store.getConfig(), 'studio/general').binding, undefined);
    const saved = store.getConfig();
    saved.apis[0].subagentPresets[0].presetId = 'CORRUPTED';
    store.getApi('studio').subagentPresets[0].presetId = 'CORRUPTED';
    store.toPublicConfig().apis[0].subagentPresets[0].presetId = 'CORRUPTED';
    assert.equal(store.getApi('studio').subagentPresets[0].presetId, 'A');
    assert.equal(store.getApi('studio').apiKey, 'kept-key');
    await store.upsertApi({ model: 'writer', extraModels: fixtureApi.extraModels, rpm: 10 }, 'studio');
    assert.deepEqual(await catalog.listModels(), modelsBefore);
    assert.deepEqual(store.getApi('studio').reasoningEfforts, ['high']);
    for (const invalid of [
      null, {}, [null], [{ model: 'unknown', presetId: 'A' }],
      [{ model: 'writer', presetId: '' }], [{ model: 'writer', presetId: 1 }],
      [{ model: 'writer', presetId: 'a\n' }],
      [{ model: 'writer', presetId: 'A' }, { model: 'writer', presetId: 'B' }]
    ]) await assert.rejects(store.upsertApi({ subagentPresets: invalid }, 'studio'), { status: 400 });
    await store.upsertApi({ ...fixtureApi, id: 'other', subagentPresets: [{ model: 'writer', presetId: 'C' }] });
    assert.equal(resolveExposedRoute(store.getConfig(), 'other').binding.presetId, 'C');
    await store.toggleApi('studio', false);
    assert.equal(resolveExposedRoute(store.getConfig(), 'studio'), null);
    await store.toggleApi('studio', true);
    await store.upsertApi({ extraModels: ['general'] }, 'studio');
    assert.deepEqual(store.getApi('studio').subagentPresets, [{ model: 'writer', presetId: 'A' }]);
    await store.upsertApi({ subagentPresets: [] }, 'studio');
    assert.deepEqual(store.getApi('studio').subagentPresets, []);
    await store.deleteApi('other');
    await store.load();
    assert.equal(store.getConfig().version, 1);
    assert.equal(store.getConfig().apis.length, 1);
    assert.deepEqual(store.getApi('studio').subagentPresets, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function hostFixture({ budgetMs = 200, maxJobs = 16, withReader = true } = {}) {
  let config = normalizeConfig({ apis: [fixtureApi] });
  const sessions = new Map();
  const agents = new Map();
  const bindings = new Map([['parent', 'PARENT']]);
  const services = { agents, sessions };
  if (withReader) services.presetReader = {
    apiVersion: 1,
    async read(agent, query) {
      assert.equal(agents.get(agent.session.id), agent);
      assert.equal(query.action, 'current');
      const presetId = bindings.get(agent.session.id) ?? null;
      return { apiVersion: 1, sessionId: agent.session.id, presetId, enabled: presetId !== null, selectedPresetId: 'GLOBAL' };
    }
  };
  const link = new PresetLink({ getConfig: () => config, getService: (name) => services[name],
    ensureLoaded: async () => {}, budgetMs, pollMs: 50, maxJobs });
  const disconnect = link.connect();
  function agent(id, { model = 'studio', provider = 'easy-proxy', origin = 'subagent', descriptor = 'spawn', seeded = false } = {}) {
    const session = {
      id, header: { origin, parentSession: 'parent', isSeeded: seeded }, seq: 2, inheritedEventCount: 0,
      async readEvents(from, to) {
        assert.equal(from, 0);
        assert.equal(to, 2);
        return descriptor ? [{ type: 'subagent/descriptor', data: { provider: descriptor } }] : [];
      }
    };
    const instance = { session, model: { current: () => ({ provider, model }) } };
    agents.set(id, instance);
    sessions.set(id, session);
    return instance;
  }
  async function next(signal) { return (await link.next(req({ v: 1 }, signal))).json(); }
  async function finish(job, outcome = 'bound', code) {
    return link.finish(req({ v: 1, jobId: job.jobId, outcome, ...(code ? { code } : {}) }));
  }
  return { link, agent, next, finish, bindings, services, disconnect,
    update(api) { config = normalizeConfig({ apis: [api] }); link.configChanged(); } };
}

test('serial creation awaits two independent session bindings, single delivery, live first-turn recheck', async () => {
  const f = hostFixture();
  const a = f.agent('a');
  const b = f.agent('b', { model: 'studio/lab/visual/v2' });
  const signal = new AbortController().signal;
  let created = false;
  const one = f.link.created({ agent: a, source: 'startup', signal }).then(() => { created = true; });
  const duplicate = f.link.created({ agent: a, source: 'startup', signal });
  const two = f.link.created({ agent: b, source: 'startup', signal });
  const [first, waiting] = [f.next(), f.next()];
  const firstJob = (await first).job;
  assert.equal(firstJob.sessionId, 'a');
  assert.equal(firstJob.presetId, 'A');
  assert.equal(created, false);
  assert.equal(f.link.status().pendingJobs, 2);
  f.bindings.set('a', 'A');
  assert.equal((await f.finish(firstJob)).status, 200);
  assert.equal((await f.finish(firstJob)).status, 409);
  await Promise.all([one, duplicate]);
  const secondJob = (await waiting).job;
  assert.equal(secondJob.sessionId, 'b');
  assert.equal(secondJob.presetId, 'B');
  assert.notEqual(secondJob.jobId, firstJob.jobId);
  f.bindings.set('b', 'B');
  await f.finish(secondJob);
  await two;
  assert.equal(f.link.status().verifiedCount, 2);
  assert.equal(f.bindings.get('parent'), 'PARENT');
  const config = { provider: 'easy-proxy', model: 'studio', reasoningEffort: 'high' };
  const request = (turn) => f.link.request({ agent: a, turn, signal }, async () => config);
  assert.equal(await request(1), config);
  f.bindings.set('a', 'changed');
  await assert.rejects(request(1), errorCode('VERIFY_FAILED'));
  assert.equal(await request(2), config, 'later turns use PE session rules');
  f.disconnect();
});

test('concurrent agents using the same route get distinct jobs and reader replacement blocks the first request', async () => {
  const f = hostFixture();
  const a = f.agent('same-a');
  const b = f.agent('same-b');
  const signal = new AbortController().signal;
  const one = f.link.created({ agent: a, source: 'startup', signal });
  const two = f.link.created({ agent: b, source: 'startup', signal });
  const firstPoll = f.next();
  const secondPoll = f.next();
  const first = (await firstPoll).job;
  f.bindings.set(first.sessionId, first.presetId);
  await f.finish(first);
  const second = (await secondPoll).job;
  assert.notEqual(second.sessionId, first.sessionId);
  assert.notEqual(second.jobId, first.jobId);
  assert.equal(first.presetId, 'A');
  assert.equal(second.presetId, 'A');
  f.bindings.set(second.sessionId, second.presetId);
  await f.finish(second);
  await Promise.all([one, two]);
  const reader = f.services.presetReader;
  f.services.presetReader = { ...reader };
  const config = { provider: 'easy-proxy', model: 'studio' };
  await assert.rejects(f.link.request({ agent: a, turn: 1, signal }, async () => config), errorCode('PRESET_UNAVAILABLE'));
  f.disconnect();
});

test('unbound and ineligible agents do not need PE; startup errors, changed routes and false acknowledgments fail closed', async () => {
  const f = hostFixture({ withReader: false });
  for (const [id, options, source] of [
    ['main', { origin: 'user' }, 'startup'], ['fork', { descriptor: 'fork', seeded: true }, 'startup'],
    ['side', { origin: 'side' }, 'startup'], ['unmapped', { model: 'studio/general' }, 'startup'],
    ['other', { provider: 'other' }, 'startup'], ['resume', {}, 'resume'], ['clear', {}, 'clear'], ['compact', {}, 'compact']
  ]) await f.link.created({ agent: f.agent(id, options), source });
  assert.equal(f.link.status().pendingJobs, 0);
  await assert.rejects(f.link.created({ agent: f.agent('missing'), source: 'startup' }), errorCode('PRESET_UNAVAILABLE'));
  await assert.rejects(f.link.created({ agent: f.agent('bad', { descriptor: null }), source: 'startup' }), errorCode('SESSION_UNVERIFIED'));
  f.disconnect();
  const g = hostFixture();
  const a = g.agent('a');
  const one = assert.rejects(g.link.created({ agent: a, source: 'startup' }), errorCode('VERIFY_FAILED'));
  const job = (await g.next()).job;
  await g.finish(job);
  await one;
  const two = assert.rejects(g.link.created({ agent: a, source: 'startup' }), errorCode('VERIFY_FAILED'));
  const job2 = (await g.next()).job;
  g.update({ ...fixtureApi, subagentPresets: [] });
  await two;
  assert.equal((await g.finish(job2)).status, 409);
  g.disconnect();
});

test('queue bounds, poll cancellation, timeout, service disconnect and late receipts', async () => {
  const f = hostFixture({ budgetMs: 80, maxJobs: 1 });
  const pollAbort = new AbortController();
  const poll = f.next(pollAbort.signal);
  await sleep(2);
  assert.equal(f.link.status().waitingClients, 1);
  pollAbort.abort();
  assert.equal((await poll).job, null);
  assert.equal(f.link.status().waitingClients, 0);
  const a = f.agent('a');
  const b = f.agent('b');
  const abort = new AbortController();
  const reason = new Error('test cancel');
  const first = assert.rejects(f.link.created({ agent: a, source: 'startup', signal: abort.signal }), (e) => e === reason);
  const job = (await f.next()).job;
  await assert.rejects(f.link.created({ agent: b, source: 'startup' }), errorCode('LINK_BUSY'));
  abort.abort(reason);
  await first;
  assert.equal((await f.finish(job)).status, 409);
  const timeout = assert.rejects(f.link.created({ agent: b, source: 'startup' }), errorCode('LINK_TIMEOUT'));
  const timedJob = (await f.next()).job;
  await timeout;
  assert.equal((await f.finish(timedJob)).status, 409);
  await assert.rejects(f.link.created({ agent: b, source: 'startup' }), errorCode('PAGE_UNAVAILABLE'));
  const disconnecting = assert.rejects(f.link.created({ agent: b, source: 'startup' }), errorCode('PAGE_UNAVAILABLE'));
  await f.next();
  f.disconnect();
  await disconnecting;
  assert.equal(f.link.status().pendingJobs, 0);
  assert.equal(f.link.status().waitingClients, 0);
});

// Evaluate the installed client factory with test-local access to the protocol and form helpers.
async function clientFixture(fetchImpl, globals = {}) {
  let factory;
  const source = await readFile(new URL('../dsh-plugin/client.js', import.meta.url), 'utf8');
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { factory = spec.factory; } } },
    fetch: fetchImpl, URLSearchParams, AbortController, AbortSignal, setTimeout, clearTimeout, console, ...globals
  };
  vm.runInNewContext(source.replace('const mod = { inject:', 'const mod = { readPresetPicker, bindPresetJob, apiToForm, presetMappingsForForm, setPresetSelection, inject:'), sandbox);
  return factory(() => ({}));
}

test('model form draft preserves preset selections through reordering, promotion, removal and cancellation', async () => {
  const client = await clientFixture(async () => { throw new Error('Unexpected fetch'); });
  const api = validateApiEntry(fixtureApi);
  let form = client.apiToForm(api);
  form = { ...form, extraModelsText: 'general, lab/visual/v2, writer, general', model: 'lab/visual/v2' };
  assert.deepEqual(JSON.parse(JSON.stringify(client.presetMappingsForForm(form))), fixtureApi.subagentPresets);
  form = client.setPresetSelection(form, 'writer', '');
  assert.deepEqual(JSON.parse(JSON.stringify(client.presetMappingsForForm(form))), [{ model: 'lab/visual/v2', presetId: 'B' }]);
  form = client.setPresetSelection(form, 'general', 'C');
  form = { ...form, model: 'new', extraModelsText: 'general' };
  assert.deepEqual(JSON.parse(JSON.stringify(client.presetMappingsForForm(form))), [{ model: 'general', presetId: 'C' }]);
  assert.deepEqual(api.subagentPresets, fixtureApi.subagentPresets, 'cancelling does not change the saved API');
});

test('page reads one directory, binds explicit targets and retries only known revision conflicts', async () => {
  let revision = 1;
  let writes = 0;
  let explicit = false;
  let enabled = false;
  let selected = 'A';
  const paths = [];
  const client = await clientFixture(async (url, options) => {
    paths.push(url);
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.ok(!url.startsWith('/'));
    if (options.method !== 'POST') return json({
      revision, presets: [{ id: 'A', name: 'same' }, { id: 'B', name: 'same' }],
      sessionReady: url.includes('sessionId='), explicit, enabled, presetId: selected
    });
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(), ['action', 'presetId', 'revision', 'sessionId'].sort());
    assert.equal(body.action, 'select-session-preset');
    assert.equal(body.sessionId, 'a/child');
    assert.equal(body.revision, revision);
    writes++;
    revision++;
    if (writes === 1) return json({ error: '预设已被其他窗口更新，请重新加载后再保存' }, 400);
    explicit = enabled = true;
    selected = body.presetId;
    return json({ revision });
  });
  const signal = new AbortController().signal;
  const dir = await client.readPresetPicker(signal);
  assert.equal(paths[0], 'preset-enhance/api?picker=1&presetId=');
  assert.equal(dir.presets.length, 2);
  const job = { sessionId: 'a/child', presetId: 'A' };
  await client.bindPresetJob(job, signal);
  assert.equal(writes, 2, 'same default was pinned explicitly');
  assert.ok(paths.some((url) => url.includes('sessionId=a%2Fchild')));
  await client.bindPresetJob(job, signal);
  assert.equal(writes, 2);
  await assert.rejects(client.bindPresetJob({ ...job, presetId: 'B' }, signal), errorCode('BINDING_CONFLICT'));
  enabled = false;
  await assert.rejects(client.bindPresetJob(job, signal), errorCode('BINDING_CONFLICT'));
  await assert.rejects(client.bindPresetJob({ ...job, presetId: 'missing' }, signal), errorCode('PRESET_MISSING'));
});

test('page rejects login, degraded and unknown responses; an ambiguous write is only read back once', async () => {
  const signal = new AbortController().signal;
  for (const [response, code] of [
    [json({}, 401), 'LOGIN_REQUIRED'], [json({}, 403), 'LOGIN_REQUIRED'], [json({}, 404), 'PRESET_UNAVAILABLE'],
    [json({ startupError: 'degraded' }), 'PRESET_UNAVAILABLE'], [json({}), 'PRESET_UNAVAILABLE'],
    [new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }), 'PRESET_UNAVAILABLE']
  ]) {
    const client = await clientFixture(async () => response);
    await assert.rejects(client.readPresetPicker(signal), errorCode(code));
  }
  let reads = 0, writes = 0;
  const job = { sessionId: 'child', presetId: 'A' };
  const client = await clientFixture(async (_url, options) => {
    if (options.method === 'POST') { writes++; throw new Error('simulated lost response'); }
    reads++;
    return json({ revision: reads, presets: [{ id: 'A', name: 'A' }], sessionReady: true,
      explicit: writes > 0, enabled: writes > 0, presetId: 'A' });
  });
  await client.bindPresetJob(job, signal);
  assert.equal(writes, 1);
  assert.equal(reads, 2);
  let attempts = 0;
  const conflict = await clientFixture(async (_url, options) => {
    if (options.method === 'POST') {
      attempts++;
      return json({ error: '预设已被其他窗口更新，请重新加载后再保存' }, 400);
    }
    return json({ revision: attempts, presets: [{ id: 'A', name: 'A' }], sessionReady: true,
      explicit: false, enabled: false, presetId: 'A' });
  });
  await assert.rejects(conflict.bindPresetJob(job, signal), errorCode('BINDING_CONFLICT'));
  assert.equal(attempts, 2);
});

test('module effect keeps a page worker active with no panel mounted and cancels idle polling on hide/unload', async () => {
  const doc = new EventTarget();
  doc.hidden = false;
  const page = new EventTarget();
  let polls = 0, finished = 0, abortedPolls = 0, explicit = false;
  const client = await clientFixture(async (url, options) => {
    if (url === 'api/easy-proxy/status') return json({ dsh: { presetLink: { bridgeVersion: 1, channelAvailable: true, mappedRoutes: 1 } } });
    if (url === 'api/easy-proxy/preset-jobs/next') {
      polls++;
      if (polls === 1) return json({ ok: true, job: { jobId: 'job', sessionId: 'child', presetId: 'A', remainingMs: 5000 } });
      return new Promise((_, reject) => {
        const onAbort = () => { abortedPolls++; reject(options.signal.reason); };
        options.signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (url === 'api/easy-proxy/preset-jobs/finish') {
      assert.deepEqual(JSON.parse(options.body), { v: 1, jobId: 'job', outcome: 'bound' });
      finished++;
      return json({ ok: true });
    }
    if (options.method === 'POST') {
      explicit = true;
      return json({ revision: 2 });
    }
    return json({ revision: 1, presets: [{ id: 'A', name: 'A' }], sessionReady: true,
      explicit, enabled: explicit, presetId: 'A' });
  }, {
    document: doc,
    addEventListener: page.addEventListener.bind(page),
    removeEventListener: page.removeEventListener.bind(page)
  });
  const disposers = [];
  client.apply({
    effect(create) { disposers.push(create()); },
    slots: { inject(_name, register) { return register(); }, register() { return () => {}; } }
  });
  const waitFor = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i++) await sleep(5);
    assert.ok(condition());
  };
  try {
    await waitFor(() => finished === 1 && polls === 2);
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => abortedPolls === 1);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => polls === 3);
  } finally {
    for (const dispose of disposers.reverse()) dispose?.();
  }
  await waitFor(() => abortedPolls === 2);
});

test('first-turn checked routes reach OpenAI and Anthropic adapter with one marker and one quota use', async () => {
  for (const protocol of ['openai', 'anthropic']) {
    const f = hostFixture();
    const api = validateApiEntry({ ...fixtureApi, protocol });
    const rateLimiter = new RateLimiter();
    rateLimiter.syncApis([api]);
    const logBuffer = new RequestLogBuffer();
    const requests = [];
    const configStore = { getConfig: () => ({ apis: [api] }), getSecrets: () => [] };
    const adapter = new EasyProxyLlmAdapter({ configStore, rateLimiter, logBuffer, fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return protocol === 'openai'
        ? json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
        : json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    } });
    const signal = new AbortController().signal;
    try {
      const results = ['studio', 'studio/lab/visual/v2'].map(async (model, index) => {
        const agent = f.agent(String(index), { model });
        await f.link.created({ agent, source: 'startup', signal });
        const config = await f.link.request({ agent, turn: 1, signal }, async () => ({ provider: 'easy-proxy', model }));
        // Fake PE's compiler injects only the session's effective marker.
        const marker = `EP_MARKER_${f.bindings.get(agent.session.id)}`;
        for await (const _ of adapter.stream({ ...config, signal, messages: [
          { role: 'system', content: [{ type: 'text', text: marker }] },
          { role: 'user', content: [{ type: 'text', text: 'task remains' }] }
        ] })) { /* consume */ }
      });
      for (let i = 0; i < 2; i++) {
        const { job } = await f.next();
        f.bindings.set(job.sessionId, job.presetId);
        await f.finish(job);
      }
      await Promise.all(results);
      const byModel = Object.fromEntries(requests.map((body) => [body.model, JSON.stringify(body)]));
      for (const [model, marker, other] of [['writer', 'A', 'B'], ['lab/visual/v2', 'B', 'A']]) {
        assert.equal(byModel[model].split(`EP_MARKER_${marker}`).length - 1, 1);
        assert.ok(!byModel[model].includes(`EP_MARKER_${other}`));
        assert.ok(byModel[model].includes('task remains'));
      }
      assert.equal(logBuffer.list(10).filter((row) => row.source === 'dsh-llm').length, 2);
      assert.equal(f.bindings.get('parent'), 'PARENT');
    } finally {
      f.disconnect();
      rateLimiter.dispose();
    }
  }
});
