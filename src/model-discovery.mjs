import { redactSecrets } from './config-store.mjs';
import { buildUpstreamHeaders, buildUpstreamUrl } from './gateway-server.mjs';

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function firstPositiveInt(...values) {
  for (const v of values) {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

function detectSupportsImages(entry) {
  const modalities = entry?.inputModalities ?? entry?.input_modalities ?? entry?.input ?? entry?.modalities?.input;
  if (Array.isArray(modalities)) {
    return modalities.some((m) => String(m).toLowerCase() === 'image');
  }
  if (entry?.supportsImages === true || entry?.supports_images === true || entry?.vision === true) {
    return true;
  }
  return undefined;
}

function detectSupportsReasoning(entry) {
  if (entry?.reasoning === true || entry?.supportsReasoning === true || entry?.supports_reasoning === true) {
    return true;
  }
  if (entry?.reasoning && typeof entry.reasoning === 'object') return true;
  if (entry?.reasoningEfforts && typeof entry.reasoningEfforts === 'object') return true;
  return undefined;
}

function createDiscoveryError(message, status = 502) {
  const err = new Error(message);
  err.code = 'DISCOVERY_FAILED';
  err.status = status;
  return err;
}

export function parseModelListing(body) {
  if (!body || typeof body !== 'object') {
    throw createDiscoveryError('Model listing response must be a JSON object');
  }

  const out = [];
  const seen = new Set();
  const push = (item) => {
    if (!item?.id || seen.has(item.id)) return;
    seen.add(item.id);
    out.push(item);
  };

  if (Array.isArray(body.data)) {
    for (const raw of body.data) {
      if (!raw || typeof raw !== 'object') continue;
      const id = firstString(raw.id, raw.name);
      if (!id) continue;
      const name = firstString(raw.display_name, raw.displayName, raw.name) ?? id;
      const contextWindow = firstPositiveInt(
        raw.contextWindow,
        raw.context_window,
        raw.context_length,
        raw.max_input_tokens,
        raw.limit?.context
      );
      const maxTokens = firstPositiveInt(
        raw.maxOutputTokens,
        raw.max_output_tokens,
        raw.maxTokens,
        raw.max_tokens,
        raw.limit?.output,
        raw.top_provider?.max_completion_tokens
      );
      const supportsImages = detectSupportsImages(raw);
      const supportsReasoning = detectSupportsReasoning(raw);
      push({
        id,
        name,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(supportsImages !== undefined ? { supportsImages } : {}),
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
      });
    }
    return out;
  }

  if (Array.isArray(body.models)) {
    for (const raw of body.models) {
      if (!raw || typeof raw !== 'object') continue;
      // Gemini-style entries carry supportedGenerationMethods; skip non-chat models.
      if (Array.isArray(raw.supportedGenerationMethods) && !raw.supportedGenerationMethods.includes('generateContent')) {
        continue;
      }
      const rawId = firstString(raw.id, raw.name);
      if (!rawId) continue;
      const id = rawId.replace(/^models\//, '');
      if (!id) continue;
      const name = firstString(raw.displayName, raw.display_name, raw.name) ?? id;
      const contextWindow = firstPositiveInt(
        raw.inputTokenLimit,
        raw.contextWindow,
        raw.context_window,
        raw.context_length
      );
      const maxTokens = firstPositiveInt(
        raw.outputTokenLimit,
        raw.maxOutputTokens,
        raw.max_output_tokens,
        raw.maxTokens,
        raw.max_tokens
      );
      const supportsImages = detectSupportsImages(raw);
      const supportsReasoning = detectSupportsReasoning(raw);
      push({
        id,
        name,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(supportsImages !== undefined ? { supportsImages } : {}),
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
      });
    }
    return out;
  }

  if (body.models && typeof body.models === 'object') {
    for (const [key, raw] of Object.entries(body.models)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const id = firstString(key, raw.id);
      if (!id) continue;
      const name = firstString(raw.name, raw.display_name, raw.displayName) ?? id;
      const contextWindow = firstPositiveInt(
        raw.contextWindow,
        raw.context_window,
        raw.context_length,
        raw.max_input_tokens,
        raw.limit?.context
      );
      const maxTokens = firstPositiveInt(
        raw.maxOutputTokens,
        raw.max_output_tokens,
        raw.maxTokens,
        raw.max_tokens,
        raw.limit?.output,
        raw.top_provider?.max_completion_tokens
      );
      const supportsImages = detectSupportsImages(raw);
      const supportsReasoning = detectSupportsReasoning(raw);
      push({
        id,
        name,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(supportsImages !== undefined ? { supportsImages } : {}),
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
      });
    }
    return out;
  }

  throw createDiscoveryError('Model listing JSON has neither a "data" array nor a "models" object/array');
}

export async function discoverUpstreamModels({
  baseUrl,
  apiKey = '',
  protocol = 'openai',
  authHeader = 'auto',
  extraHeaders = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  secrets = []
} = {}) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase) {
    throw createDiscoveryError('baseUrl is required to fetch models', 400);
  }
  try {
    const parsed = new URL(cleanBase);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('bad protocol');
    }
  } catch {
    throw createDiscoveryError(`Invalid baseUrl: ${cleanBase}`, 400);
  }

  const allSecrets = [apiKey, ...secrets].filter(Boolean);
  const url = buildUpstreamUrl(cleanBase, '/v1/models');
  const headers = {
    ...buildUpstreamHeaders({ protocol, apiKey, authHeader, extraHeaders }, {}, { omitIncomingAuth: true }),
    accept: 'application/json'
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Model discovery timed out after ${timeoutMs}ms`)), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'follow'
      });
    } catch (err) {
      throw createDiscoveryError(
        `Could not reach ${redactSecrets(url, allSecrets)}: ${redactSecrets(err?.message || String(err), allSecrets)}`,
        502
      );
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const snippet = redactSecrets(text.slice(0, 200), allSecrets);
      const hint = (response.status === 401 || response.status === 403) ? ' (check API Key)' : '';
      throw createDiscoveryError(
        `HTTP ${response.status}${hint}${snippet ? `: ${snippet}` : ''}`,
        response.status === 401 || response.status === 403 ? 401 : 502
      );
    }

    let body;
    try {
      body = await response.json();
    } catch {
      throw createDiscoveryError(`${redactSecrets(url, allSecrets)} did not return valid JSON`, 502);
    }

    const models = parseModelListing(body);
    return {
      url: redactSecrets(url, allSecrets),
      count: models.length,
      models
    };
  } finally {
    clearTimeout(timer);
  }
}
