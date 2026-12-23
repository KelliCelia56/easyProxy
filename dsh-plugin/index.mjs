import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore, redactSecrets } from '../src/config-store.mjs';
import { RateLimiter, RequestLogBuffer } from '../src/rate-limiter.mjs';
import { startGatewayServer } from '../src/gateway-server.mjs';
import { EasyProxyLlmAdapter, PROVIDER_ID } from '../src/llm-adapter.mjs';
import { createManagementHandlers } from '../src/api-routes.mjs';
import { PresetLink } from './preset-link.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SKILL_DIR = path.join(ROOT, 'skills', 'easy-proxy');
const SKILL_FILE = path.join(SKILL_DIR, 'SKILL.md');
const SUBAGENT_SETTINGS_NS = 'subagent-model-selection-settings';

export const name = 'easy-proxy';
// Keep top-level inject empty so optional DSH services (llm, skills, connection, webServer)
// never leave the plugin stuck in PENDING across DSH versions/profiles.
export const inject = [];

let Config;
try {
  const mod = await import('@deepseek-ai/schemastery');
  const Schema = mod.default ?? mod.Schema ?? mod;
  Config = Schema.object({
    enabled: Schema.boolean().default(true),
    host: Schema.string().default(''),
    port: Schema.number(),
    autoPort: Schema.boolean(),
    configPath: Schema.string().default(''),
    exposeStandaloneUi: Schema.boolean().default(true)
  });
} catch {
  // Running outside DSH without @deepseek-ai/schemastery installed.
}
export { Config };

function isIPv4Loopback(v4) {
  const parts = v4.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function isLoopbackRequest(req) {
  const rawAddr = String(req.socket?.remoteAddress || '').toLowerCase();
  const v4 = rawAddr.startsWith('::ffff:') ? rawAddr.slice(7) : rawAddr;
  if (rawAddr !== '::1' && !isIPv4Loopback(v4)) return false;
  const h = req.headers ?? {};
  if (h['cf-connecting-ip'] || h['x-forwarded-for'] || h.forwarded || h['x-real-ip'] || h['true-client-ip']) {
    return false;
  }
  const host = String(h.host || '');
  if (!host || /[\s@/\\?#]/.test(host)) return false;
  try {
    const parsed = new URL(`http://${host}`);
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]' && !isIPv4Loopback(parsed.hostname)) {
      return false;
    }
    if (h['sec-fetch-site'] === 'cross-site') return false;
    if (h.origin) {
      return new URL(h.origin).host === parsed.host;
    }
    return true;
  } catch {
    return false;
  }
}

function isRequestAllowedByHost(ctx, req) {
  try {
    const conn = typeof ctx.get === 'function' ? ctx.get('connection', false) : ctx.connection;
    if (conn && typeof conn.admit === 'function') {
      const admission = conn.admit(req);
      if (admission && admission.rejection === undefined && admission.peer !== undefined) {
        return true;
      }
    }
  } catch {
    // Fall through to pairing/loopback checks.
  }
  try {
    const pairing = typeof ctx.get === 'function' ? ctx.get('remoteWebUiPairing', false) : ctx.remoteWebUiPairing;
    if (pairing && typeof pairing.isPairedDevice === 'function' && pairing.isPairedDevice(req) === true) {
      return true;
    }
  } catch {
    // Ignore missing optional pairing service.
  }
  return isLoopbackRequest(req);
}

function parseSkillMarkdown(text, filePath, dirPath) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/.exec(text);
  if (!match) {
    throw new Error('easy-proxy SKILL.md requires YAML frontmatter and markdown body');
  }
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^(name|description|whenToUse):\s*(.+)$/.exec(line);
    if (!kv) continue;
    const raw = kv[2].trim();
    try {
      fields[kv[1]] = raw.startsWith('"') ? JSON.parse(raw) : raw;
    } catch {
      fields[kv[1]] = raw;
    }
  }
  if (!fields.name || !fields.description) {
    throw new Error('easy-proxy SKILL.md is missing name or description');
  }
  return {
    name: fields.name,
    description: fields.description,
    ...(fields.whenToUse ? { whenToUse: fields.whenToUse } : {}),
    source: 'bundled',
    path: filePath,
    resourceBase: { kind: 'directory', path: dirPath },
    invocation: { modelInvocable: true, userInvocable: true },
    content: match[2].trim()
  };
}

function getOptionalService(ctx, serviceName) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(serviceName, false) : ctx[serviceName];
  } catch {
    return undefined;
  }
}

async function readPackageVersion() {
  try {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.3.0';
  } catch {
    return '0.3.0';
  }
}

export function apply(ctx, config = {}) {
  if (config?.enabled === false) return;

  const logger = ctx.logger ?? console;
  const gatewayDefaults = {};
  if (config.host) gatewayDefaults.host = config.host;
  if (Number.isInteger(config.port) && config.port >= 0 && config.port <= 65535) {
    gatewayDefaults.port = config.port;
    gatewayDefaults.autoPort = config.autoPort ?? false;
  } else if (config.autoPort !== undefined) {
    gatewayDefaults.autoPort = Boolean(config.autoPort);
  }

  const configStore = new ConfigStore({
    configPath: config.configPath || undefined,
    defaults: { gateway: gatewayDefaults }
  });
  const rateLimiter = new RateLimiter();
  const logBuffer = new RequestLogBuffer({ maxEntries: 100 });

  const state = {
    version: '0.3.0',
    gatewayStatus: 'starting',
    gatewayHandle: null,
    gatewayError: null,
    llmRegistered: false,
    skillRegistered: false,
    connectionRoutesActive: false,
    lastAuthError: null,
    disposed: false,
    loaded: false
  };

  let initPromise = null;
  let restartChain = Promise.resolve();
  let authSyncChain = Promise.resolve();
  let llmHandle = null;
  let adapter = null;
  let liveSettings = null;

  const getGatewayState = () => {
    if (state.gatewayStatus === 'ready' && state.gatewayHandle) {
      return {
        status: 'ready',
        listenUrl: state.gatewayHandle.listenUrl,
        host: state.gatewayHandle.host,
        port: state.gatewayHandle.port,
        error: null
      };
    }
    return {
      status: state.gatewayStatus,
      listenUrl: '',
      host: '',
      port: 0,
      error: state.gatewayError
    };
  };

  const getExposedEasyProxyModels = () => {
    const out = [];
    const seen = new Set();
    for (const api of configStore.getConfig().apis) {
      if (!api.enabled || api.exposeToDsh === false) continue;
      if (api.protocol !== 'openai' && api.protocol !== 'anthropic') continue;
      if (!seen.has(api.id)) {
        seen.add(api.id);
        out.push(api.id);
      }
      for (const extra of api.extraModels) {
        const combo = `${api.id}/${extra}`;
        if (extra && !seen.has(combo)) {
          seen.add(combo);
          out.push(combo);
        }
      }
    }
    return out;
  };

  const getDshState = () => {
    const subSelection = getOptionalService(ctx, 'subagentModelSelection');
    let subagentSelection = null;
    if (subSelection && typeof subSelection.allowedRoutes === 'function') {
      try {
        const routes = subSelection.allowedRoutes();
        const allowed = Array.isArray(routes)
          ? routes
              .filter((r) => r && r.provider === PROVIDER_ID)
              .map((r) => r.model)
          : [];
        subagentSelection = {
          available: true,
          enabled: routes !== undefined,
          allowedEasyProxyModels: allowed,
          canAutoAuthorize: Boolean(liveSettings && liveSettings.writable),
          lastAuthError: state.lastAuthError
        };
      } catch (err) {
        subagentSelection = {
          available: true,
          enabled: false,
          allowedEasyProxyModels: [],
          canAutoAuthorize: Boolean(liveSettings && liveSettings.writable),
          lastAuthError: state.lastAuthError || (err?.message || String(err))
        };
      }
    } else {
      subagentSelection = {
        available: false,
        enabled: false,
        allowedEasyProxyModels: [],
        canAutoAuthorize: Boolean(liveSettings && liveSettings.writable),
        lastAuthError: state.lastAuthError
      };
    }
    return {
      llmRegistered: state.llmRegistered,
      skillRegistered: state.skillRegistered,
      subagentSelection,
      presetLink: presetLink.status()
    };
  };

  function routeListEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i].provider !== b[i].provider || a[i].model !== b[i].model) return false;
    }
    return true;
  }

  async function syncSubagentAuthorizationOnce({ forceEnable = false } = {}) {
    if (state.disposed) return { synced: false, reason: 'disposed' };
    const settings = liveSettings ?? getOptionalService(ctx, 'settings');
    if (!settings || typeof settings.describe !== 'function' || typeof settings.mutate !== 'function') {
      return { synced: false, reason: 'settings-unavailable' };
    }
    if (!settings.writable) {
      return { synced: false, reason: 'settings-readonly' };
    }
    const descriptors = settings.describe();
    const desc = Array.isArray(descriptors) ? descriptors.find((d) => d && d.ns === SUBAGENT_SETTINGS_NS) : undefined;
    if (!desc) {
      return { synced: false, reason: 'namespace-unavailable' };
    }

    const currentEnabled = Boolean(desc.value?.enabled);
    const currentAllowed = Array.isArray(desc.value?.allowedModels)
      ? desc.value.allowedModels
          .filter((r) => r && typeof r.provider === 'string' && typeof r.model === 'string' && r.provider && r.model)
          .map((r) => ({ provider: r.provider, model: r.model }))
      : [];

    const preserved = [];
    const seen = new Set();
    for (const r of currentAllowed) {
      if (r.provider === PROVIDER_ID) continue;
      const key = `${r.provider}\0${r.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      preserved.push(r);
    }

    const easyModels = getExposedEasyProxyModels();
    const merged = [...preserved];
    for (const model of easyModels) {
      const key = `${PROVIDER_ID}\0${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ provider: PROVIDER_ID, model });
    }

    if (merged.length === 0) {
      if (!currentEnabled && currentAllowed.length === 0) {
        state.lastAuthError = null;
        return { synced: true, changed: false, enabled: false, allowedCount: 0, easyProxyModels: [] };
      }
      await settings.mutate(
        SUBAGENT_SETTINGS_NS,
        [
          { op: 'set', path: ['enabled'], value: false },
          { op: 'set', path: ['allowedModels'], value: [] }
        ],
        desc.revision
      );
      state.lastAuthError = null;
      return { synced: true, changed: true, enabled: false, allowedCount: 0, easyProxyModels: [] };
    }

    const autoEnabled = configStore.getGateway().autoAuthorizeSubagent !== false;
    const nextEnabled = forceEnable || autoEnabled || currentEnabled;
    if (!nextEnabled && routeListEqual(merged, currentAllowed)) {
      state.lastAuthError = null;
      return { synced: true, changed: false, enabled: false, allowedCount: merged.length, easyProxyModels: easyModels };
    }
    if (nextEnabled === currentEnabled && routeListEqual(merged, currentAllowed)) {
      state.lastAuthError = null;
      return { synced: true, changed: false, enabled: nextEnabled, allowedCount: merged.length, easyProxyModels: easyModels };
    }

    await settings.mutate(
      SUBAGENT_SETTINGS_NS,
      [
        { op: 'set', path: ['enabled'], value: nextEnabled },
        { op: 'set', path: ['allowedModels'], value: merged }
      ],
      desc.revision
    );
    state.lastAuthError = null;
    return {
      synced: true,
      changed: true,
      enabled: nextEnabled,
      allowedCount: merged.length,
      easyProxyModels: easyModels
    };
  }

  function syncSubagentAuthorization(options = {}) {
    const run = async () => {
      try {
        try {
          return await syncSubagentAuthorizationOnce(options);
        } catch (err) {
          if (err?.code === 'SETTINGS_CONFLICT') {
            return await syncSubagentAuthorizationOnce(options);
          }
          throw err;
        }
      } catch (err) {
        const msg = err?.message || String(err);
        state.lastAuthError = msg;
        logger.warn?.('[easy-proxy] subagent auto-authorization failed:', msg);
        return { synced: false, reason: 'error', error: msg };
      }
    };
    const next = authSyncChain.then(run, run);
    authSyncChain = next.catch(() => {});
    return next;
  }

  async function restartGateway(gwConfig = configStore.getGateway()) {
    const run = async () => {
      if (state.gatewayHandle) {
        await state.gatewayHandle.close();
        state.gatewayHandle = null;
      }
      if (state.disposed) {
        state.gatewayStatus = 'stopped';
        return;
      }
      if (gwConfig.enabled === false) {
        state.gatewayStatus = 'disabled';
        state.gatewayError = null;
        return;
      }
      state.gatewayStatus = 'starting';
      try {
        const handle = await startGatewayServer({
          configStore,
          rateLimiter,
          logBuffer,
          version: state.version,
          standaloneUi: Boolean(config.exposeStandaloneUi ?? true),
          managementHandler: mgmt.nodeHandler,
          host: gwConfig.host,
          port: gwConfig.port,
          autoPort: gwConfig.autoPort
        });
        if (state.disposed) {
          await handle.close();
          return;
        }
        state.gatewayHandle = handle;
        state.gatewayStatus = 'ready';
        state.gatewayError = null;
        (logger.info ?? logger.log)?.call(logger, '[easy-proxy] gateway listening at', handle.listenUrl);
      } catch (err) {
        state.gatewayStatus = 'error';
        state.gatewayError = redactSecrets(err?.message || String(err), configStore.getSecrets());
        logger.error?.('[easy-proxy] failed to start gateway:', state.gatewayError);
      }
    };
    const next = restartChain.then(run, run);
    restartChain = next.catch(() => {});
    return next;
  }

  const mgmt = createManagementHandlers({
    configStore,
    rateLimiter,
    logBuffer,
    version: state.version,
    getGatewayState,
    getDshState,
    onGatewayConfigChange: async (nextGw) => {
      await restartGateway(nextGw);
    },
    onAuthorizeSubagent: async ({ forceEnable } = {}) => {
      await ensureLoaded();
      return syncSubagentAuthorization({ forceEnable: forceEnable !== false });
    }
  });

  const ensureLoaded = () => {
    if (!initPromise) {
      initPromise = (async () => {
        state.version = await readPackageVersion();
        await configStore.load();
        if (config.host || config.port !== undefined) {
          // Runtime plugin overrides take precedence without mutating config.json.
          const gw = configStore.getGateway();
          const eff = {
            ...gw,
            ...(config.host ? { host: config.host } : {}),
            ...(Number.isInteger(config.port) && config.port >= 0 && config.port <= 65535
              ? { port: config.port, autoPort: config.autoPort ?? false }
              : {})
          };
          rateLimiter.syncApis(configStore.getConfig().apis);
          state.loaded = true;
          await restartGateway(eff);
        } else {
          rateLimiter.syncApis(configStore.getConfig().apis);
          state.loaded = true;
          await restartGateway(configStore.getGateway());
        }
        if (llmHandle && typeof llmHandle.replace === 'function') {
          try {
            llmHandle.replace([PROVIDER_ID]);
          } catch {
            // Ignore replace errors after disposal.
          }
        }
        if (configStore.getGateway().autoAuthorizeSubagent !== false) {
          void syncSubagentAuthorization({ forceEnable: false });
        }
      })().catch((err) => {
        state.gatewayStatus = 'error';
        state.gatewayError = redactSecrets(err?.message || String(err), configStore.getSecrets());
        logger.error?.('[easy-proxy] initialization failed:', state.gatewayError);
      });
    }
    return initPromise;
  };

  const presetLink = new PresetLink({
    getConfig: () => configStore.getConfig(),
    getService: (name) => getOptionalService(ctx, name),
    ensureLoaded,
    logger
  });
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (event) => presetLink.created(event));
    ctx.on('agent/request', (event, next) => presetLink.request(event, next));
    ctx.on('agent/status', (event) => presetLink.statusChanged(event));
    ctx.on('agent/disposed', (event) => presetLink.disposed(event));
  }

  // Keep limiter and DSH LLM registration live whenever WebUI modifies config.
  const offConfigChange = configStore.onChange((snapshot, change) => {
    presetLink.configChanged();
    rateLimiter.syncApis(snapshot.apis);
    if (llmHandle && typeof llmHandle.replace === 'function') {
      try {
        llmHandle.replace([PROVIDER_ID]);
      } catch (err) {
        logger.warn?.('[easy-proxy] failed to refresh LLM routes:', err?.message || String(err));
      }
    }
    const shouldSyncAuth = snapshot.gateway.autoAuthorizeSubagent !== false
      && (change?.type !== 'gateway' || change?.prevGateway?.autoAuthorizeSubagent !== snapshot.gateway.autoAuthorizeSubagent);
    if (shouldSyncAuth) {
      void syncSubagentAuthorization({ forceEnable: false });
    }
  });

  ctx.effect(() => {
    state.disposed = false;
    void ensureLoaded();
    return async () => {
      state.disposed = true;
      presetLink.disconnect();
      offConfigChange();
      await initPromise?.catch(() => {});
      await restartChain.catch(() => {});
      if (state.gatewayHandle) {
        await state.gatewayHandle.close();
        state.gatewayHandle = null;
      }
      state.gatewayStatus = 'stopped';
      rateLimiter.dispose();
    };
  }, 'easy-proxy: gateway');

  // Register native DSH LLM provider (`easy-proxy`).
  if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], (llmCtx) => {
      llmCtx.effect(() => {
        const llm = llmCtx.llm ?? getOptionalService(llmCtx, 'llm');
        if (!llm || typeof llm.registerAdapter !== 'function') return undefined;
        adapter = new EasyProxyLlmAdapter({
          configStore,
          rateLimiter,
          logBuffer
        });
        llmHandle = llm.registerAdapter([PROVIDER_ID], adapter);
        state.llmRegistered = true;
        return () => {
          state.llmRegistered = false;
          const dispose = llmHandle;
          llmHandle = null;
          adapter = null;
          if (typeof dispose === 'function') dispose();
        };
      }, 'easy-proxy: llm-adapter');
    });

    // Register bundled `easy-proxy` skill.
    ctx.inject(['skills'], (skillCtx) => {
      let active = true;
      let disposeSkill = null;
      skillCtx.effect(() => {
        const skills = skillCtx.skills ?? getOptionalService(skillCtx, 'skills');
        if (!skills || typeof skills.register !== 'function') return undefined;
        void readFile(SKILL_FILE, 'utf8')
          .then((text) => {
            if (!active) return;
            const def = parseSkillMarkdown(text, SKILL_FILE, SKILL_DIR);
            disposeSkill = skills.register(def);
            state.skillRegistered = true;
          })
          .catch((err) => {
            logger.warn?.('[easy-proxy] failed to register bundled skill:', err?.message || String(err));
          });
        return () => {
          active = false;
          state.skillRegistered = false;
          if (typeof disposeSkill === 'function') {
            disposeSkill();
            disposeSkill = null;
          }
        };
      }, 'easy-proxy: skill');
    });

    // Capture live host `settings` service for automatic/one-click subagent authorization.
    ctx.inject(['settings'], (settingsCtx) => {
      settingsCtx.effect(() => {
        const settings = settingsCtx.settings ?? getOptionalService(settingsCtx, 'settings');
        if (!settings) return undefined;
        liveSettings = settings;
        void (async () => {
          await ensureLoaded();
          try {
            await ctx.root?.loader?.await?.();
          } catch {
            // Loader await is optional outside full Cordis host.
          }
          if (!state.disposed && liveSettings === settings && configStore.getGateway().autoAuthorizeSubagent !== false) {
            await syncSubagentAuthorization({ forceEnable: false });
          }
        })();
        return () => {
          if (liveSettings === settings) liveSettings = null;
        };
      }, 'easy-proxy: settings-auth-sync');
    });

    // Primary management route registration (DSH 0.3.x owner-authenticated connection.fetch.register).
    ctx.inject(['connection'], (connCtx) => {
      connCtx.effect(() => {
        const conn = connCtx.connection ?? getOptionalService(connCtx, 'connection');
        if (typeof conn?.fetch?.register !== 'function') return undefined;

        const wrap = (routePath, methods) => conn.fetch.register({
          path: routePath,
          methods,
          requestBody: 'buffered',
          async fetch(req) {
            await ensureLoaded();
            return mgmt.handle(req, routePath, { allowPresetEdit: routePath === '/api/easy-proxy/apis/save' && typeof ctx.on === 'function' });
          }
        });

        const wrapDynamic = (routePath, methods) => conn.fetch.register({
          path: routePath,
          methods,
          requestBody: 'buffered',
          async fetch(req) {
            await ensureLoaded();
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            return mgmt.handle(req, url.pathname);
          }
        });

        const disposers = [
          wrap('/api/easy-proxy/status', ['GET']),
          wrap('/api/easy-proxy/config', ['GET']),
          wrap('/api/easy-proxy/gateway', ['PUT', 'POST']),
          wrap('/api/easy-proxy/apis', ['POST']),
          wrap('/api/easy-proxy/apis/save', ['POST', 'PUT']),
          wrap('/api/easy-proxy/apis/toggle', ['POST']),
          wrap('/api/easy-proxy/apis/delete', ['POST']),
          wrap('/api/easy-proxy/apis/test', ['POST']),
          wrap('/api/easy-proxy/apis/discover', ['POST']),
          wrap('/api/easy-proxy/subagent-auth', ['POST']),
          wrap('/api/easy-proxy/logs', ['GET']),
          wrap('/api/easy-proxy/stats/reset', ['POST'])
        ];
        const disconnectPresetLink = typeof ctx.on === 'function' ? presetLink.connect() : null;
        if (disconnectPresetLink) {
          for (const action of ['next', 'finish']) {
            disposers.push(conn.fetch.register({
              path: `/api/easy-proxy/preset-jobs/${action}`,
              methods: ['POST'],
              requestBody: 'buffered',
              async fetch(req) {
                await ensureLoaded();
                return presetLink[action](req);
              }
            }));
          }
        }
        void wrapDynamic;
        state.connectionRoutesActive = true;
        return () => {
          state.connectionRoutesActive = false;
          disconnectPresetLink?.();
          for (const d of disposers) {
            if (typeof d === 'function') d();
          }
        };
      }, 'easy-proxy: connection-routes');
    });

    // Fallback management routes (DSH 0.2.x / hosts without connection.fetch.register).
    ctx.inject(['webServer'], (wsCtx) => {
      wsCtx.effect(() => {
        if (state.connectionRoutesActive) return undefined;
        const ws = wsCtx.webServer ?? getOptionalService(wsCtx, 'webServer');
        if (!ws || typeof ws.register !== 'function') return undefined;
        const dispose = ws.register({
          kind: 'prefix',
          path: '/api/easy-proxy/',
          async handler(req, res) {
            if (!isRequestAllowedByHost(ctx, req)) {
              const body = JSON.stringify({ ok: false, error: 'Unauthorized' });
              res.writeHead(403, {
                'content-type': 'application/json; charset=utf-8',
                'content-length': Buffer.byteLength(body)
              });
              res.end(body);
              return;
            }
            await ensureLoaded();
            let parsed;
            try {
              parsed = new URL(req.url || '/', `http://${req.headers?.host || '127.0.0.1'}`);
            } catch {
              parsed = new URL('/', 'http://127.0.0.1');
            }
            await mgmt.nodeHandler(req, res, parsed);
          }
        });
        return () => {
          if (typeof dispose === 'function') dispose();
        };
      }, 'easy-proxy: webserver-fallback');
    });
  }
}
