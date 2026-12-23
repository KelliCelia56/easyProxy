import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const API_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const VALID_PROTOCOLS = Object.freeze(['openai', 'anthropic', 'passthrough']);
export const VALID_ON_LIMIT = Object.freeze(['queue', 'reject']);
export const VALID_REASONING_EFFORTS = Object.freeze(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
export const VALID_REASONING_FORMATS = Object.freeze(['auto', 'openai-effort', 'deepseek-thinking', 'anthropic-adaptive']);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export const DEFAULT_GATEWAY = Object.freeze({
  enabled: true,
  host: '127.0.0.1',
  port: 18080,
  autoPort: true,
  gatewayToken: '',
  autoAuthorizeSubagent: true
});

export const DEFAULT_API_ENTRY = Object.freeze({
  id: '',
  name: '',
  enabled: true,
  protocol: 'openai',
  baseUrl: '',
  apiKey: '',
  authHeader: 'auto',
  model: '',
  extraModels: [],
  subagentPresets: [],
  maxConcurrency: 1,
  rpm: 10,
  onLimit: 'queue',
  queueTimeoutMs: 60000,
  maxQueueSize: 50,
  requestTimeoutMs: 300000,
  contextWindow: 128000,
  maxTokens: 8192,
  supportsImages: false,
  reasoningEfforts: [],
  defaultReasoningEffort: '',
  reasoningFormat: 'auto',
  exposeToDsh: true,
  notes: '',
  extraHeaders: {}
});

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  gateway: { ...DEFAULT_GATEWAY },
  apis: []
});

export function resolveConfigPath(explicitPath, env = process.env) {
  if (typeof explicitPath === 'string' && explicitPath.trim()) {
    return expandHome(explicitPath.trim());
  }
  if (typeof env.EASY_PROXY_CONFIG === 'string' && env.EASY_PROXY_CONFIG.trim()) {
    return expandHome(env.EASY_PROXY_CONFIG.trim());
  }
  const dshHome = (typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim())
    ? expandHome(env.DSH_HOME.trim())
    : path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'easy-proxy', 'config.json');
}

function expandHome(input) {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return path.resolve(input);
}

export function maskApiKey(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return '';
  if (secret.length <= 6) return '***';
  const head = secret.length >= 10 ? secret.slice(0, 3) : secret.slice(0, 2);
  const tail = secret.slice(-4);
  return `${head}***${tail}`;
}

export function redactSecrets(input, secrets = []) {
  let text = String(input ?? '');
  const unique = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 4))];
  unique.sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    if (text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  // Also redact common Bearer / sk- patterns conservatively
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  return text;
}

function toInt(value, fallback, { min, max, label }) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
    throw createValidationError(`${label} must be an integer between ${min} and ${max}`);
  }
  return num;
}

function createValidationError(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'INVALID_CONFIG';
  return err;
}

function normalizeUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw createValidationError('baseUrl is required');
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createValidationError(`Invalid baseUrl: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createValidationError('baseUrl must use http:// or https://');
  }
  return trimmed;
}

function normalizeExtraModels(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\r\n,]+/)
      : null;
  if (!items) throw createValidationError('extraModels must be an array of strings or comma-separated string');
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const val = String(item ?? '').trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function normalizeReasoningEfforts(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\r\n,]+/)
      : null;
  if (!items) throw createValidationError('reasoningEfforts must be an array of strings or comma-separated string');
  const selected = new Set();
  for (const item of items) {
    const val = String(item ?? '').trim().toLowerCase();
    if (!val) continue;
    if (!VALID_REASONING_EFFORTS.includes(val)) {
      throw createValidationError(
        `Invalid reasoning effort "${val}". Valid values: ${VALID_REASONING_EFFORTS.join(', ')}`
      );
    }
    selected.add(val);
  }
  return VALID_REASONING_EFFORTS.filter((effort) => selected.has(effort));
}

function normalizeExtraHeaders(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw createValidationError('extraHeaders must be a plain object');
  }
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim();
    if (!key) continue;
    if (!HEADER_NAME_RE.test(key)) {
      throw createValidationError(`Invalid header name: ${key}`);
    }
    const val = String(v ?? '');
    if (/[\r\n]/.test(val)) {
      throw createValidationError(`Header "${key}" contains invalid newline characters`);
    }
    out[key] = val;
  }
  return out;
}

function normalizeAuthHeader(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'auto';
  const trimmed = String(raw).trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'auto' || lower === 'bearer' || lower === 'x-api-key' || lower === 'none') {
    return lower;
  }
  if (!HEADER_NAME_RE.test(trimmed)) {
    throw createValidationError(`Invalid authHeader: ${trimmed}`);
  }
  return trimmed;
}

function normalizeSubagentPresets(input, existing, models) {
  if (input === undefined) {
    return (existing ?? []).filter((entry) => models.has(entry.model)).map((entry) => ({ ...entry }));
  }
  if (!Array.isArray(input)) throw createValidationError('subagentPresets must be an array');
  const seen = new Set();
  return input.map((entry) => {
    const validString = (value) => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(value);
    if (!entry || !validString(entry.model) || !validString(entry.presetId)
        || !models.has(entry.model) || seen.has(entry.model)) {
      throw createValidationError('Invalid or duplicate subagent preset mapping');
    }
    seen.add(entry.model);
    return { model: entry.model, presetId: entry.presetId };
  });
}

export function validateApiEntry(input, existing = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createValidationError('API entry must be a JSON object');
  }

  const rawId = input.id !== undefined ? String(input.id).trim() : (existing?.id ?? '');
  if (!API_ID_RE.test(rawId)) {
    throw createValidationError(
      'id must start with a lowercase letter or digit and contain only [a-z0-9._-] (max 64 chars)'
    );
  }

  const protocol = input.protocol !== undefined
    ? String(input.protocol).trim().toLowerCase()
    : (existing?.protocol ?? 'openai');
  if (!VALID_PROTOCOLS.includes(protocol)) {
    throw createValidationError(`protocol must be one of: ${VALID_PROTOCOLS.join(', ')}`);
  }

  const baseUrl = input.baseUrl !== undefined
    ? normalizeUrl(input.baseUrl)
    : (existing?.baseUrl ? normalizeUrl(existing.baseUrl) : normalizeUrl(''));

  const name = input.name !== undefined
    ? (String(input.name).trim() || rawId)
    : (existing?.name || rawId);

  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true);

  let apiKey;
  if (input.clearApiKey === true) {
    apiKey = '';
  } else if (typeof input.apiKey === 'string' && input.apiKey.length > 0) {
    if (/[\r\n]/.test(input.apiKey)) {
      throw createValidationError('apiKey contains invalid newline characters');
    }
    apiKey = input.apiKey;
  } else {
    apiKey = existing?.apiKey ?? '';
  }

  const authHeader = input.authHeader !== undefined
    ? normalizeAuthHeader(input.authHeader)
    : (existing?.authHeader ?? 'auto');

  const model = input.model !== undefined
    ? String(input.model).trim()
    : (existing?.model ?? '');

  const extraModels = input.extraModels !== undefined
    ? normalizeExtraModels(input.extraModels)
    : (existing?.extraModels ? [...existing.extraModels] : []);
  const subagentPresets = normalizeSubagentPresets(
    input.subagentPresets, existing?.subagentPresets, new Set([model || rawId, ...extraModels])
  );

  const maxConcurrency = toInt(input.maxConcurrency, existing?.maxConcurrency ?? 1, {
    min: 1, max: 1000, label: 'maxConcurrency'
  });
  const rpm = toInt(input.rpm, existing?.rpm ?? 10, {
    min: 0, max: 100000, label: 'rpm'
  });

  const onLimit = input.onLimit !== undefined
    ? String(input.onLimit).trim().toLowerCase()
    : (existing?.onLimit ?? 'queue');
  if (!VALID_ON_LIMIT.includes(onLimit)) {
    throw createValidationError(`onLimit must be one of: ${VALID_ON_LIMIT.join(', ')}`);
  }

  const queueTimeoutMs = toInt(input.queueTimeoutMs, existing?.queueTimeoutMs ?? 60000, {
    min: 1000, max: 3600000, label: 'queueTimeoutMs'
  });
  const maxQueueSize = toInt(input.maxQueueSize, existing?.maxQueueSize ?? 50, {
    min: 1, max: 10000, label: 'maxQueueSize'
  });
  const requestTimeoutMs = toInt(input.requestTimeoutMs, existing?.requestTimeoutMs ?? 300000, {
    min: 1000, max: 3600000, label: 'requestTimeoutMs'
  });
  const contextWindow = toInt(input.contextWindow, existing?.contextWindow ?? 128000, {
    min: 1024, max: 10000000, label: 'contextWindow'
  });
  const maxTokens = toInt(input.maxTokens, existing?.maxTokens ?? 8192, {
    min: 1, max: 1000000, label: 'maxTokens'
  });

  const supportsImages = input.supportsImages !== undefined
    ? Boolean(input.supportsImages)
    : (existing?.supportsImages ?? false);

  let reasoningEfforts = protocol === 'passthrough'
    ? []
    : (input.reasoningEfforts !== undefined
        ? normalizeReasoningEfforts(input.reasoningEfforts)
        : (existing?.reasoningEfforts ? normalizeReasoningEfforts(existing.reasoningEfforts) : []));

  let defaultReasoningEffort = protocol === 'passthrough'
    ? ''
    : (input.defaultReasoningEffort !== undefined
        ? String(input.defaultReasoningEffort ?? '').trim().toLowerCase()
        : (existing?.defaultReasoningEffort ? String(existing.defaultReasoningEffort).trim().toLowerCase() : ''));

  if (defaultReasoningEffort) {
    if (!VALID_REASONING_EFFORTS.includes(defaultReasoningEffort)) {
      throw createValidationError(
        `Invalid defaultReasoningEffort "${defaultReasoningEffort}". Valid values: ${VALID_REASONING_EFFORTS.join(', ')}`
      );
    }
    if (reasoningEfforts.length === 0) {
      defaultReasoningEffort = '';
    } else if (!reasoningEfforts.includes(defaultReasoningEffort)) {
      if (input.defaultReasoningEffort !== undefined) {
        throw createValidationError(
          `defaultReasoningEffort "${defaultReasoningEffort}" must be included in reasoningEfforts (${reasoningEfforts.join(', ')})`
        );
      }
      defaultReasoningEffort = '';
    }
  }

  const reasoningFormat = input.reasoningFormat !== undefined
    ? String(input.reasoningFormat ?? 'auto').trim().toLowerCase()
    : (existing?.reasoningFormat ?? 'auto');
  if (!VALID_REASONING_FORMATS.includes(reasoningFormat)) {
    throw createValidationError(
      `reasoningFormat must be one of: ${VALID_REASONING_FORMATS.join(', ')}`
    );
  }

  const defaultExpose = protocol !== 'passthrough';
  const exposeToDsh = input.exposeToDsh !== undefined
    ? (protocol === 'passthrough' ? false : Boolean(input.exposeToDsh))
    : (protocol === 'passthrough' ? false : (existing?.exposeToDsh ?? defaultExpose));

  const notes = input.notes !== undefined
    ? String(input.notes).trim()
    : (existing?.notes ?? '');

  const extraHeaders = input.extraHeaders !== undefined
    ? normalizeExtraHeaders(input.extraHeaders)
    : (existing?.extraHeaders ? { ...existing.extraHeaders } : {});

  return {
    id: rawId,
    name,
    enabled,
    protocol,
    baseUrl,
    apiKey,
    authHeader,
    model,
    extraModels,
    subagentPresets,
    maxConcurrency,
    rpm,
    onLimit,
    queueTimeoutMs,
    maxQueueSize,
    requestTimeoutMs,
    contextWindow,
    maxTokens,
    supportsImages,
    reasoningEfforts,
    defaultReasoningEffort,
    reasoningFormat,
    exposeToDsh,
    notes,
    extraHeaders
  };
}

export function normalizeGateway(input, existing = DEFAULT_GATEWAY) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createValidationError('gateway config must be a JSON object');
  }
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing.enabled ?? true);
  const host = input.host !== undefined
    ? (String(input.host).trim() || '127.0.0.1')
    : (existing.host || '127.0.0.1');
  const port = toInt(input.port, existing.port ?? 18080, { min: 0, max: 65535, label: 'gateway.port' });
  const autoPort = input.autoPort !== undefined ? Boolean(input.autoPort) : (existing.autoPort ?? true);
  const autoAuthorizeSubagent = input.autoAuthorizeSubagent !== undefined
    ? Boolean(input.autoAuthorizeSubagent)
    : (existing.autoAuthorizeSubagent ?? true);

  let gatewayToken;
  if (input.clearGatewayToken === true) {
    gatewayToken = '';
  } else if (typeof input.gatewayToken === 'string' && input.gatewayToken.length > 0) {
    if (/[\r\n]/.test(input.gatewayToken)) {
      throw createValidationError('gatewayToken contains invalid newline characters');
    }
    gatewayToken = input.gatewayToken;
  } else {
    gatewayToken = existing.gatewayToken ?? '';
  }

  return { enabled, host, port, autoPort, gatewayToken, autoAuthorizeSubagent };
}

export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: 1, gateway: { ...DEFAULT_GATEWAY }, apis: [] };
  }
  const gateway = normalizeGateway(raw.gateway ?? {}, DEFAULT_GATEWAY);
  const apis = [];
  const seen = new Set();
  if (Array.isArray(raw.apis)) {
    for (const item of raw.apis) {
      const normalized = validateApiEntry(item);
      if (seen.has(normalized.id)) {
        throw createValidationError(`Duplicate API id: ${normalized.id}`);
      }
      seen.add(normalized.id);
      apis.push(normalized);
    }
  }
  return { version: 1, gateway, apis };
}

function cloneApi(api) {
  return {
    ...api,
    extraModels: [...api.extraModels],
    subagentPresets: (api.subagentPresets ?? []).map((entry) => ({ ...entry })),
    reasoningEfforts: [...(api.reasoningEfforts ?? [])],
    extraHeaders: { ...api.extraHeaders }
  };
}

function publicApiEntry(api) {
  const { apiKey, ...rest } = cloneApi(api);
  return {
    ...rest,
    hasApiKey: apiKey.length > 0,
    apiKeyPreview: maskApiKey(apiKey)
  };
}

function cloneConfig(config) {
  return {
    version: 1,
    gateway: { ...config.gateway },
    apis: config.apis.map(cloneApi)
  };
}

export class ConfigStore {
  constructor({ configPath, env = process.env, defaults = {} } = {}) {
    this.configPath = resolveConfigPath(configPath, env);
    this.defaults = defaults;
    this.config = {
      version: 1,
      gateway: {
        ...DEFAULT_GATEWAY,
        ...(defaults.gateway ?? {})
      },
      apis: []
    };
    this.listeners = new Set();
    this._writeChain = Promise.resolve();
  }

  async load() {
    try {
      const text = await readFile(this.configPath, 'utf8');
      const parsed = JSON.parse(text);
      this.config = normalizeConfig(parsed);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this.config = normalizeConfig({
          version: 1,
          gateway: { ...DEFAULT_GATEWAY, ...(this.defaults.gateway ?? {}) },
          apis: []
        });
      } else {
        throw err;
      }
    }
    return this.getConfig();
  }

  getConfig() {
    return cloneConfig(this.config);
  }

  getGateway() {
    return { ...this.config.gateway };
  }

  getApi(id) {
    const api = this.config.apis.find((item) => item.id === id);
    if (!api) return undefined;
    return cloneApi(api);
  }

  getSecrets() {
    const secrets = [];
    if (this.config.gateway.gatewayToken) secrets.push(this.config.gateway.gatewayToken);
    for (const api of this.config.apis) {
      if (api.apiKey) secrets.push(api.apiKey);
    }
    return secrets;
  }

  toPublicConfig() {
    const { gatewayToken, ...gwRest } = this.config.gateway;
    return {
      version: 1,
      configPath: this.configPath,
      gateway: {
        ...gwRest,
        hasGatewayToken: gatewayToken.length > 0,
        gatewayTokenPreview: maskApiKey(gatewayToken)
      },
      apis: this.config.apis.map(publicApiEntry)
    };
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  _emit(change) {
    const snapshot = this.getConfig();
    for (const listener of this.listeners) {
      try {
        listener(snapshot, change);
      } catch {
        // Isolate listener failures so config persistence stays consistent.
      }
    }
  }

  async _persist(nextConfig) {
    const dir = path.dirname(this.configPath);
    const tmpPath = path.join(dir, `.config.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const payload = JSON.stringify(nextConfig, null, 2) + '\n';
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, this.configPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  _enqueue(fn) {
    const run = this._writeChain.then(fn, fn);
    this._writeChain = run.catch(() => {});
    return run;
  }

  async updateGateway(input) {
    return this._enqueue(async () => {
      const prevGateway = this.config.gateway;
      const nextGateway = normalizeGateway(input, prevGateway);
      const nextConfig = { ...cloneConfig(this.config), gateway: nextGateway };
      await this._persist(nextConfig);
      this.config = nextConfig;
      this._emit({ type: 'gateway', prevGateway, gateway: { ...nextGateway } });
      return this.toPublicConfig();
    });
  }

  async upsertApi(input, targetId = null) {
    return this._enqueue(async () => {
      const lookupId = targetId ?? (typeof input?.id === 'string' ? input.id.trim() : '');
      const existingIndex = lookupId ? this.config.apis.findIndex((a) => a.id === lookupId) : -1;
      const existing = existingIndex >= 0 ? this.config.apis[existingIndex] : null;
      const normalized = validateApiEntry(
        targetId ? { ...input, id: targetId } : input,
        existing
      );

      const nextApis = this.config.apis.map(cloneApi);

      if (existingIndex >= 0) {
        nextApis[existingIndex] = normalized;
      } else {
        if (nextApis.some((a) => a.id === normalized.id)) {
          throw createValidationError(`API id "${normalized.id}" already exists`);
        }
        nextApis.push(normalized);
      }

      const nextConfig = {
        version: 1,
        gateway: { ...this.config.gateway },
        apis: nextApis
      };
      await this._persist(nextConfig);
      this.config = nextConfig;
      this._emit({
        type: existingIndex >= 0 ? 'api-updated' : 'api-created',
        apiId: normalized.id
      });
      return { api: publicApiEntry(normalized), config: this.toPublicConfig() };
    });
  }

  async toggleApi(id, enabled) {
    return this._enqueue(async () => {
      const index = this.config.apis.findIndex((a) => a.id === id);
      if (index < 0) {
        const err = new Error(`API "${id}" not found`);
        err.status = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const nextApis = this.config.apis.map((api, i) => ({
        ...cloneApi(api),
        enabled: i === index ? (enabled !== undefined ? Boolean(enabled) : !api.enabled) : api.enabled
      }));
      const nextConfig = {
        version: 1,
        gateway: { ...this.config.gateway },
        apis: nextApis
      };
      await this._persist(nextConfig);
      this.config = nextConfig;
      this._emit({ type: 'api-updated', apiId: id });
      return { api: publicApiEntry(nextApis[index]), config: this.toPublicConfig() };
    });
  }

  async deleteApi(id) {
    return this._enqueue(async () => {
      const index = this.config.apis.findIndex((a) => a.id === id);
      if (index < 0) {
        const err = new Error(`API "${id}" not found`);
        err.status = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const nextApis = this.config.apis
        .filter((a) => a.id !== id)
        .map(cloneApi);
      const nextConfig = {
        version: 1,
        gateway: { ...this.config.gateway },
        apis: nextApis
      };
      await this._persist(nextConfig);
      this.config = nextConfig;
      this._emit({ type: 'api-deleted', apiId: id });
      return { deleted: id, config: this.toPublicConfig() };
    });
  }
}
