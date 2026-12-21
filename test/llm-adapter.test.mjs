import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { ConfigStore } from '../src/config-store.mjs';
import { RateLimiter, RequestLogBuffer } from '../src/rate-limiter.mjs';
import {
  EasyProxyLlmAdapter,
  PROVIDER_ID,
  serializeAnthropicRequest,
  serializeOpenAiRequest,
  translateAnthropicSse,
  translateOpenAiJson,
  translateOpenAiSse
} from '../src/llm-adapter.mjs';

function makeSseResponse(events, contentType = 'text/event-stream') {
  const text = events.join('');
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      // Split across odd boundaries to verify multi-chunk UTF-8/SSE assembly
      for (let i = 0; i < text.length; i += 7) {
        controller.enqueue(encoder.encode(text.slice(i, i + 7)));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': contentType }
  });
}

function assertValidChunkSequence(chunks) {
  const open = new Set();
  const closed = new Set();
  let sawFinish = false;
  let usageIndex = -1;
  chunks.forEach((c, i) => {
    assert.equal(sawFinish, false, 'finish must be the last chunk');
    if (c.type === 'block-start') {
      open.add(c.index);
    } else if (c.type === 'block-end') {
      assert.ok(open.has(c.index), `block-end without start at ${c.index}`);
      open.delete(c.index);
      closed.add(c.index);
    } else if (c.type === 'usage') {
      usageIndex = i;
    } else if (c.type === 'finish') {
      sawFinish = true;
      assert.equal(open.size, 0, 'all blocks must close before finish');
      if (usageIndex !== -1) assert.ok(usageIndex < i, 'usage must precede finish');
    }
  });
  assert.equal(sawFinish, true, 'must emit finish');
  assert.ok(closed.size > 0, 'must emit at least one block');
}

test('translateOpenAiSse handles reasoning, text, tool calls, usage, and finish', async () => {
  const resp = makeSseResponse([
    'data: {"choices":[{"delta":{"reasoning_content":"Think..."}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"世界"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc1","function":{"name":"echo","arguments":"{\\"x\\":"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":11,"completion_tokens":7}}\n\n',
    'data: [DONE]\n\n'
  ]);

  const chunks = [];
  for await (const c of translateOpenAiSse(resp.body)) chunks.push(c);
  assertValidChunkSequence(chunks);

  const ends = chunks.filter((c) => c.type === 'block-end').map((c) => c.block);
  assert.deepEqual(ends, [
    { type: 'reasoning', text: 'Think...' },
    { type: 'text', text: '你好世界' },
    { type: 'tool-call', id: 'tc1', name: 'echo', arguments: '{"x":1}' }
  ]);
  assert.deepEqual(chunks.find((c) => c.type === 'usage').usage, { inputTokens: 11, outputTokens: 7 });
  assert.deepEqual(chunks.at(-1).reason, { kind: 'tool-calls' });
});

test('translateAnthropicSse handles thinking, text, tool_use, usage, and finish', async () => {
  const resp = makeSseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"done"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ]);

  const chunks = [];
  for await (const c of translateAnthropicSse(resp.body)) chunks.push(c);
  assertValidChunkSequence(chunks);

  const ends = chunks.filter((c) => c.type === 'block-end').map((c) => c.block);
  assert.deepEqual(ends, [
    { type: 'reasoning', text: 'plan' },
    { type: 'text', text: 'done' }
  ]);
  assert.deepEqual(chunks.find((c) => c.type === 'usage').usage, { inputTokens: 20, outputTokens: 5 });
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' });
});

test('translateOpenAiJson throws EMPTY_RESPONSE on empty content', () => {
  assert.throws(
    () => [...translateOpenAiJson({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] })],
    (err) => err.code === 'EMPTY_RESPONSE'
  );
});

test('serializers preserve system, developer, tool turns cleanly', () => {
  const opts = {
    system: 'BASE_SYSTEM',
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'DEV_RULE' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'f', arguments: '{"a":1}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] }
    ]
  };
  const oa = serializeOpenAiRequest(opts, 'gpt-x');
  assert.equal(oa.messages[0].role, 'system');
  assert.equal(oa.messages[1].role, 'system');
  assert.equal(oa.messages[3].tool_calls[0].id, 'c1');
  assert.equal(oa.messages[4].tool_call_id, 'c1');

  const ant = serializeAnthropicRequest(opts, 'claude-x');
  assert.equal(ant.system, 'BASE_SYSTEM\n\nDEV_RULE');
  assert.equal(ant.messages[1].content[0].type, 'tool_use');
  assert.equal(ant.messages[2].content[0].type, 'tool_result');
});

test('serializers map reasoning efforts across all formats', () => {
  const baseOpts = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };

  // OpenAI auto / openai-effort
  const oaHigh = serializeOpenAiRequest({ ...baseOpts, reasoningEffort: 'high' }, 'gpt-x', { reasoningFormat: 'openai-effort' });
  assert.equal(oaHigh.reasoning_effort, 'high');
  const oaOff = serializeOpenAiRequest({ ...baseOpts, reasoningEffort: 'off' }, 'gpt-x', { reasoningFormat: 'auto' });
  assert.equal(oaOff.reasoning_effort, undefined);

  // OpenAI deepseek-thinking
  const dsOn = serializeOpenAiRequest({ ...baseOpts, reasoningEffort: 'medium' }, 'ds-x', { reasoningFormat: 'deepseek-thinking' });
  assert.deepEqual(dsOn.thinking, { type: 'enabled' });
  const dsOff = serializeOpenAiRequest({ ...baseOpts, reasoningEffort: 'off' }, 'ds-x', { reasoningFormat: 'deepseek-thinking' });
  assert.deepEqual(dsOff.thinking, { type: 'disabled' });

  // OpenAI anthropic-adaptive
  const oaAdapt = serializeOpenAiRequest({ ...baseOpts, reasoningEffort: 'xhigh' }, 'm', { reasoningFormat: 'anthropic-adaptive' });
  assert.deepEqual(oaAdapt.thinking, { type: 'enabled' });
  assert.deepEqual(oaAdapt.output_config, { effort: 'xhigh' });

  // Anthropic auto (budget_tokens) + off + adaptive
  const antAuto = serializeAnthropicRequest({ ...baseOpts, reasoningEffort: 'high' }, 'claude', { defaultMaxTokens: 8192 });
  assert.deepEqual(antAuto.thinking, { type: 'enabled', budget_tokens: 7168 });
  const antLowBudget = serializeAnthropicRequest({ ...baseOpts, reasoningEffort: 'high' }, 'claude', { defaultMaxTokens: 1024 });
  assert.equal(antLowBudget.thinking.budget_tokens, 16384);
  assert.equal(antLowBudget.max_tokens, 16384 + 2048);
  const antOff = serializeAnthropicRequest({ ...baseOpts, reasoningEffort: 'off' }, 'claude');
  assert.deepEqual(antOff.thinking, { type: 'disabled' });
  const antAdapt = serializeAnthropicRequest({ ...baseOpts, reasoningEffort: 'max' }, 'claude', { reasoningFormat: 'anthropic-adaptive' });
  assert.deepEqual(antAdapt.thinking, { type: 'enabled' });
  assert.deepEqual(antAdapt.output_config, { effort: 'max' });
});

test('EasyProxyLlmAdapter exposes reasoning metadata only when configured', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'easyproxy-reason-'));
  const configStore = new ConfigStore({ configPath: path.join(tmpDir, 'config.json') });
  const rateLimiter = new RateLimiter();
  const logBuffer = new RequestLogBuffer();
  await configStore.load();
  await configStore.upsertApi({
    id: 'plain',
    protocol: 'openai',
    baseUrl: 'https://mock.local/v1',
    model: 'm-plain'
  });
  await configStore.upsertApi({
    id: 'think',
    protocol: 'openai',
    baseUrl: 'https://mock.local/v1',
    model: 'm-think',
    reasoningEfforts: ['max', 'off', 'high'],
    defaultReasoningEffort: 'high',
    reasoningFormat: 'openai-effort'
  });
  const adapter = new EasyProxyLlmAdapter({ configStore, rateLimiter, logBuffer });

  try {
    const plainInfo = await adapter.resolveModel(PROVIDER_ID, 'plain');
    assert.equal(plainInfo.reasoning, undefined);

    const thinkInfo = await adapter.resolveModel(PROVIDER_ID, 'think');
    assert.deepEqual(thinkInfo.reasoning, {
      efforts: [
        { id: 'off', name: 'Off' },
        { id: 'high', name: 'High' },
        { id: 'max', name: 'Max' }
      ],
      defaultEffort: 'high'
    });
  } finally {
    rateLimiter.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('EasyProxyLlmAdapter lists models, enforces rate limits, and maps HTTP errors', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'easyproxy-llm-'));
  const configStore = new ConfigStore({ configPath: path.join(tmpDir, 'config.json') });
  const rateLimiter = new RateLimiter();
  const logBuffer = new RequestLogBuffer();
  await configStore.load();
  await configStore.upsertApi({
    id: 'fast',
    name: 'Fast API',
    protocol: 'openai',
    baseUrl: 'https://mock.local/v1',
    apiKey: 'secret-key-xyz',
    model: 'upstream-fast',
    extraModels: ['alt'],
    maxConcurrency: 1,
    rpm: 1,
    onLimit: 'reject',
    contextWindow: 65536,
    maxTokens: 4096
  });
  await configStore.upsertApi({
    id: 'raw',
    name: 'Raw HTTP',
    protocol: 'passthrough',
    baseUrl: 'https://raw.local',
    maxConcurrency: 1,
    rpm: 10
  });
  rateLimiter.syncApis(configStore.getConfig().apis);

  let mode = 'ok';
  const adapter = new EasyProxyLlmAdapter({
    configStore,
    rateLimiter,
    logBuffer,
    fetchImpl: async () => {
      if (mode === '401') return new Response('bad key secret-key-xyz', { status: 401 });
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"one-turn"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    }
  });

  try {
    const models = await adapter.listModels(PROVIDER_ID);
    assert.deepEqual(models.map((m) => m.id), ['fast', 'fast/alt']);

    const resolved = await adapter.resolveModel(PROVIDER_ID, 'fast/alt');
    assert.equal(resolved.context.contextWindow, 65536);
    assert.equal(resolved.defaultMaxTokens, 4096);

    await assert.rejects(() => adapter.resolveModel(PROVIDER_ID, 'raw'), (err) => err.code === 'UNKNOWN_MODEL');

    const call = await adapter.prepareCall(PROVIDER_ID, 'fast');
    const chunks = [];
    for await (const c of call.stream({ provider: PROVIDER_ID, model: 'fast', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
      chunks.push(c);
    }
    assertValidChunkSequence(chunks);

    // 2nd call hits RPM=1 reject limit
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({ provider: PROVIDER_ID, model: 'fast', messages: [] })) { /* noop */ }
      },
      (err) => err.code === 'RATE_LIMIT'
    );

    // Verify 401 maps to AUTH and redacts apiKey
    await configStore.upsertApi({ rpm: 10 }, 'fast');
    rateLimiter.syncApis(configStore.getConfig().apis);
    mode = '401';
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({ provider: PROVIDER_ID, model: 'fast', messages: [] })) { /* noop */ }
      },
      (err) => err.code === 'AUTH' && !err.message.includes('secret-key-xyz')
    );

    const logs = logBuffer.list(10);
    assert.equal(logs[0].source, 'dsh-llm');
    assert.equal(logs[0].ok, false);
    assert.ok(!logs[0].error.includes('secret-key-xyz'));
  } finally {
    rateLimiter.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
