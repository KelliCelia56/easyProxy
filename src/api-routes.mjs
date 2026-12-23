import { redactSecrets } from './config-store.mjs';
import { buildUpstreamHeaders, buildUpstreamUrl } from './gateway-server.mjs';
import { PROVIDER_ID } from './llm-adapter.mjs';
import { discoverUpstreamModels } from './model-discovery.mjs';

function jsonResponse(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store' }
  });
}

async function readJson(req) {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
  }
}

export function createManagementHandlers({
  configStore,
  rateLimiter,
  logBuffer,
  version = '0.3.0',
  getGatewayState = () => ({ status: 'stopped', listenUrl: '', host: '', port: 0, error: null }),
  getDshState = () => ({ llmRegistered: false, skillRegistered: false, subagentSelection: null }),
  onGatewayConfigChange = async () => {},
  onAuthorizeSubagent = async () => ({ synced: false, reason: 'not-supported' }),
  fetchImpl = globalThis.fetch
} = {}) {
  function buildStatusPayload() {
    const cfg = configStore.getConfig();
    const gw = getGatewayState();
    const dsh = getDshState();
    const stats = rateLimiter.getStats();
    const exposedModels = [];
    for (const api of cfg.apis) {
      if (!api.enabled || api.exposeToDsh === false) continue;
      if (api.protocol !== 'openai' && api.protocol !== 'anthropic') continue;
      exposedModels.push(api.id);
      for (const extra of api.extraModels) {
        if (extra) exposedModels.push(`${api.id}/${extra}`);
      }
    }
    return {
      ok: true,
      version,
      providerId: PROVIDER_ID,
      gateway: {
        ...gw,
        enabled: cfg.gateway.enabled,
        configuredHost: cfg.gateway.host,
        configuredPort: cfg.gateway.port,
        autoPort: cfg.gateway.autoPort,
        autoAuthorizeSubagent: cfg.gateway.autoAuthorizeSubagent !== false,
        hasGatewayToken: Boolean(cfg.gateway.gatewayToken)
      },
      dsh: {
        ...dsh,
        allEasyProxyModels: exposedModels
      },
      stats
    };
  }

  async function probeApi(api) {
    const secrets = configStore.getSecrets();
    const start = Date.now();
    const controller = new AbortController();
    const timeoutMs = Math.min(15_000, Math.max(3000, Number(api.requestTimeoutMs || 15_000)));
    const timer = setTimeout(() => controller.abort(new Error('Probe timed out')), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    let method = 'GET';
    let subPath = '';
    if (api.protocol === 'openai') {
      method = 'GET';
      subPath = '/v1/models';
    } else if (api.protocol === 'anthropic') {
      method = 'GET';
      subPath = '/v1/models';
    } else {
      method = 'HEAD';
      subPath = '';
    }

    const url = buildUpstreamUrl(api.baseUrl, subPath);
    const headers = buildUpstreamHeaders(api, {}, { omitIncomingAuth: true });
    let status = 0;
    let ok = false;
    let detail = '';

    try {
      let res = await fetchImpl(url, { method, headers, signal: controller.signal, redirect: 'follow' });
      // Some passthrough servers reject HEAD with 405; retry once with GET.
      if (method === 'HEAD' && (res.status === 405 || res.status === 501)) {
        method = 'GET';
        res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal, redirect: 'follow' });
      }
      status = res.status;
      ok = res.ok;
      if (ok) {
        detail = `HTTP ${status}`;
      } else {
        const text = await res.text().catch(() => '');
        detail = `HTTP ${status}${text ? `: ${redactSecrets(text.slice(0, 200), secrets)}` : ''}`;
      }
      await res.body?.cancel?.().catch(() => {});
    } catch (err) {
      detail = redactSecrets(err?.message || String(err), secrets);
    } finally {
      clearTimeout(timer);
    }

    const latencyMs = Date.now() - start;
    logBuffer?.add({
      apiId: api.id,
      source: 'test',
      method,
      path: subPath || '/',
      model: api.model || '',
      status,
      waitedMs: 0,
      durationMs: latencyMs,
      ok,
      error: ok ? '' : detail
    });

    return { ok, status, latencyMs, url: redactSecrets(url, secrets), method, detail };
  }

  async function handle(req, overridePath = null, { allowPresetEdit = false } = {}) {
    const secrets = () => configStore.getSecrets();
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = overridePath ?? url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (pathname === '/api/easy-proxy/status' && method === 'GET') {
        return jsonResponse(buildStatusPayload());
      }
      if (pathname === '/api/easy-proxy/config' && method === 'GET') {
        return jsonResponse({ ok: true, config: configStore.toPublicConfig() });
      }
      if (pathname === '/api/easy-proxy/gateway' && (method === 'PUT' || method === 'POST')) {
        const body = await readJson(req);
        const prev = configStore.getGateway();
        const config = await configStore.updateGateway(body);
        const next = configStore.getGateway();
        const bindChanged = prev.host !== next.host
          || prev.port !== next.port
          || prev.enabled !== next.enabled
          || prev.autoPort !== next.autoPort;
        if (bindChanged) {
          await onGatewayConfigChange(next);
        }
        return jsonResponse({ ok: true, config, status: buildStatusPayload() });
      }
      if (pathname === '/api/easy-proxy/apis' && method === 'POST') {
        const body = await readJson(req);
        if (Object.hasOwn(body ?? {}, 'subagentPresets')) return jsonResponse({ ok: false, error: 'Preset editing requires the DSH owner save route' }, 403);
        const result = await configStore.upsertApi(body, null);
        return jsonResponse({ ok: true, ...result, status: buildStatusPayload() }, 201);
      }
      if (pathname === '/api/easy-proxy/apis/save' && (method === 'POST' || method === 'PUT')) {
        const body = await readJson(req);
        if (!allowPresetEdit && Object.hasOwn(body ?? {}, 'subagentPresets')) return jsonResponse({ ok: false, error: 'Preset editing requires the DSH owner save route' }, 403);
        const targetId = typeof body?.targetId === 'string' && body.targetId.trim() ? body.targetId.trim() : null;
        const result = await configStore.upsertApi(body, targetId);
        return jsonResponse({ ok: true, ...result, status: buildStatusPayload() }, targetId ? 200 : 201);
      }
      if (pathname === '/api/easy-proxy/apis/toggle' && method === 'POST') {
        const body = await readJson(req);
        const id = typeof body?.id === 'string' ? body.id.trim() : '';
        if (!id) return jsonResponse({ ok: false, error: 'id is required' }, 400);
        const result = await configStore.toggleApi(id, body?.enabled);
        return jsonResponse({ ok: true, ...result, status: buildStatusPayload() });
      }
      if (pathname === '/api/easy-proxy/apis/delete' && method === 'POST') {
        const body = await readJson(req);
        const id = typeof body?.id === 'string' ? body.id.trim() : '';
        if (!id) return jsonResponse({ ok: false, error: 'id is required' }, 400);
        const result = await configStore.deleteApi(id);
        return jsonResponse({ ok: true, ...result, status: buildStatusPayload() });
      }
      if (pathname === '/api/easy-proxy/apis/test' && method === 'POST') {
        const body = await readJson(req);
        const id = typeof body?.id === 'string' ? body.id.trim() : '';
        if (!id) return jsonResponse({ ok: false, error: 'id is required' }, 400);
        const api = configStore.getApi(id);
        if (!api) return jsonResponse({ ok: false, error: `API "${id}" not found` }, 404);
        const probe = await probeApi(api);
        return jsonResponse({ ok: true, probe });
      }
      if (pathname === '/api/easy-proxy/apis/discover' && method === 'POST') {
        const body = await readJson(req);
        const targetId = typeof body?.targetId === 'string' && body.targetId.trim() ? body.targetId.trim() : '';
        const existing = targetId ? configStore.getApi(targetId) : null;
        const baseUrl = (typeof body?.baseUrl === 'string' && body.baseUrl.trim())
          ? body.baseUrl.trim()
          : (existing?.baseUrl || '');
        const protocol = (typeof body?.protocol === 'string' && body.protocol.trim())
          ? body.protocol.trim().toLowerCase()
          : (existing?.protocol || 'openai');
        const authHeader = (typeof body?.authHeader === 'string' && body.authHeader.trim())
          ? body.authHeader.trim()
          : (existing?.authHeader || 'auto');
        const apiKey = body?.clearApiKey === true
          ? ''
          : (typeof body?.apiKey === 'string' && body.apiKey.length > 0
              ? body.apiKey
              : (existing?.apiKey || ''));
        const extraHeaders = (body?.extraHeaders && typeof body.extraHeaders === 'object' && !Array.isArray(body.extraHeaders))
          ? body.extraHeaders
          : (existing?.extraHeaders || {});
        const discovered = await discoverUpstreamModels({
          baseUrl,
          apiKey,
          protocol,
          authHeader,
          extraHeaders,
          fetchImpl,
          secrets: configStore.getSecrets()
        });
        return jsonResponse({ ok: true, ...discovered });
      }
      if (pathname === '/api/easy-proxy/subagent-auth' && method === 'POST') {
        const body = await readJson(req).catch(() => ({}));
        const result = await onAuthorizeSubagent({
          forceEnable: body?.enable !== false
        });
        return jsonResponse({ ok: true, result, status: buildStatusPayload() });
      }

      const apiActionMatch = /^\/api\/easy-proxy\/apis\/([^/]+)\/(toggle|test)$/.exec(pathname);
      if (apiActionMatch && method === 'POST') {
        const id = decodeURIComponent(apiActionMatch[1]);
        const action = apiActionMatch[2];
        if (action === 'toggle') {
          const body = await readJson(req).catch(() => ({}));
          const result = await configStore.toggleApi(id, body?.enabled);
          return jsonResponse({ ok: true, ...result, status: buildStatusPayload() });
        }
        if (action === 'test') {
          const api = configStore.getApi(id);
          if (!api) return jsonResponse({ ok: false, error: `API "${id}" not found` }, 404);
          const probe = await probeApi(api);
          return jsonResponse({ ok: true, probe });
        }
      }

      const apiItemMatch = /^\/api\/easy-proxy\/apis\/([^/]+)$/.exec(pathname);
      if (apiItemMatch) {
        const id = decodeURIComponent(apiItemMatch[1]);
        if (method === 'PUT' || method === 'POST') {
          const body = await readJson(req);
          if (Object.hasOwn(body ?? {}, 'subagentPresets')) return jsonResponse({ ok: false, error: 'Preset editing requires the DSH owner save route' }, 403);
          const result = await configStore.upsertApi(body, id);
          return jsonResponse({ ok: true, ...result, status: buildStatusPayload() });
        }
        if (method === 'DELETE') {
          const result = await configStore.deleteApi(id);
          return jsonResponse({ ok: true, ...result, status: buildStatusPayload() });
        }
      }

      if (pathname === '/api/easy-proxy/logs' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') || 50);
        return jsonResponse({ ok: true, logs: logBuffer.list(limit) });
      }
      if (pathname === '/api/easy-proxy/stats/reset' && method === 'POST') {
        rateLimiter.resetStats();
        logBuffer.clear();
        return jsonResponse({ ok: true, status: buildStatusPayload() });
      }

      return jsonResponse({ ok: false, error: `Route not found: ${method} ${pathname}` }, 404);
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const msg = redactSecrets(err?.message || String(err), secrets());
      return jsonResponse({ ok: false, error: msg, ...(err?.code ? { code: err.code } : {}) }, status);
    }
  }

  async function nodeHandler(req, res, parsedUrl) {
    const method = (req.method || 'GET').toUpperCase();
    const urlStr = parsedUrl ? parsedUrl.toString() : `http://127.0.0.1${req.url || '/'}`;
    let body;
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          const resp = jsonResponse({ ok: false, error: 'Request body too large' }, 413);
          await writeWebResponse(resp, res);
          return;
        }
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
    }
    const webReq = new Request(urlStr, {
      method,
      headers: Object.entries(req.headers)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)]),
      ...(body && body.length > 0 ? { body } : {})
    });
    const webRes = await handle(webReq);
    await writeWebResponse(webRes, res);
  }

  return { handle, nodeHandler, buildStatusPayload };
}

async function writeWebResponse(webRes, res) {
  const headers = {};
  for (const [k, v] of webRes.headers.entries()) {
    headers[k] = v;
  }
  const buf = Buffer.from(await webRes.arrayBuffer());
  headers['content-length'] = String(buf.length);
  res.writeHead(webRes.status, headers);
  res.end(buf);
}
