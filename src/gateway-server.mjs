import http from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from './config-store.mjs';
import { RateLimitError } from './rate-limiter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STANDALONE_HTML_PATH = path.resolve(HERE, '..', 'web', 'index.html');
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length'
]);

const RESPONSE_DROP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'proxy-authenticate',
  'proxy-authorization',
  'trailer',
  'upgrade'
]);

const MODEL_ROUTE_PATHS = new Set([
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages'
]);

function timingSafeEqualsString(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isLoopbackAddress(address) {
  if (!address) return false;
  const norm = address.toLowerCase();
  if (norm === '::1') return true;
  const v4 = norm.startsWith('::ffff:') ? norm.slice(7) : norm;
  const parts = v4.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function hasValidGatewayToken(req, expectedToken) {
  if (!expectedToken) return true;
  const headerToken = req.headers['x-easyproxy-token'];
  if (typeof headerToken === 'string' && timingSafeEqualsString(headerToken.trim(), expectedToken)) {
    return true;
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m && timingSafeEqualsString(m[1].trim(), expectedToken)) {
      return true;
    }
  }
  return false;
}

export function buildUpstreamUrl(baseUrl, subPath = '', search = '') {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const rawSub = String(subPath || '');
  const cleanSub = rawSub ? (rawSub.startsWith('/') ? rawSub : `/${rawSub}`) : '';

  let joined;
  if (!cleanSub || cleanSub === '/') {
    joined = cleanBase;
  } else if (cleanBase.endsWith('/v1') && (cleanSub === '/v1' || cleanSub.startsWith('/v1/'))) {
    joined = cleanBase + cleanSub.slice(3);
  } else {
    joined = cleanBase + cleanSub;
  }

  if (search) {
    joined += search.startsWith('?') ? search : `?${search}`;
  }
  return joined;
}

export function buildUpstreamHeaders(api, incomingHeaders = {}, { omitIncomingAuth = true } = {}) {
  const out = {};
  const entries = incomingHeaders instanceof Headers
    ? [...incomingHeaders.entries()]
    : Object.entries(incomingHeaders ?? {});

  for (const [rawKey, rawVal] of entries) {
    if (rawVal === undefined || rawVal === null) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (key.startsWith('proxy-') || key.startsWith('x-easyproxy-')) continue;
    if (omitIncomingAuth && (key === 'authorization' || key === 'x-api-key')) continue;
    out[key] = Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal);
  }

  // Apply extra headers first or after auth? Auth header injection should win if explicitly configured;
  // apply non-conflicting extra headers before auth, then let explicit auth inject if key exists.
  if (api.extraHeaders && typeof api.extraHeaders === 'object') {
    for (const [k, v] of Object.entries(api.extraHeaders)) {
      out[k.toLowerCase()] = String(v);
    }
  }

  const authMode = String(api.authHeader || 'auto').toLowerCase();
  if (api.apiKey && authMode !== 'none') {
    if (authMode === 'auto') {
      if (api.protocol === 'anthropic') {
        out['x-api-key'] = api.apiKey;
      } else {
        out.authorization = `Bearer ${api.apiKey}`;
      }
    } else if (authMode === 'bearer') {
      out.authorization = `Bearer ${api.apiKey}`;
    } else if (authMode === 'x-api-key') {
      out['x-api-key'] = api.apiKey;
    } else {
      out[String(api.authHeader).toLowerCase()] = api.apiKey;
    }
  }

  if (api.protocol === 'anthropic' && !out['anthropic-version']) {
    out['anthropic-version'] = '2023-06-01';
  }

  return out;
}

function writeJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  if (!res.headersSent) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
      ...extraHeaders
    });
  }
  res.end(payload);
}

function readRequestBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.removeAllListeners('data');
        req.resume();
        const err = new Error('Request body too large');
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function resolveModelTarget(config, targetHeader, modelField) {
  const enabledApis = config.apis.filter((a) => a.enabled);
  const llmApis = enabledApis.filter((a) => a.protocol === 'openai' || a.protocol === 'anthropic');

  if (targetHeader) {
    const found = enabledApis.find((a) => a.id === targetHeader);
    if (!found) return null;
    if (modelField && modelField.startsWith(`${found.id}/`)) {
      return { api: found, upstreamModel: modelField.slice(found.id.length + 1) };
    }
    if (!modelField || modelField === found.id) {
      return { api: found, upstreamModel: found.model || modelField };
    }
    return { api: found, upstreamModel: modelField };
  }

  if (typeof modelField === 'string' && modelField.trim()) {
    const m = modelField.trim();
    // 1. Exact API id match
    const byId = llmApis.find((a) => a.id === m);
    if (byId) {
      return { api: byId, upstreamModel: byId.model || byId.id };
    }
    // 2. `<apiId>/<extraModel>` match
    const slash = m.indexOf('/');
    if (slash > 0) {
      const prefix = m.slice(0, slash);
      const rest = m.slice(slash + 1);
      const byPrefix = llmApis.find((a) => a.id === prefix);
      if (byPrefix && rest) {
        return { api: byPrefix, upstreamModel: rest };
      }
    }
    // 3. Unique upstream model match
    const byModel = llmApis.filter((a) => a.model === m || a.extraModels.includes(m));
    if (byModel.length === 1) {
      return { api: byModel[0], upstreamModel: m };
    }
    if (byModel.length > 1) {
      return { ambiguous: true, matches: byModel.map((a) => a.id) };
    }
  }

  return null;
}

function buildModelsListPayload(config) {
  const data = [];
  for (const api of config.apis) {
    if (!api.enabled || (api.protocol !== 'openai' && api.protocol !== 'anthropic')) continue;
    data.push({
      id: api.id,
      object: 'model',
      created: 0,
      owned_by: `easy-proxy:${api.protocol}`,
      description: api.notes || api.name
    });
    for (const extra of api.extraModels) {
      if (!extra || extra === api.model) continue;
      data.push({
        id: `${api.id}/${extra}`,
        object: 'model',
        created: 0,
        owned_by: `easy-proxy:${api.protocol}`,
        description: api.notes || api.name
      });
    }
  }
  return { object: 'list', data };
}

function formatOpenAiError(status, message, code = 'proxy_error', type = 'api_error') {
  return {
    error: {
      message,
      type,
      code
    }
  };
}

function mapProxyErrorStatus(err) {
  if (err instanceof RateLimitError) return err.status || 429;
  if (err?.status && Number.isInteger(err.status)) return err.status;
  if (err?.name === 'AbortError' || err?.code === 'ABORTED') return 499;
  if (err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT') return 504;
  return 502;
}

export function createGatewayServer({
  configStore,
  rateLimiter,
  logBuffer,
  version = '0.3.0',
  standaloneUi = false,
  managementHandler = null,
  getListenUrl = () => '',
  fetchImpl = globalThis.fetch
} = {}) {
  const server = http.createServer(async (req, res) => {
    const startWall = Date.now();
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      writeJson(res, 400, formatOpenAiError(400, 'Malformed request URL', 'invalid_request'));
      return;
    }

    const pathname = parsedUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // 1. Health endpoint (public, no secrets)
    if (pathname === '/health' && (method === 'GET' || method === 'HEAD')) {
      const cfg = configStore.getConfig();
      const body = {
        ok: true,
        status: 'ready',
        version,
        listenUrl: getListenUrl(),
        apiCount: cfg.apis.length,
        enabledApiCount: cfg.apis.filter((a) => a.enabled).length
      };
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end();
        return;
      }
      writeJson(res, 200, body);
      return;
    }

    // 2. Optional standalone WebUI + management API
    if (standaloneUi) {
      if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
        try {
          const html = await readFile(STANDALONE_HTML_PATH, 'utf8');
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store'
          });
          res.end(html);
        } catch (err) {
          writeJson(res, 500, { ok: false, error: err?.message || 'Failed to load WebUI' });
        }
        return;
      }

      if (pathname.startsWith('/api/easy-proxy/') && managementHandler) {
        const gwToken = configStore.getGateway().gatewayToken;
        const allowed = isLoopbackAddress(req.socket?.remoteAddress) || (gwToken && hasValidGatewayToken(req, gwToken));
        if (!allowed) {
          writeJson(res, 403, { ok: false, error: 'Management API requires loopback access or valid gatewayToken' });
          return;
        }
        await managementHandler(req, res, parsedUrl);
        return;
      }
    }

    // 3. Optional gatewayToken authentication on proxy endpoints
    const cfg = configStore.getConfig();
    if (cfg.gateway.gatewayToken && !hasValidGatewayToken(req, cfg.gateway.gatewayToken)) {
      writeJson(
        res,
        401,
        formatOpenAiError(401, 'Invalid or missing gateway token', 'invalid_api_key', 'authentication_error')
      );
      return;
    }

    // 4. OpenAI-compatible model catalog
    if (pathname === '/v1/models' && method === 'GET') {
      writeJson(res, 200, buildModelsListPayload(cfg));
      return;
    }

    // 5. Resolve target API and upstream URL/body
    let api = null;
    let upstreamPath = '';
    let rawBody = Buffer.alloc(0);
    let modelForLog = '';
    let isGenericProxy = false;

    const proxyMatch = /^\/proxy\/([^/]+)(\/.*)?$/.exec(pathname);
    if (proxyMatch) {
      isGenericProxy = true;
      const targetId = decodeURIComponent(proxyMatch[1]);
      upstreamPath = proxyMatch[2] || '';
      api = cfg.apis.find((a) => a.id === targetId);
      if (!api) {
        writeJson(res, 404, formatOpenAiError(404, `Unknown API "${targetId}"`, 'model_not_found'));
        return;
      }
      if (!api.enabled) {
        writeJson(res, 503, formatOpenAiError(503, `API "${targetId}" is disabled`, 'api_disabled'));
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        try {
          rawBody = await readRequestBody(req);
        } catch (err) {
          writeJson(res, err.status || 400, formatOpenAiError(err.status || 400, err.message, 'invalid_request'));
          return;
        }
        // Rewrite model alias if JSON body on openai/anthropic protocol
        if (rawBody.length > 0 && (api.protocol === 'openai' || api.protocol === 'anthropic')) {
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (ct.includes('application/json')) {
            try {
              const json = JSON.parse(rawBody.toString('utf8'));
              if (json && typeof json === 'object' && !Array.isArray(json)) {
                if (!json.model && api.model) {
                  json.model = api.model;
                  rawBody = Buffer.from(JSON.stringify(json), 'utf8');
                } else if (json.model === api.id && api.model) {
                  json.model = api.model;
                  rawBody = Buffer.from(JSON.stringify(json), 'utf8');
                } else if (typeof json.model === 'string' && json.model.startsWith(`${api.id}/`)) {
                  json.model = json.model.slice(api.id.length + 1);
                  rawBody = Buffer.from(JSON.stringify(json), 'utf8');
                }
                modelForLog = String(json.model || '');
              }
            } catch {
              // Forward raw body unchanged if not valid JSON.
            }
          }
        }
      }
    } else if (MODEL_ROUTE_PATHS.has(pathname) && method === 'POST') {
      upstreamPath = pathname;
      try {
        rawBody = await readRequestBody(req);
      } catch (err) {
        writeJson(res, err.status || 400, formatOpenAiError(err.status || 400, err.message, 'invalid_request'));
        return;
      }
      let json;
      try {
        json = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
      } catch {
        writeJson(res, 400, formatOpenAiError(400, 'Request body must be valid JSON', 'invalid_request'));
        return;
      }
      const targetHeader = typeof req.headers['x-easyproxy-target'] === 'string'
        ? req.headers['x-easyproxy-target'].trim()
        : '';
      const resolved = resolveModelTarget(cfg, targetHeader, json?.model);
      if (resolved?.ambiguous) {
        writeJson(
          res,
          400,
          formatOpenAiError(
            400,
            `Model "${json?.model}" matches multiple APIs (${resolved.matches.join(', ')}); pass "<apiId>/${json?.model}" or X-EasyProxy-Target header`,
            'ambiguous_model'
          )
        );
        return;
      }
      if (!resolved?.api) {
        writeJson(
          res,
          404,
          formatOpenAiError(
            404,
            `No enabled API matches model "${json?.model ?? ''}"${targetHeader ? ` or target "${targetHeader}"` : ''}`,
            'model_not_found'
          )
        );
        return;
      }
      api = resolved.api;
      if (resolved.upstreamModel && json && typeof json === 'object') {
        json.model = resolved.upstreamModel;
        modelForLog = resolved.upstreamModel;
        rawBody = Buffer.from(JSON.stringify(json), 'utf8');
      }
    } else {
      writeJson(res, 404, formatOpenAiError(404, `Route not found: ${method} ${pathname}`, 'not_found'));
      return;
    }

    // 6. Rate-limit acquisition with abort tracking
    const abortController = new AbortController();
    let clientClosed = false;
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        abortController.abort(new Error('Client disconnected'));
      }
    };
    res.on('close', onClientClose);

    let lease = null;
    let status = 0;
    let ok = false;
    let errorMsg = '';
    const requestStart = Date.now();
    let timeoutId = null;

    try {
      rateLimiter.ensureBucket(api);
      lease = await rateLimiter.acquire(api.id, { signal: abortController.signal });

      if (api.requestTimeoutMs > 0) {
        timeoutId = setTimeout(() => {
          const tErr = new Error(`Upstream request timed out after ${api.requestTimeoutMs}ms`);
          tErr.name = 'TimeoutError';
          tErr.code = 'ETIMEDOUT';
          abortController.abort(tErr);
        }, api.requestTimeoutMs);
        if (typeof timeoutId.unref === 'function') timeoutId.unref();
      }

      const upstreamUrl = buildUpstreamUrl(api.baseUrl, upstreamPath, parsedUrl.search);
      const upstreamHeaders = buildUpstreamHeaders(api, req.headers, {
        omitIncomingAuth: true
      });

      const fetchInit = {
        method,
        headers: upstreamHeaders,
        signal: abortController.signal,
        redirect: 'follow'
      };
      if (method !== 'GET' && method !== 'HEAD' && rawBody.length > 0) {
        fetchInit.body = rawBody;
      }

      const upstreamRes = await fetchImpl(upstreamUrl, fetchInit);
      status = upstreamRes.status;
      ok = upstreamRes.ok;

      const outHeaders = {};
      for (const [k, v] of upstreamRes.headers.entries()) {
        if (RESPONSE_DROP_HEADERS.has(k.toLowerCase())) continue;
        outHeaders[k] = v;
      }
      const contentType = String(upstreamRes.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/event-stream')) {
        outHeaders['cache-control'] = 'no-cache, no-transform';
        outHeaders['x-accel-buffering'] = 'no';
      }

      res.writeHead(upstreamRes.status, outHeaders);
      res.flushHeaders?.();

      if (method === 'HEAD' || !upstreamRes.body) {
        res.end();
      } else {
        const reader = upstreamRes.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (clientClosed || res.destroyed) {
              await reader.cancel().catch(() => {});
              break;
            }
            const canContinue = res.write(value);
            if (!canContinue) {
              await once(res, 'drain');
            }
          }
        } finally {
          reader.releaseLock();
        }
        if (!res.writableEnded) res.end();
      }
    } catch (err) {
      const secrets = configStore.getSecrets();
      errorMsg = redactSecrets(err?.message || String(err), secrets);
      status = mapProxyErrorStatus(err);
      ok = false;

      if (!clientClosed && !res.destroyed) {
        if (!res.headersSent) {
          if (err instanceof RateLimitError) {
            const retryAfterSec = Math.max(1, Math.ceil((err.retryAfterMs || 1000) / 1000));
            writeJson(
              res,
              err.status || 429,
              formatOpenAiError(err.status || 429, errorMsg, err.code, 'rate_limit_error'),
              { 'retry-after': String(retryAfterSec) }
            );
          } else {
            writeJson(res, status, formatOpenAiError(status, errorMsg, err?.code || 'proxy_error'));
          }
        } else {
          res.end();
        }
      }
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      res.removeListener('close', onClientClose);
      if (lease) {
        lease.release({ errored: !ok });
      }
      if (logBuffer && api) {
        logBuffer.add({
          apiId: api.id,
          source: 'http-proxy',
          method,
          path: isGenericProxy ? `/proxy/${api.id}${upstreamPath}` : pathname,
          model: modelForLog,
          status,
          waitedMs: lease ? lease.waitedMs : 0,
          durationMs: Date.now() - (lease ? lease.startedAt : requestStart),
          ok,
          error: errorMsg
        });
      }
      // Keep startWall referenced nowhere unused
      void startWall;
    }
  });

  return server;
}

export async function startGatewayServer({
  configStore,
  rateLimiter,
  logBuffer,
  version = '0.3.0',
  standaloneUi = false,
  managementHandler = null,
  host,
  port,
  autoPort
} = {}) {
  const gwCfg = configStore.getGateway();
  const bindHost = host ?? gwCfg.host ?? '127.0.0.1';
  const basePort = Number(port ?? gwCfg.port ?? 18080);
  const allowAutoPort = autoPort !== undefined ? Boolean(autoPort) : Boolean(gwCfg.autoPort);

  let currentListenUrl = '';
  const server = createGatewayServer({
    configStore,
    rateLimiter,
    logBuffer,
    version,
    standaloneUi,
    managementHandler,
    getListenUrl: () => currentListenUrl
  });

  const maxAttempts = allowAutoPort && basePort > 0 ? 10 : 1;
  let boundPort = basePort;
  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const candidatePort = basePort === 0 ? 0 : basePort + offset;
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(candidatePort, bindHost);
      });
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : candidatePort;
      break;
    } catch (err) {
      if (err?.code === 'EADDRINUSE' && offset + 1 < maxAttempts) {
        continue;
      }
      throw err;
    }
  }

  const displayHost = bindHost.includes(':') ? `[${bindHost}]` : bindHost;
  currentListenUrl = `http://${displayHost}:${boundPort}`;

  let closing = null;
  const close = () => {
    if (closing) return closing;
    closing = new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    return closing;
  };

  return {
    server,
    host: bindHost,
    port: boundPort,
    listenUrl: currentListenUrl,
    close
  };
}
