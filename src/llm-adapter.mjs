import { buildUpstreamHeaders, buildUpstreamUrl } from './gateway-server.mjs';
import { redactSecrets } from './config-store.mjs';
import { RateLimitError } from './rate-limiter.mjs';
import { parseSseStream } from './sse-parser.mjs';

export const PROVIDER_ID = 'easy-proxy';

export const EFFORT_LABELS = Object.freeze({
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max'
});

export const ANTHROPIC_THINKING_BUDGETS = Object.freeze({
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768
});

export function buildReasoningMetadata(api) {
  const efforts = Array.isArray(api?.reasoningEfforts) ? api.reasoningEfforts.filter(Boolean) : [];
  if (efforts.length === 0) return undefined;
  const defaultEffort = typeof api?.defaultReasoningEffort === 'string' && efforts.includes(api.defaultReasoningEffort)
    ? api.defaultReasoningEffort
    : undefined;
  return {
    efforts: efforts.map((id) => ({
      id,
      name: EFFORT_LABELS[id] || id
    })),
    ...(defaultEffort ? { defaultEffort } : {})
  };
}

class FallbackLlmError extends Error {
  constructor(message, code = 'UNKNOWN') {
    super(message);
    this.name = 'LlmError';
    this.code = code;
  }
}

let cachedPrimitives = null;

export async function loadDshLlmPrimitives() {
  if (cachedPrimitives) return cachedPrimitives;
  try {
    const mod = await import('@deepseek-ai/dsh-llm');
    cachedPrimitives = {
      LlmError: typeof mod.LlmError === 'function' ? mod.LlmError : FallbackLlmError,
      attributionHeaders: typeof mod.attributionHeaders === 'function' ? mod.attributionHeaders : () => ({})
    };
  } catch {
    cachedPrimitives = {
      LlmError: FallbackLlmError,
      attributionHeaders: () => ({})
    };
  }
  return cachedPrimitives;
}

function makeLlmError(primitives, message, code) {
  const Ctor = primitives?.LlmError ?? FallbackLlmError;
  return new Ctor(message, code);
}

function extractText(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function safeParseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isContextOverflowText(text) {
  return /context[\s_-]*(length|window)[\s_-]*(exceed|overflow|limit)|too\s+(long|large)\s+for.*context/i.test(
    String(text || '')
  );
}

function mapHttpStatusToCode(status, bodyText) {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 429) return 'RATE_LIMIT';
  if (status === 408 || status === 504) return 'TIMEOUT';
  if (status === 400 || status === 422) {
    return isContextOverflowText(bodyText) ? 'CONTEXT_WINDOW_EXCEEDED' : 'INVALID_REQUEST';
  }
  if (status >= 500) return 'SERVER';
  return 'TRANSPORT';
}

function resolveUserContentBlocks(blocks, { supportsImages, resolveAttachmentDataUrl }) {
  if (typeof blocks === 'string') return { text: blocks, hasImage: false, parts: [{ type: 'text', text: blocks }] };
  if (!Array.isArray(blocks)) return { text: '', hasImage: false, parts: [] };
  const parts = [];
  let hasImage = false;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && block.text) {
      parts.push({ type: 'text', text: String(block.text) });
    } else if (block.type === 'image' && supportsImages && typeof resolveAttachmentDataUrl === 'function') {
      const dataUrl = resolveAttachmentDataUrl(block.attachment);
      if (dataUrl) {
        hasImage = true;
        parts.push({ type: 'image', dataUrl });
      }
    }
  }
  const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  return { text, hasImage, parts };
}

export function serializeOpenAiRequest(options, model, {
  supportsImages = false,
  resolveAttachmentDataUrl = null,
  stream = true,
  defaultMaxTokens,
  defaultReasoningEffort = '',
  reasoningFormat = 'auto'
} = {}) {
  const messages = [];
  if (typeof options.system === 'string' && options.system.trim()) {
    messages.push({ role: 'system', content: options.system });
  }

  for (const msg of options.messages ?? []) {
    if (!msg) continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = extractText(msg.content);
      if (text) messages.push({ role: 'system', content: text });
      continue;
    }
    if (msg.role === 'user') {
      const resolved = resolveUserContentBlocks(msg.content, { supportsImages, resolveAttachmentDataUrl });
      if (resolved.hasImage) {
        messages.push({
          role: 'user',
          content: resolved.parts.map((p) =>
            p.type === 'image'
              ? { type: 'image_url', image_url: { url: p.dataUrl } }
              : { type: 'text', text: p.text }
          )
        });
      } else if (resolved.text) {
        messages.push({ role: 'user', content: resolved.text });
      }
      continue;
    }
    if (msg.role === 'assistant') {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const text = extractText(content);
      const toolCalls = content
        .filter((b) => b && b.type === 'tool-call')
        .map((b) => ({
          id: String(b.id),
          type: 'function',
          function: {
            name: String(b.name),
            arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {})
          }
        }));
      if (!text && toolCalls.length === 0) continue;
      const out = { role: 'assistant', content: text || null };
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }
    if (msg.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: String(msg.toolCallId ?? ''),
        content: extractText(msg.content)
      });
    }
  }

  const body = {
    model,
    messages,
    stream
  };
  if (stream) {
    body.stream_options = { include_usage: true };
  }
  const maxTokens = options.maxTokens ?? defaultMaxTokens;
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    body.max_tokens = Math.trunc(maxTokens);
  }
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature;
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) {
    body.stop = options.stop;
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.parameters ?? { type: 'object', properties: {} }
      }
    }));
  }
  const effort = String(options.reasoningEffort || defaultReasoningEffort || '').trim().toLowerCase();
  if (effort) {
    const fmt = String(reasoningFormat || 'auto').toLowerCase();
    if (fmt === 'deepseek-thinking') {
      body.thinking = { type: effort === 'off' ? 'disabled' : 'enabled' };
    } else if (fmt === 'anthropic-adaptive') {
      body.thinking = { type: effort === 'off' ? 'disabled' : 'enabled' };
      if (effort !== 'off') {
        body.output_config = { effort };
      }
    } else if (effort !== 'off') {
      // 'auto' and 'openai-effort': omit reasoning_effort when 'off' (matches DSH pi-ai off: null).
      body.reasoning_effort = effort;
    }
  }
  return body;
}

export function serializeAnthropicRequest(options, model, {
  supportsImages = false,
  resolveAttachmentDataUrl = null,
  stream = true,
  defaultMaxTokens = 8192,
  defaultReasoningEffort = '',
  reasoningFormat = 'auto'
} = {}) {
  const systemParts = [];
  if (typeof options.system === 'string' && options.system.trim()) {
    systemParts.push(options.system);
  }
  const messages = [];

  const pushMessage = (role, contentBlocks) => {
    if (!contentBlocks || contentBlocks.length === 0) return;
    const prev = messages.at(-1);
    if (prev && prev.role === role) {
      prev.content.push(...contentBlocks);
    } else {
      messages.push({ role, content: [...contentBlocks] });
    }
  };

  for (const msg of options.messages ?? []) {
    if (!msg) continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = extractText(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (msg.role === 'user') {
      const resolved = resolveUserContentBlocks(msg.content, { supportsImages, resolveAttachmentDataUrl });
      const blocks = [];
      for (const p of resolved.parts) {
        if (p.type === 'text' && p.text) {
          blocks.push({ type: 'text', text: p.text });
        } else if (p.type === 'image' && p.dataUrl) {
          const match = /^data:([^;]+);base64,(.+)$/.exec(p.dataUrl);
          if (match) {
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: match[1],
                data: match[2]
              }
            });
          }
        }
      }
      pushMessage('user', blocks);
      continue;
    }
    if (msg.role === 'assistant') {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const blocks = [];
      for (const b of content) {
        if (!b) continue;
        if (b.type === 'text' && b.text) {
          blocks.push({ type: 'text', text: b.text });
        } else if (b.type === 'tool-call') {
          blocks.push({
            type: 'tool_use',
            id: String(b.id),
            name: String(b.name),
            input: safeParseJsonObject(b.arguments)
          });
        }
      }
      pushMessage('assistant', blocks);
      continue;
    }
    if (msg.role === 'tool') {
      pushMessage('user', [{
        type: 'tool_result',
        tool_use_id: String(msg.toolCallId ?? ''),
        content: extractText(msg.content),
        ...(msg.isError ? { is_error: true } : {})
      }]);
    }
  }

  const maxTokens = options.maxTokens ?? defaultMaxTokens ?? 8192;
  const body = {
    model,
    max_tokens: Math.max(1, Math.trunc(maxTokens)),
    messages,
    stream
  };
  if (systemParts.length > 0) {
    body.system = systemParts.join('\n\n');
  }
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature;
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) {
    body.stop_sequences = options.stop;
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      input_schema: tool.parameters ?? { type: 'object', properties: {} }
    }));
  }
  const effort = String(options.reasoningEffort || defaultReasoningEffort || '').trim().toLowerCase();
  if (effort) {
    const fmt = String(reasoningFormat || 'auto').toLowerCase();
    if (effort === 'off') {
      body.thinking = { type: 'disabled' };
    } else if (fmt === 'anthropic-adaptive' || fmt === 'deepseek-thinking') {
      body.thinking = { type: 'enabled' };
      body.output_config = { effort };
    } else {
      let budget = ANTHROPIC_THINKING_BUDGETS[effort] ?? 8192;
      if (body.max_tokens > 2048) {
        if (body.max_tokens <= budget + 1024) {
          budget = Math.max(1024, body.max_tokens - 1024);
        }
      } else {
        body.max_tokens = budget + 2048;
      }
      body.thinking = { type: 'enabled', budget_tokens: budget };
    }
  }
  return body;
}

function mapOpenAiFinish(reason, hasToolCalls) {
  if (reason === 'length') return { kind: 'max-tokens' };
  if (reason === 'tool_calls' || reason === 'function_call' || hasToolCalls) return { kind: 'tool-calls' };
  return { kind: 'stop' };
}

function mapAnthropicFinish(reason, hasToolCalls) {
  if (reason === 'max_tokens') return { kind: 'max-tokens' };
  if (reason === 'tool_use' || hasToolCalls) return { kind: 'tool-calls' };
  return { kind: 'stop' };
}

export async function* translateOpenAiSse(body, { primitives } = {}) {
  let nextIndex = 0;
  let reasoningBlock = null;
  let textBlock = null;
  const toolBlocks = new Map(); // wireIndex -> { index, id, name, arguments }
  let finishReason = null;
  let usage = null;
  let closedCount = 0;

  const closeReasoning = function* () {
    if (!reasoningBlock) return;
    yield {
      type: 'block-end',
      index: reasoningBlock.index,
      block: { type: 'reasoning', text: reasoningBlock.text }
    };
    reasoningBlock = null;
    closedCount += 1;
  };

  const closeText = function* () {
    if (!textBlock) return;
    yield {
      type: 'block-end',
      index: textBlock.index,
      block: { type: 'text', text: textBlock.text }
    };
    textBlock = null;
    closedCount += 1;
  };

  for await (const frame of parseSseStream(body)) {
    const raw = frame.data.trim();
    if (!raw || raw === '[DONE]') {
      if (raw === '[DONE]') break;
      continue;
    }
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      continue;
    }
    if (event.error) {
      const msg = event.error?.message || JSON.stringify(event.error);
      throw makeLlmError(primitives, msg, isContextOverflowText(msg) ? 'CONTEXT_WINDOW_EXCEEDED' : 'SERVER');
    }
    if (event.usage && typeof event.usage === 'object') {
      usage = {
        inputTokens: Number(event.usage.prompt_tokens ?? event.usage.input_tokens ?? 0),
        outputTokens: Number(event.usage.completion_tokens ?? event.usage.output_tokens ?? 0)
      };
    }
    const choice = Array.isArray(event.choices) ? event.choices[0] : null;
    if (!choice) continue;

    const delta = choice.delta ?? {};
    const reasoningDelta = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '');

    if (reasoningDelta) {
      yield* closeText();
      if (!reasoningBlock) {
        reasoningBlock = { index: nextIndex++, text: '' };
        yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' };
      }
      reasoningBlock.text += reasoningDelta;
      yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoningDelta };
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      yield* closeReasoning();
      if (!textBlock) {
        textBlock = { index: nextIndex++, text: '' };
        yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
      }
      textBlock.text += delta.content;
      yield { type: 'text-delta', index: textBlock.index, text: delta.content };
    }

    if (Array.isArray(delta.tool_calls)) {
      yield* closeReasoning();
      yield* closeText();
      for (const tc of delta.tool_calls) {
        const wireIdx = Number.isInteger(tc.index) ? tc.index : 0;
        let entry = toolBlocks.get(wireIdx);
        if (!entry) {
          entry = {
            index: nextIndex++,
            id: String(tc.id || `call-${wireIdx}`),
            name: String(tc.function?.name || ''),
            arguments: ''
          };
          toolBlocks.set(wireIdx, entry);
          yield { type: 'block-start', index: entry.index, blockType: 'tool-call' };
        } else {
          if (tc.id) entry.id = String(tc.id);
          if (tc.function?.name) entry.name += String(tc.function.name);
        }
        const argsDelta = typeof tc.function?.arguments === 'string' ? tc.function.arguments : '';
        entry.arguments += argsDelta;
        yield {
          type: 'tool-call-delta',
          index: entry.index,
          id: entry.id,
          ...(tc.function?.name ? { name: entry.name } : {}),
          argumentsDelta: argsDelta
        };
      }
    }

    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
  }

  yield* closeReasoning();
  yield* closeText();
  const hasTools = toolBlocks.size > 0;
  for (const entry of toolBlocks.values()) {
    yield {
      type: 'block-end',
      index: entry.index,
      block: {
        type: 'tool-call',
        id: entry.id,
        name: entry.name,
        arguments: entry.arguments || '{}'
      }
    };
    closedCount += 1;
  }

  if (closedCount === 0) {
    throw makeLlmError(primitives, 'Upstream returned an empty response', 'EMPTY_RESPONSE');
  }

  if (usage) {
    yield { type: 'usage', usage };
  }
  yield { type: 'finish', reason: mapOpenAiFinish(finishReason, hasTools) };
}

export function* translateOpenAiJson(json, { primitives } = {}) {
  const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
  if (!choice) {
    throw makeLlmError(primitives, 'Upstream JSON response contained no choices', 'EMPTY_RESPONSE');
  }
  const msg = choice.message ?? {};
  let index = 0;

  const reasoning = typeof msg.reasoning_content === 'string'
    ? msg.reasoning_content
    : (typeof msg.reasoning === 'string' ? msg.reasoning : '');
  if (reasoning) {
    const idx = index++;
    yield { type: 'block-start', index: idx, blockType: 'reasoning' };
    yield { type: 'reasoning-delta', index: idx, text: reasoning };
    yield { type: 'block-end', index: idx, block: { type: 'reasoning', text: reasoning } };
  }

  if (typeof msg.content === 'string' && msg.content.length > 0) {
    const idx = index++;
    yield { type: 'block-start', index: idx, blockType: 'text' };
    yield { type: 'text-delta', index: idx, text: msg.content };
    yield { type: 'block-end', index: idx, block: { type: 'text', text: msg.content } };
  }

  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const tc of toolCalls) {
    const idx = index++;
    const id = String(tc.id || `call-${idx}`);
    const name = String(tc.function?.name || '');
    const args = typeof tc.function?.arguments === 'string'
      ? tc.function.arguments
      : JSON.stringify(tc.function?.arguments ?? {});
    yield { type: 'block-start', index: idx, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index: idx, id, name, argumentsDelta: args };
    yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, name, arguments: args } };
  }

  if (index === 0) {
    throw makeLlmError(primitives, 'Upstream returned an empty response', 'EMPTY_RESPONSE');
  }

  if (json.usage && typeof json.usage === 'object') {
    yield {
      type: 'usage',
      usage: {
        inputTokens: Number(json.usage.prompt_tokens ?? json.usage.input_tokens ?? 0),
        outputTokens: Number(json.usage.completion_tokens ?? json.usage.output_tokens ?? 0)
      }
    };
  }
  yield { type: 'finish', reason: mapOpenAiFinish(choice.finish_reason, toolCalls.length > 0) };
}

export async function* translateAnthropicSse(body, { primitives } = {}) {
  const blocks = new Map(); // wireIndex -> { index, type, text, id, name, json, closed }
  let nextIndex = 0;
  let usage = { inputTokens: 0, outputTokens: 0 };
  let hasUsage = false;
  let stopReason = null;
  let hasToolCalls = false;
  let emittedBlocks = 0;

  const closeBlock = function* (entry) {
    if (!entry || entry.closed) return;
    entry.closed = true;
    emittedBlocks += 1;
    if (entry.type === 'text') {
      yield { type: 'block-end', index: entry.index, block: { type: 'text', text: entry.text } };
    } else if (entry.type === 'reasoning') {
      yield { type: 'block-end', index: entry.index, block: { type: 'reasoning', text: entry.text } };
    } else if (entry.type === 'tool-call') {
      yield {
        type: 'block-end',
        index: entry.index,
        block: {
          type: 'tool-call',
          id: entry.id,
          name: entry.name,
          arguments: entry.json || '{}'
        }
      };
    }
  };

  for await (const frame of parseSseStream(body)) {
    const raw = frame.data.trim();
    if (!raw || raw === '[DONE]') continue;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      continue;
    }
    const type = event.type || frame.event;
    if (type === 'error') {
      const msg = event.error?.message || JSON.stringify(event.error ?? event);
      throw makeLlmError(primitives, msg, isContextOverflowText(msg) ? 'CONTEXT_WINDOW_EXCEEDED' : 'SERVER');
    }
    if (type === 'message_start') {
      const u = event.message?.usage;
      if (u) {
        hasUsage = true;
        if (typeof u.input_tokens === 'number') usage.inputTokens = u.input_tokens;
        if (typeof u.output_tokens === 'number') usage.outputTokens = u.output_tokens;
      }
      continue;
    }
    if (type === 'content_block_start') {
      const wireIdx = Number.isInteger(event.index) ? event.index : blocks.size;
      const cb = event.content_block ?? {};
      if (cb.type === 'text') {
        const entry = { index: nextIndex++, type: 'text', text: String(cb.text || ''), closed: false };
        blocks.set(wireIdx, entry);
        yield { type: 'block-start', index: entry.index, blockType: 'text' };
        if (entry.text) yield { type: 'text-delta', index: entry.index, text: entry.text };
      } else if (cb.type === 'thinking') {
        const entry = { index: nextIndex++, type: 'reasoning', text: String(cb.thinking || ''), closed: false };
        blocks.set(wireIdx, entry);
        yield { type: 'block-start', index: entry.index, blockType: 'reasoning' };
        if (entry.text) yield { type: 'reasoning-delta', index: entry.index, text: entry.text };
      } else if (cb.type === 'tool_use') {
        hasToolCalls = true;
        const initialInput = cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0
          ? JSON.stringify(cb.input)
          : '';
        const entry = {
          index: nextIndex++,
          type: 'tool-call',
          id: String(cb.id || `call-${wireIdx}`),
          name: String(cb.name || ''),
          json: initialInput,
          closed: false
        };
        blocks.set(wireIdx, entry);
        yield { type: 'block-start', index: entry.index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: entry.index, id: entry.id, name: entry.name, argumentsDelta: initialInput };
      }
      continue;
    }
    if (type === 'content_block_delta') {
      const wireIdx = Number.isInteger(event.index) ? event.index : 0;
      const entry = blocks.get(wireIdx);
      if (!entry || entry.closed) continue;
      const delta = event.delta ?? {};
      if (delta.type === 'text_delta' && entry.type === 'text') {
        const t = String(delta.text || '');
        entry.text += t;
        yield { type: 'text-delta', index: entry.index, text: t };
      } else if (delta.type === 'thinking_delta' && entry.type === 'reasoning') {
        const t = String(delta.thinking || '');
        entry.text += t;
        yield { type: 'reasoning-delta', index: entry.index, text: t };
      } else if (delta.type === 'input_json_delta' && entry.type === 'tool-call') {
        const part = String(delta.partial_json || '');
        entry.json += part;
        yield { type: 'tool-call-delta', index: entry.index, id: entry.id, argumentsDelta: part };
      }
      continue;
    }
    if (type === 'content_block_stop') {
      const wireIdx = Number.isInteger(event.index) ? event.index : 0;
      yield* closeBlock(blocks.get(wireIdx));
      continue;
    }
    if (type === 'message_delta') {
      if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
      if (event.usage) {
        hasUsage = true;
        if (typeof event.usage.input_tokens === 'number') usage.inputTokens = event.usage.input_tokens;
        if (typeof event.usage.output_tokens === 'number') usage.outputTokens = event.usage.output_tokens;
      }
      continue;
    }
    if (type === 'message_stop') {
      break;
    }
  }

  for (const entry of blocks.values()) {
    yield* closeBlock(entry);
  }

  if (stopReason === 'refusal') {
    throw makeLlmError(primitives, 'Upstream refused to answer under content safety review', 'CONTENT_REFUSED');
  }
  if (emittedBlocks === 0) {
    throw makeLlmError(primitives, 'Upstream returned an empty response', 'EMPTY_RESPONSE');
  }
  if (hasUsage) {
    yield { type: 'usage', usage };
  }
  yield { type: 'finish', reason: mapAnthropicFinish(stopReason, hasToolCalls) };
}

export function* translateAnthropicJson(json, { primitives } = {}) {
  const content = Array.isArray(json?.content) ? json.content : [];
  let index = 0;
  let hasToolCalls = false;

  for (const block of content) {
    if (!block) continue;
    if (block.type === 'thinking' && block.thinking) {
      const idx = index++;
      yield { type: 'block-start', index: idx, blockType: 'reasoning' };
      yield { type: 'reasoning-delta', index: idx, text: String(block.thinking) };
      yield { type: 'block-end', index: idx, block: { type: 'reasoning', text: String(block.thinking) } };
    } else if (block.type === 'text' && block.text) {
      const idx = index++;
      yield { type: 'block-start', index: idx, blockType: 'text' };
      yield { type: 'text-delta', index: idx, text: String(block.text) };
      yield { type: 'block-end', index: idx, block: { type: 'text', text: String(block.text) } };
    } else if (block.type === 'tool_use') {
      hasToolCalls = true;
      const idx = index++;
      const id = String(block.id || `call-${idx}`);
      const name = String(block.name || '');
      const args = JSON.stringify(block.input ?? {});
      yield { type: 'block-start', index: idx, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: idx, id, name, argumentsDelta: args };
      yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, name, arguments: args } };
    }
  }

  if (index === 0) {
    throw makeLlmError(primitives, 'Upstream returned an empty response', 'EMPTY_RESPONSE');
  }
  if (json?.usage) {
    yield {
      type: 'usage',
      usage: {
        inputTokens: Number(json.usage.input_tokens ?? 0),
        outputTokens: Number(json.usage.output_tokens ?? 0)
      }
    };
  }
  yield { type: 'finish', reason: mapAnthropicFinish(json?.stop_reason, hasToolCalls) };
}

function buildModelDescription(api) {
  const parts = [];
  if (api.notes) parts.push(api.notes);
  const limitLabel = `${api.maxConcurrency}c/${api.rpm > 0 ? `${api.rpm}rpm` : '∞rpm'}`;
  parts.push(`[${api.protocol} · ${limitLabel} · ${api.onLimit}]`);
  return parts.join(' ');
}

function exposedApis(config) {
  return config.apis.filter(
    (api) => api.enabled && api.exposeToDsh !== false && (api.protocol === 'openai' || api.protocol === 'anthropic')
  );
}

export function resolveExposedRoute(config, modelId) {
  for (const api of exposedApis(config)) {
    const isDefault = api.id === modelId;
    const extra = isDefault ? null : api.extraModels.find((name) => name && `${api.id}/${name}` === modelId);
    if (!isDefault && !extra) continue;
    const upstreamModel = isDefault ? api.model || api.id : extra;
    return {
      api,
      routeId: modelId,
      upstreamModel,
      displayName: isDefault ? api.name || api.id : `${api.name || api.id} · ${extra}`,
      binding: api.subagentPresets?.find((entry) => entry.model === upstreamModel)
    };
  }
  return null;
}

export class EasyProxyLlmAdapter {
  constructor({
    configStore,
    rateLimiter,
    logBuffer,
    fetchImpl = globalThis.fetch,
    resolveAttachmentDataUrl = null,
    primitives = null
  } = {}) {
    this.configStore = configStore;
    this.rateLimiter = rateLimiter;
    this.logBuffer = logBuffer;
    this.fetchImpl = fetchImpl;
    this.resolveAttachmentDataUrl = resolveAttachmentDataUrl;
    this._primitives = primitives;
  }

  async _getPrimitives() {
    if (this._primitives) return this._primitives;
    this._primitives = await loadDshLlmPrimitives();
    return this._primitives;
  }

  providerInfo(provider = PROVIDER_ID) {
    return {
      id: provider,
      name: 'EasyProxy'
    };
  }

  providerRetryPolicy() {
    return undefined;
  }

  imageRequestPricing() {
    return undefined;
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes
    };
  }

  _exposedApis() {
    return exposedApis(this.configStore.getConfig());
  }

  _resolveRoute(modelId) {
    return resolveExposedRoute(this.configStore.getConfig(), modelId);
  }

  async listModels(provider = PROVIDER_ID) {
    const out = [];
    const seen = new Set();
    for (const api of this._exposedApis()) {
      if (!seen.has(api.id)) {
        seen.add(api.id);
        out.push({
          provider,
          id: api.id,
          name: api.name || api.id,
          description: buildModelDescription(api),
          inputModalities: api.supportsImages ? ['text', 'image'] : ['text']
        });
      }
      for (const extra of api.extraModels) {
        const comboId = `${api.id}/${extra}`;
        if (!extra || seen.has(comboId)) continue;
        seen.add(comboId);
        out.push({
          provider,
          id: comboId,
          name: `${api.name || api.id} · ${extra}`,
          description: buildModelDescription(api),
          inputModalities: api.supportsImages ? ['text', 'image'] : ['text']
        });
      }
    }
    return out;
  }

  async resolveModel(provider, model) {
    const primitives = await this._getPrimitives();
    const route = this._resolveRoute(model);
    if (!route) {
      throw makeLlmError(primitives, `Unknown EasyProxy model "${model}"`, 'UNKNOWN_MODEL');
    }
    const { api, displayName } = route;
    const contextWindow = Math.max(1024, Math.trunc(Number(api.contextWindow || 128000)));
    const defaultMaxTokens = Math.max(1, Math.trunc(Number(api.maxTokens || 8192)));
    const reasoning = buildReasoningMetadata(api);
    return {
      provider,
      id: model,
      name: displayName,
      description: buildModelDescription(api),
      inputModalities: api.supportsImages ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      defaultMaxTokens,
      ...(reasoning ? { reasoning } : {})
    };
  }

  async prepareCall(provider, model, signal) {
    signal?.throwIfAborted?.();
    const primitives = await this._getPrimitives();
    const route = this._resolveRoute(model);
    if (!route) {
      throw makeLlmError(primitives, `Unknown EasyProxy model "${model}"`, 'UNKNOWN_MODEL');
    }
    const apiSnapshot = {
      ...route.api,
      extraModels: [...route.api.extraModels],
      reasoningEfforts: [...(route.api.reasoningEfforts ?? [])],
      extraHeaders: { ...route.api.extraHeaders }
    };
    const reasoning = buildReasoningMetadata(apiSnapshot);
    const modelInfo = {
      provider,
      id: model,
      name: route.displayName,
      description: buildModelDescription(apiSnapshot),
      inputModalities: apiSnapshot.supportsImages ? ['text', 'image'] : ['text'],
      context: { contextWindow: Math.max(1024, Math.trunc(Number(apiSnapshot.contextWindow || 128000))) },
      defaultMaxTokens: Math.max(1, Math.trunc(Number(apiSnapshot.maxTokens || 8192))),
      ...(reasoning ? { reasoning } : {})
    };
    return {
      model: modelInfo,
      stream: (options) => this.streamSnapshot(options, { api: apiSnapshot, upstreamModel: route.upstreamModel })
    };
  }

  async *stream(options) {
    const primitives = await this._getPrimitives();
    const route = this._resolveRoute(options.model);
    if (!route) {
      throw makeLlmError(primitives, `Unknown EasyProxy model "${options.model}"`, 'UNKNOWN_MODEL');
    }
    yield* this.streamSnapshot(options, { api: route.api, upstreamModel: route.upstreamModel });
  }

  async *streamSnapshot(options, { api, upstreamModel }) {
    const primitives = await this._getPrimitives();
    const secrets = [api.apiKey, ...this.configStore.getSecrets()];
    const abortController = new AbortController();
    const onExternalAbort = () => {
      abortController.abort(options.signal?.reason ?? new Error('Request aborted'));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        throw makeLlmError(primitives, 'Request aborted', 'ABORTED');
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let lease = null;
    let timeoutId = null;
    let timedOut = false;
    let status = 0;
    let ok = false;
    let errorMsg = '';
    const startMs = Date.now();
    const subPath = api.protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';

    try {
      this.rateLimiter.ensureBucket(api);
      try {
        lease = await this.rateLimiter.acquire(api.id, { signal: abortController.signal });
      } catch (err) {
        if (err instanceof RateLimitError) {
          throw makeLlmError(primitives, err.message, 'RATE_LIMIT');
        }
        if (options.signal?.aborted || err?.code === 'ABORTED' || err?.name === 'AbortError') {
          throw makeLlmError(primitives, err?.message || 'Request aborted', 'ABORTED');
        }
        throw makeLlmError(primitives, redactSecrets(err?.message || String(err), secrets), 'TRANSPORT');
      }

      if (api.requestTimeoutMs > 0) {
        timeoutId = setTimeout(() => {
          timedOut = true;
          abortController.abort(new Error(`Upstream timed out after ${api.requestTimeoutMs}ms`));
        }, api.requestTimeoutMs);
        if (typeof timeoutId.unref === 'function') timeoutId.unref();
      }

      const url = buildUpstreamUrl(api.baseUrl, subPath);
      const headers = {
        ...buildUpstreamHeaders(api, {}, { omitIncomingAuth: true }),
        ...primitives.attributionHeaders(),
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json'
      };

      const payload = api.protocol === 'anthropic'
        ? serializeAnthropicRequest(options, upstreamModel, {
            supportsImages: api.supportsImages,
            resolveAttachmentDataUrl: this.resolveAttachmentDataUrl,
            stream: true,
            defaultMaxTokens: api.maxTokens,
            defaultReasoningEffort: api.defaultReasoningEffort,
            reasoningFormat: api.reasoningFormat
          })
        : serializeOpenAiRequest(options, upstreamModel, {
            supportsImages: api.supportsImages,
            resolveAttachmentDataUrl: this.resolveAttachmentDataUrl,
            stream: true,
            defaultMaxTokens: api.maxTokens,
            defaultReasoningEffort: api.defaultReasoningEffort,
            reasoningFormat: api.reasoningFormat
          });

      let response;
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: abortController.signal
        });
      } catch (err) {
        if (options.signal?.aborted) {
          throw makeLlmError(primitives, 'Request aborted', 'ABORTED');
        }
        if (timedOut) {
          throw makeLlmError(primitives, `Upstream timed out after ${api.requestTimeoutMs}ms`, 'TIMEOUT');
        }
        throw makeLlmError(primitives, redactSecrets(err?.message || String(err), secrets), 'TRANSPORT');
      }

      status = response.status;
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const clean = redactSecrets(text.slice(0, 600), secrets);
        const code = mapHttpStatusToCode(status, clean);
        throw makeLlmError(primitives, `Upstream HTTP ${status}${clean ? `: ${clean}` : ''}`, code);
      }

      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('application/json')) {
        const json = await response.json();
        const gen = api.protocol === 'anthropic'
          ? translateAnthropicJson(json, { primitives })
          : translateOpenAiJson(json, { primitives });
        for await (const chunk of gen) {
          yield chunk;
        }
      } else {
        const gen = api.protocol === 'anthropic'
          ? translateAnthropicSse(response.body, { primitives })
          : translateOpenAiSse(response.body, { primitives });
        for await (const chunk of gen) {
          yield chunk;
        }
      }
      ok = true;
    } catch (err) {
      errorMsg = redactSecrets(err?.message || String(err), secrets);
      if (err && typeof err === 'object' && typeof err.code === 'string' && err.name === 'LlmError') {
        throw err;
      }
      if (options.signal?.aborted) {
        throw makeLlmError(primitives, 'Request aborted', 'ABORTED');
      }
      if (timedOut) {
        throw makeLlmError(primitives, errorMsg, 'TIMEOUT');
      }
      throw makeLlmError(primitives, errorMsg, err?.code || 'TRANSPORT');
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (options.signal) options.signal.removeEventListener('abort', onExternalAbort);
      if (lease) {
        lease.release({ errored: !ok });
      }
      if (this.logBuffer) {
        this.logBuffer.add({
          apiId: api.id,
          source: 'dsh-llm',
          method: 'POST',
          path: subPath,
          model: upstreamModel,
          status: ok ? (status || 200) : status,
          waitedMs: lease ? lease.waitedMs : 0,
          durationMs: Date.now() - (lease ? lease.startedAt : startMs),
          ok,
          error: errorMsg
        });
      }
    }
  }
}
