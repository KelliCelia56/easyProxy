import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { ConfigStore } from '../src/config-store.mjs';
import { RateLimiter, RequestLogBuffer } from '../src/rate-limiter.mjs';
import { buildUpstreamHeaders, buildUpstreamUrl, startGatewayServer } from '../src/gateway-server.mjs';

test('buildUpstreamUrl deduplicates overlapping /v1 prefix and preserves query', () => {
  assert.equal(
    buildUpstreamUrl('https://api.example.com/v1/', '/v1/chat/completions', '?foo=1'),
    'https://api.example.com/v1/chat/completions?foo=1'
  );
  assert.equal(
    buildUpstreamUrl('https://api.example.com', '/v1/messages'),
    'https://api.example.com/v1/messages'
  );
  assert.equal(
    buildUpstreamUrl('http://127.0.0.1:9000/custom', '/items', 'limit=5'),
    'http://127.0.0.1:9000/custom/items?limit=5'
  );
});

test('buildUpstreamHeaders injects auth per protocol and strips client auth/hop headers', () => {
  const anthropic = buildUpstreamHeaders(
    { protocol: 'anthropic', apiKey: 'sk-ant-123', authHeader: 'auto', extraHeaders: { 'X-Test': 'yes' } },
    { authorization: 'Bearer client-leak', 'x-easyproxy-target': 'foo', connection: 'keep-alive', host: 'localhost' }
  );
  assert.equal(anthropic['x-api-key'], 'sk-ant-123');
  assert.equal(anthropic['anthropic-version'], '2023-06-01');
  assert.equal(anthropic['x-test'], 'yes');
  assert.equal(anthropic.authorization, undefined);
  assert.equal(anthropic['x-easyproxy-target'], undefined);
  assert.equal(anthropic.connection, undefined);
  assert.equal(anthropic.host, undefined);

  const openai = buildUpstreamHeaders(
    { protocol: 'openai', apiKey: 'sk-oa-456', authHeader: 'auto', extraHeaders: {} },
    { 'x-api-key': 'old' }
  );
  assert.equal(openai.authorization, 'Bearer sk-oa-456');
  assert.equal(openai['x-api-key'], undefined);
});

async function startMockUpstream() {
  const requests = [];
  let sseGateResolve = null;
  let activeSse = 0;
  let peakSse = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: bodyText
    });

    if (req.url === '/v1/chat/completions' && bodyText.includes('"stream":true')) {
      activeSse += 1;
      peakSse = Math.max(peakSse, activeSse);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"part1"}}]}\n\n');
      await new Promise((r) => {
        const timer = setTimeout(r, 40);
        sseGateResolve = () => { clearTimeout(timer); r(); };
      });
      res.write('data: {"id":"1","choices":[{"delta":{"content":"part2"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      activeSse -= 1;
      res.end();
      return;
    }

    if (req.url === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', headersSeen: {
        hasApiKey: Boolean(req.headers['x-api-key']),
        version: req.headers['anthropic-version']
      }, parsed: JSON.parse(bodyText || '{}') }));
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      method: req.method,
      url: req.url,
      auth: req.headers.authorization || '',
      body: bodyText
    }));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    getPeakSse: () => peakSse,
    releaseSse: () => sseGateResolve?.(),
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); })
  };
}

test('Gateway proxies OpenAI, Anthropic, passthrough, holds SSE lease, and enforces token/429', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'easyproxy-gw-'));
  const upstream = await startMockUpstream();
  const configStore = new ConfigStore({ configPath: path.join(tmpDir, 'config.json') });
  const rateLimiter = new RateLimiter();
  const logBuffer = new RequestLogBuffer();
  await configStore.load();

  await configStore.upsertApi({
    id: 'oa',
    name: 'OA',
    protocol: 'openai',
    baseUrl: `${upstream.url}/v1`,
    apiKey: 'sk-test-oa',
    model: 'gpt-real',
    extraModels: ['gpt-mini'],
    maxConcurrency: 1,
    rpm: 20,
    onLimit: 'queue'
  });
  await configStore.upsertApi({
    id: 'ant',
    name: 'Ant',
    protocol: 'anthropic',
    baseUrl: upstream.url,
    apiKey: 'sk-ant-test',
    model: 'claude-real',
    maxConcurrency: 1,
    rpm: 1,
    onLimit: 'reject'
  });
  await configStore.upsertApi({
    id: 'pass',
    name: 'Pass',
    protocol: 'passthrough',
    baseUrl: `${upstream.url}/custom`,
    apiKey: 'tok-pass',
    authHeader: 'bearer',
    maxConcurrency: 2,
    rpm: 0
  });
  rateLimiter.syncApis(configStore.getConfig().apis);

  const gw = await startGatewayServer({
    configStore,
    rateLimiter,
    logBuffer,
    host: '127.0.0.1',
    port: 0,
    autoPort: false
  });

  try {
    // 1. Health & /v1/models
    const health = await (await fetch(`${gw.listenUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.apiCount, 3);

    const models = await (await fetch(`${gw.listenUrl}/v1/models`)).json();
    assert.deepEqual(models.data.map((m) => m.id), ['oa', 'oa/gpt-mini', 'ant']);

    // 2. SSE streaming holds concurrency slot until stream finishes
    const [r1, r2] = await Promise.all([
      fetch(`${gw.listenUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'oa', stream: true, messages: [{ role: 'user', content: 'hi' }] })
      }).then((r) => r.text()),
      fetch(`${gw.listenUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'oa/gpt-mini', stream: true, messages: [{ role: 'user', content: 'hi2' }] })
      }).then((r) => r.text())
    ]);
    assert.ok(r1.includes('part1') && r1.includes('part2'));
    assert.ok(r2.includes('part2'));
    assert.equal(upstream.getPeakSse(), 1);
    assert.equal(JSON.parse(upstream.requests[0].body).model, 'gpt-real');
    assert.equal(JSON.parse(upstream.requests[1].body).model, 'gpt-mini');

    // 3. Anthropic route injects x-api-key + anthropic-version & second hits 429 reject
    const ant1 = await fetch(`${gw.listenUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'ant', messages: [] })
    });
    assert.equal(ant1.status, 200);
    const antJson = await ant1.json();
    assert.equal(antJson.headersSeen.hasApiKey, true);
    assert.equal(antJson.headersSeen.version, '2023-06-01');
    assert.equal(antJson.parsed.model, 'claude-real');

    const ant2 = await fetch(`${gw.listenUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'ant', messages: [] })
    });
    assert.equal(ant2.status, 429);
    assert.ok(Number(ant2.headers.get('retry-after')) >= 1);

    // 4. Generic passthrough preserves method, subpath, and query
    const pRes = await (await fetch(`${gw.listenUrl}/proxy/pass/items/42?a=1&b=2`, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: 'hello'
    })).json();
    assert.equal(pRes.method, 'PUT');
    assert.equal(pRes.url, '/custom/items/42?a=1&b=2');
    assert.equal(pRes.auth, 'Bearer tok-pass');
    assert.equal(pRes.body, 'hello');

    // 5. Gateway token enforcement
    await configStore.updateGateway({ gatewayToken: 'gw-secret-999' });
    const unauth = await fetch(`${gw.listenUrl}/v1/models`);
    assert.equal(unauth.status, 401);
    const authed = await fetch(`${gw.listenUrl}/v1/models`, {
      headers: { authorization: 'Bearer gw-secret-999' }
    });
    assert.equal(authed.status, 200);
  } finally {
    upstream.releaseSse();
    await gw.close();
    rateLimiter.dispose();
    await upstream.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
