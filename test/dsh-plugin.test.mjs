import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import * as plugin from '../dsh-plugin/index.mjs';
import { parseModelListing } from '../src/model-discovery.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function createMockCordisContext({
  useConnection = true,
  useWebServer = false,
  useSettings = false,
  initialSubagentSettings = { enabled: false, allowedModels: [] },
  conflictOnce = false
} = {}) {
  const disposers = [];
  const registeredRoutes = new Map();
  const webPrefixes = [];
  const registeredSkills = [];
  const listeners = new Map();
  let llmRegistered = null;
  let llmReplaceCount = 0;
  let settingsRev = 1;
  let shouldConflict = conflictOnce;
  const subagentState = {
    enabled: Boolean(initialSubagentSettings.enabled),
    allowedModels: (initialSubagentSettings.allowedModels || []).map((r) => ({ ...r }))
  };
  const settingsMutateCalls = [];

  const settingsService = {
    writable: true,
    describe() {
      return [{
        ns: 'subagent-model-selection-settings',
        autoGenerate: false,
        schema: {},
        value: {
          enabled: subagentState.enabled,
          allowedModels: subagentState.allowedModels.map((r) => ({ ...r }))
        },
        revision: settingsRev,
        applies: 'live'
      }];
    },
    async mutate(ns, ops, expectedRevision) {
      if (ns !== 'subagent-model-selection-settings') throw new Error(`unexpected ns ${ns}`);
      if (shouldConflict) {
        shouldConflict = false;
        settingsRev += 1;
        const err = new Error('conflict');
        err.code = 'SETTINGS_CONFLICT';
        throw err;
      }
      if (expectedRevision !== undefined && expectedRevision !== settingsRev) {
        const err = new Error(`conflict ${expectedRevision} vs ${settingsRev}`);
        err.code = 'SETTINGS_CONFLICT';
        throw err;
      }
      settingsMutateCalls.push({ ops, expectedRevision });
      for (const op of ops) {
        if (op.op === 'set' && op.path[0] === 'enabled') subagentState.enabled = Boolean(op.value);
        if (op.op === 'set' && op.path[0] === 'allowedModels') {
          subagentState.allowedModels = op.value.map((r) => ({ ...r }));
        }
      }
      settingsRev += 1;
    }
  };

  const ctx = {
    logger: { info() {}, log() {}, warn() {}, error() {} },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => { if (typeof d === 'function') d(); };
    },
    on(name, fn) {
      listeners.set(name, fn);
      const dispose = () => listeners.delete(name);
      disposers.push(dispose);
      return dispose;
    },
    get(name) {
      if (name === 'subagentModelSelection') {
        return {
          allowedRoutes: () => (subagentState.enabled ? subagentState.allowedModels.map((r) => ({ ...r })) : undefined)
        };
      }
      if (useSettings && name === 'settings') return settingsService;
      return undefined;
    },
    inject(deps, cb) {
      if (deps.includes('llm')) {
        cb({
          ...ctx,
          llm: {
            registerAdapter(providers, adapter) {
              llmRegistered = { providers: [...providers], adapter };
              const handle = () => { llmRegistered = null; };
              handle.replace = (next) => {
                llmReplaceCount += 1;
                llmRegistered = { providers: [...next], adapter };
              };
              return handle;
            }
          }
        });
      }
      if (deps.includes('skills')) {
        cb({
          ...ctx,
          skills: {
            register(def) {
              registeredSkills.push(def);
              return () => {
                const idx = registeredSkills.indexOf(def);
                if (idx >= 0) registeredSkills.splice(idx, 1);
              };
            }
          }
        });
      }
      if (useSettings && deps.includes('settings')) {
        cb({
          ...ctx,
          settings: settingsService
        });
      }
      if (useConnection && deps.includes('connection')) {
        cb({
          ...ctx,
          connection: {
            fetch: {
              register(route) {
                registeredRoutes.set(route.path, route);
                return () => { registeredRoutes.delete(route.path); };
              }
            }
          }
        });
      }
      if (useWebServer && deps.includes('webServer')) {
        cb({
          ...ctx,
          webServer: {
            register(entry) {
              webPrefixes.push(entry);
              return () => {
                const idx = webPrefixes.indexOf(entry);
                if (idx >= 0) webPrefixes.splice(idx, 1);
              };
            }
          }
        });
      }
    }
  };

  return {
    ctx,
    registeredRoutes,
    webPrefixes,
    registeredSkills,
    listeners,
    subagentState,
    settingsMutateCalls,
    getLlm: () => llmRegistered,
    getLlmReplaceCount: () => llmReplaceCount,
    async dispose() {
      for (const d of disposers.reverse()) {
        await d();
      }
    }
  };
}

test('package.json, cordis.patch.yml, locales, and SKILL.md satisfy zero-build DSH bundle rules', async () => {
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-easy-proxy');
  assert.equal(pkg.dependencies, undefined, 'must have zero runtime npm dependencies');
  assert.equal(pkg.scripts?.prepare, undefined, 'must have no prepare script');
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh?.client?.platform, 'web');

  for (const target of Object.values(pkg.exports)) {
    if (target.includes('*')) continue;
    await access(path.join(ROOT, target));
  }
  await access(path.join(ROOT, 'cordis.patch.yml'));
  await access(path.join(ROOT, 'locale', 'zh.json'));
  await access(path.join(ROOT, 'locale', 'en.json'));
  await access(path.join(ROOT, 'skills', 'easy-proxy', 'SKILL.md'));
  await access(path.join(ROOT, 'web', 'index.html'));
  await access(path.join(ROOT, 'bin', 'easy-proxy.mjs'));

  const skillText = await readFile(path.join(ROOT, 'skills', 'easy-proxy', 'SKILL.md'), 'utf8');
  assert.match(skillText, /^---\r?\nname:\s*easy-proxy\r?\ndescription:\s*".+"\r?\n---/);
  assert.match(skillText, /provider.*easy-proxy/);
  assert.match(skillText, /一轮回复/);
});

test('dsh-plugin/index.mjs registers llm adapter, skill, exact connection routes, CRUD, and cleans up', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'easyproxy-plugin-'));
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'gpt-demo' }] }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`;

  assert.deepEqual(plugin.inject, [], 'top-level inject must stay empty');

  const host = createMockCordisContext({
    useConnection: true,
    useWebServer: false,
    useSettings: true,
    initialSubagentSettings: {
      enabled: false,
      allowedModels: [{ provider: 'o2a', model: 'deepseek-v4.1-flash-free' }]
    },
    conflictOnce: true
  });
  plugin.apply(host.ctx, {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    autoPort: false,
    configPath: path.join(tmpDir, 'config.json')
  });

  try {
    // Wait a tick for async skill registration & gateway startup
    await new Promise((r) => setTimeout(r, 60));

    assert.ok(host.getLlm(), 'llm adapter should register');
    assert.deepEqual(host.getLlm().providers, ['easy-proxy']);
    assert.equal(host.registeredSkills.length, 1);
    assert.equal(host.registeredSkills[0].name, 'easy-proxy');

    // Every registered connection.fetch route must be an exact static path
    for (const routePath of host.registeredRoutes.keys()) {
      assert.equal(routePath.endsWith('/'), false, `dynamic prefix route not allowed: ${routePath}`);
    }

    const callRoute = async (p, method, body) => {
      const route = host.registeredRoutes.get(p);
      assert.ok(route, `route missing: ${p}`);
      assert.ok(route.methods.includes(method));
      const req = new Request(`http://127.0.0.1:3080${p}`, {
        method,
        ...(body !== undefined
          ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
          : {})
      });
      const res = await route.fetch(req);
      return { status: res.status, json: await res.json() };
    };

    const st0 = await callRoute('/api/easy-proxy/status', 'GET');
    assert.equal(st0.status, 200);
    assert.equal(st0.json.version, JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version);
    assert.equal(st0.json.gateway.status, 'ready');
    assert.equal(st0.json.dsh.llmRegistered, true);
    assert.equal(st0.json.dsh.skillRegistered, true);
    assert.equal(st0.json.dsh.subagentSelection.canAutoAuthorize, true);

    const replacesBefore = host.getLlmReplaceCount();

    // Create API with reasoning efforts
    const created = await callRoute('/api/easy-proxy/apis/save', 'POST', {
      id: 'demo',
      name: 'Demo API',
      protocol: 'openai',
      baseUrl: upstreamUrl,
      apiKey: 'sk-super-secret-1234',
      model: 'gpt-demo',
      extraModels: ['gpt-mini'],
      subagentPresets: [{ model: 'gpt-demo', presetId: 'preset-copy' }],
      reasoningEfforts: ['off', 'high', 'max'],
      defaultReasoningEffort: 'high',
      maxConcurrency: 2,
      rpm: 15
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.api.hasApiKey, true);
    assert.equal(created.json.api.apiKey, undefined, 'raw apiKey must never leak');
    assert.deepEqual(created.json.api.reasoningEfforts, ['off', 'high', 'max']);
    assert.deepEqual(created.json.api.subagentPresets, [{ model: 'gpt-demo', presetId: 'preset-copy' }]);
    assert.equal(created.json.status.dsh.presetLink.mappedRoutes, 1);
    assert.ok(host.registeredRoutes.has('/api/easy-proxy/preset-jobs/next'));
    assert.ok(host.registeredRoutes.has('/api/easy-proxy/preset-jobs/finish'));
    for (const endpoint of ['preset-jobs/next', 'preset-jobs/finish', 'apis/save']) {
      const response = await fetch(`${st0.json.gateway.listenUrl}/api/easy-proxy/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(endpoint === 'apis/save' ? { targetId: 'demo', subagentPresets: [] } : { v: 1 })
      });
      assert.equal(response.status, endpoint === 'apis/save' ? 403 : 404);
    }
    assert.equal(created.json.api.defaultReasoningEffort, 'high');
    assert.ok(host.getLlmReplaceCount() > replacesBefore, 'llm registration should hot-reload');

    // Wait for async settings auto-authorization (including 1x SETTINGS_CONFLICT retry)
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(host.subagentState.enabled, true, 'auto-auth must enable subagent model selection');
    assert.deepEqual(host.subagentState.allowedModels, [
      { provider: 'o2a', model: 'deepseek-v4.1-flash-free' },
      { provider: 'easy-proxy', model: 'demo' },
      { provider: 'easy-proxy', model: 'demo/gpt-mini' }
    ]);

    // Explicit one-click subagent auth endpoint is idempotent
    const authRes = await callRoute('/api/easy-proxy/subagent-auth', 'POST', { enable: true });
    assert.equal(authRes.status, 200);
    assert.equal(authRes.json.result.synced, true);
    assert.equal(authRes.json.result.changed, false);

    // Discover models using stored apiKey via targetId
    const disc = await callRoute('/api/easy-proxy/apis/discover', 'POST', { targetId: 'demo' });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.count, 1);
    assert.equal(disc.json.models[0].id, 'gpt-demo');

    // Update API without sending apiKey -> preserves existing key & reasoning
    const updated = await callRoute('/api/easy-proxy/apis/save', 'POST', {
      targetId: 'demo',
      id: 'demo',
      name: 'Demo API v2',
      rpm: 30
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.api.hasApiKey, true);
    assert.equal(updated.json.api.rpm, 30);
    assert.deepEqual(updated.json.api.reasoningEfforts, ['off', 'high', 'max']);
    assert.deepEqual(updated.json.api.subagentPresets, created.json.api.subagentPresets);

    // Probe connectivity
    const probe = await callRoute('/api/easy-proxy/apis/test', 'POST', { id: 'demo' });
    assert.equal(probe.json.probe.ok, true);
    assert.equal(probe.json.probe.status, 200);

    // Logs recorded
    const logs = await callRoute('/api/easy-proxy/logs', 'GET');
    assert.ok(logs.json.logs.length >= 1);

    // Delete API -> prunes easy-proxy routes while preserving o2a
    const deleted = await callRoute('/api/easy-proxy/apis/delete', 'POST', { id: 'demo' });
    assert.equal(deleted.json.deleted, 'demo');
    assert.equal(deleted.json.config.apis.length, 0);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(host.subagentState.allowedModels, [
      { provider: 'o2a', model: 'deepseek-v4.1-flash-free' }
    ]);
  } finally {
    await host.dispose();
    await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseModelListing supports OpenAI array, object map, and Gemini listings', () => {
  const oa = parseModelListing({
    data: [{ id: 'gpt-4.1', display_name: 'GPT 4.1', context_length: 128000, max_tokens: 8192, input: ['text', 'image'] }]
  });
  assert.deepEqual(oa, [{
    id: 'gpt-4.1',
    name: 'GPT 4.1',
    contextWindow: 128000,
    maxTokens: 8192,
    supportsImages: true
  }]);

  const mapFmt = parseModelListing({
    models: {
      'm-fast': { name: 'Fast', limit: { context: 64000, output: 4096 }, reasoning: true }
    }
  });
  assert.deepEqual(mapFmt, [{
    id: 'm-fast',
    name: 'Fast',
    contextWindow: 64000,
    maxTokens: 4096,
    supportsReasoning: true
  }]);

  const gemini = parseModelListing({
    models: [
      { name: 'models/gemini-2.5-pro', displayName: 'Gemini Pro', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1000000 },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }
    ]
  });
  assert.deepEqual(gemini, [{
    id: 'gemini-2.5-pro',
    name: 'Gemini Pro',
    contextWindow: 1000000
  }]);
});

test('subagent auto-auth disables subagent model selection when merged route list becomes empty', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'easyproxy-empty-auth-'));
  const host = createMockCordisContext({
    useConnection: true,
    useSettings: true,
    initialSubagentSettings: {
      enabled: true,
      allowedModels: [{ provider: 'easy-proxy', model: 'stale' }]
    }
  });
  plugin.apply(host.ctx, {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    autoPort: false,
    configPath: path.join(tmpDir, 'config.json')
  });
  try {
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(host.subagentState.enabled, false);
    assert.deepEqual(host.subagentState.allowedModels, []);
  } finally {
    await host.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('dsh-plugin/index.mjs supports webServer prefix fallback', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'easyproxy-ws-'));
  const host = createMockCordisContext({ useConnection: false, useWebServer: true });
  plugin.apply(host.ctx, {
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    autoPort: false,
    configPath: path.join(tmpDir, 'config.json')
  });
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(host.webPrefixes.length, 1);
    assert.equal(host.webPrefixes[0].path, '/api/easy-proxy/');
    assert.equal(host.registeredRoutes.has('/api/easy-proxy/preset-jobs/next'), false);
    const fallback = http.createServer(host.webPrefixes[0].handler);
    await new Promise((resolve) => fallback.listen(0, '127.0.0.1', resolve));
    try {
      for (const endpoint of ['preset-jobs/next', 'preset-jobs/finish', 'apis/save']) {
        const response = await fetch(`http://127.0.0.1:${fallback.address().port}/api/easy-proxy/${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(endpoint === 'apis/save' ? { id: 'demo', subagentPresets: [] } : { v: 1 })
        });
        assert.equal(response.status, endpoint === 'apis/save' ? 403 : 404);
      }
    } finally {
      await new Promise((resolve) => { fallback.close(resolve); fallback.closeAllConnections(); });
    }
  } finally {
    await host.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('dsh-plugin/client.js loads via __ModuleLoader__, uses relative API paths, and mounts slots', async () => {
  const source = await readFile(path.join(ROOT, 'dsh-plugin', 'client.js'), 'utf8');
  assert.doesNotMatch(source, /fetch\s*\(\s*['"]\/api\//, 'must not use root-absolute /api/ fetch paths');
  assert.doesNotMatch(source, /window\.confirm/, 'must not use window.confirm');
  assert.match(source, /'api\/easy-proxy\/status'/);
  assert.match(source, /'api\/easy-proxy\/apis\/discover'/);
  assert.match(source, /'api\/easy-proxy\/subagent-auth'/);

  let loaded = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          loaded = spec;
        }
      }
    },
    console,
    navigator: { language: 'zh-CN' }
  };
  vm.runInNewContext(source, sandbox, { filename: 'dsh-plugin/client.js' });

  assert.ok(loaded);
  assert.equal(loaded.id, 'dsh-easy-proxy');

  const mod = loaded.factory((name) => {
    assert.equal(name, 'react');
    return {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useCallback: (fn) => fn,
      useEffect: () => {},
      useRef: (v) => ({ current: v }),
      useState: (v) => [v, () => {}]
    };
  });

  assert.deepEqual([...mod.inject], ['slots']);
  const registered = [];
  const disposers = [];
  mod.apply({
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    },
    slots: {
      inject(_slot, fn) {
        return fn();
      },
      register(meta, component) {
        registered.push({ meta, component });
        return () => {
          const i = registered.findIndex((r) => r.meta === meta);
          if (i >= 0) registered.splice(i, 1);
        };
      }
    }
  });

  assert.ok(registered.some((r) => r.meta.name === 'main' && r.meta.key === 'easy-proxy'));
  assert.ok(registered.some((r) => r.meta.name === 'sidebar.panellist' && r.meta.id === 'easy-proxy'));

  for (const d of disposers) d();
  assert.equal(registered.length, 0);
});
