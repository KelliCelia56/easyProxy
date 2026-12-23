window.__ModuleLoader__.load({
  id: 'dsh-easy-proxy',
  factory(require) {
    const React = require('react');
    const { createElement: h, useCallback, useEffect, useRef, useState } = React;

    // Document-relative API paths (NO leading slash) so subpath proxies (/dsh/dsh/, DSH-Go, DSH-Mobile) work.
    const API = {
      status: 'api/easy-proxy/status',
      config: 'api/easy-proxy/config',
      gateway: 'api/easy-proxy/gateway',
      saveApi: 'api/easy-proxy/apis/save',
      toggleApi: 'api/easy-proxy/apis/toggle',
      deleteApi: 'api/easy-proxy/apis/delete',
      testApi: 'api/easy-proxy/apis/test',
      discover: 'api/easy-proxy/apis/discover',
      subagentAuth: 'api/easy-proxy/subagent-auth',
      logs: 'api/easy-proxy/logs',
      resetStats: 'api/easy-proxy/stats/reset',
      presetNext: 'api/easy-proxy/preset-jobs/next',
      presetFinish: 'api/easy-proxy/preset-jobs/finish'
    };

    const EFFORT_OPTIONS = [
      { id: 'off', zh: 'off 关闭', en: 'off' },
      { id: 'low', zh: 'low 低', en: 'low' },
      { id: 'medium', zh: 'medium 中', en: 'medium' },
      { id: 'high', zh: 'high 高', en: 'high' },
      { id: 'xhigh', zh: 'xhigh 超高', en: 'xhigh' },
      { id: 'max', zh: 'max 最大', en: 'max' }
    ];

    const COMMON_5_EFFORTS = ['off', 'medium', 'high', 'xhigh', 'max'];
    const ALL_6_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];

    function isZh(ctx) {
      let lang = '';
      try {
        const locale = typeof ctx?.get === 'function' ? ctx.get('locale') : ctx?.locale;
        if (typeof locale?.language === 'string') lang = locale.language;
        else if (typeof locale?.current?.getSnapshot === 'function') {
          lang = String(locale.current.getSnapshot() || '');
        }
      } catch {}
      if (!lang && typeof globalThis.navigator?.language === 'string') {
        lang = globalThis.navigator.language;
      }
      return lang.toLowerCase().startsWith('zh');
    }

    async function copyText(text) {
      if (typeof text !== 'string' || !text.length) return false;
      try {
        if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
          await globalThis.navigator.clipboard.writeText(text);
          return true;
        }
      } catch {}
      const doc = globalThis.document;
      if (!doc?.createElement || !doc?.body || typeof doc.execCommand !== 'function') return false;
      const active = doc.activeElement;
      const area = doc.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      area.style.opacity = '0';
      doc.body.appendChild(area);
      try {
        area.select();
        area.setSelectionRange?.(0, text.length);
        return Boolean(doc.execCommand('copy'));
      } catch {
        return false;
      } finally {
        area.remove();
        if (active && typeof active.focus === 'function') {
          try { active.focus({ preventScroll: true }); } catch {}
        }
      }
    }

    async function requestJson(url, options = {}) {
      const res = await fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...options,
        headers: {
          ...(options.body ? { 'content-type': 'application/json' } : {}),
          ...(options.headers || {})
        }
      });
      const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || json.ok === false) {
        const err = new Error(json?.error || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return json;
    }

    // Keep the installed preset-enhance workbench protocol in one place.
    const PE_API = 'preset-enhance/api';
    const REVISION_CONFLICT = '预设已被其他窗口更新，请重新加载后再保存';
    const bindingError = (code, definitive = false) => Object.assign(new Error(code), { code, definitive });
    function validId(id) {
      return typeof id === 'string' && id.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f]/.test(id);
    }

    async function bridgeJson(path, signal, body) {
      let response;
      try {
        response = await fetch(path, {
          mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
          ...(body === undefined ? {} : {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
          })
        });
      } catch {
        if (signal.aborted) throw bindingError('LINK_TIMEOUT');
        throw bindingError('PAGE_UNAVAILABLE');
      }
      if (response.status === 401 || response.status === 403) throw bindingError('LOGIN_REQUIRED', true);
      if (response.status === 404) throw bindingError('PRESET_UNAVAILABLE', true);
      if (response.redirected || !response.headers.get('content-type')?.includes('application/json')) {
        throw bindingError('PRESET_UNAVAILABLE', response.status === 400);
      }
      const value = await response.json().catch(() => null);
      if (response.status === 400 && value?.error === REVISION_CONFLICT) throw bindingError('BINDING_CONFLICT');
      if (!response.ok) throw bindingError(response.status === 400 ? 'PRESET_UNAVAILABLE' : 'PAGE_UNAVAILABLE', response.status === 400);
      if (!value || typeof value !== 'object' || Array.isArray(value) || value.startupError || value.ok === false) {
        throw bindingError('PRESET_UNAVAILABLE');
      }
      return value;
    }

    async function readPresetPicker(signal, sessionId) {
      const query = new URLSearchParams({ picker: '1', presetId: '' });
      if (sessionId !== undefined) query.set('sessionId', sessionId);
      const data = await bridgeJson(`${PE_API}?${query}`, signal);
      if (!Number.isSafeInteger(data.revision) || data.revision < 0 || !Array.isArray(data.presets)
          || !data.presets.every((preset) => validId(preset?.id) && typeof preset.name === 'string')
          || new Set(data.presets.map((preset) => preset.id)).size !== data.presets.length) {
        throw bindingError('PRESET_UNAVAILABLE');
      }
      const presets = data.presets.map(({ id, name }) => ({ id, name }));
      if (sessionId === undefined) return { revision: data.revision, presets };
      if (data.sessionReady !== true || typeof data.explicit !== 'boolean' || typeof data.enabled !== 'boolean'
          || (data.presetId !== null && !validId(data.presetId))) throw bindingError('SESSION_UNVERIFIED');
      return { revision: data.revision, presets, explicit: data.explicit, enabled: data.enabled, presetId: data.presetId };
    }

    function checkPicker(data, presetId) {
      if (!data.presets.some((preset) => preset.id === presetId)) throw bindingError('PRESET_MISSING');
      if (!data.explicit) return false;
      if (!data.enabled || data.presetId !== presetId) throw bindingError('BINDING_CONFLICT');
      return true;
    }

    async function bindPresetJob(job, signal) {
      const read = () => readPresetPicker(signal, job.sessionId);
      let picker = await read();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (checkPicker(picker, job.presetId)) return;
        if (signal.aborted) throw bindingError('LINK_TIMEOUT');
        try {
          const written = await bridgeJson(PE_API, signal, {
            action: 'select-session-preset', sessionId: job.sessionId, presetId: job.presetId, revision: picker.revision
          });
          if (!Number.isSafeInteger(written.revision) || written.revision < 0) throw bindingError('VERIFY_FAILED');
        } catch (error) {
          if (error.code === 'BINDING_CONFLICT' && attempt === 0) {
            picker = await read();
            continue;
          }
          if (error.definitive || ['BINDING_CONFLICT', 'LOGIN_REQUIRED', 'LINK_TIMEOUT'].includes(error.code) || signal.aborted) throw error;
          // A lost POST response may have committed. Read once, never blindly write again.
          if (checkPicker(await read(), job.presetId)) return;
          throw error;
        }
        if (!checkPicker(await read(), job.presetId)) throw bindingError('VERIFY_FAILED');
        return;
      }
    }

    let wakePresetWorker = () => {};

    function startPresetWorker(ctx) {
      const doc = globalThis.document;
      if (!doc?.addEventListener) return undefined;
      let stopped = false;
      let running = false;
      let timer;
      let controller;
      let handling = false;
      let backoff = 1000;
      let loginReported = false;

      function schedule(ms) {
        clearTimeout(timer);
        if (!stopped && !doc.hidden) timer = setTimeout(run, ms);
      }

      async function run() {
        if (stopped || running || doc.hidden) return;
        running = true;
        controller = new AbortController();
        let delay = 0;
        try {
          const status = await bridgeJson(API.status, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
          const link = status.dsh?.presetLink;
          if (link?.bridgeVersion !== 1 || !link.channelAvailable || !link.mappedRoutes) {
            delay = 30000;
            return;
          }
          while (!stopped && !doc.hidden) {
            const result = await bridgeJson(API.presetNext, AbortSignal.any([controller.signal, AbortSignal.timeout(25000)]), { v: 1 });
            if (result.ok !== true || !Object.hasOwn(result, 'job')
                || Object.keys(result).some((key) => !['ok', 'job', 'idle'].includes(key))
                || (Object.hasOwn(result, 'idle') && (result.idle !== true || result.job !== null))) {
              throw bindingError('PRESET_UNAVAILABLE');
            }
            if (result.idle === true && result.job === null) { delay = 30000; break; }
            if (result.job === null) continue;
            const job = result.job;
            if (!validId(job?.jobId) || !validId(job.sessionId) || !validId(job.presetId)
                || !Number.isSafeInteger(job.remainingMs) || job.remainingMs <= 0 || Object.keys(job).length !== 4) {
              throw bindingError('PRESET_UNAVAILABLE');
            }
            handling = true;
            const deadline = new AbortController();
            const expires = setTimeout(() => deadline.abort(), Math.max(0, job.remainingMs - 100));
            const signal = AbortSignal.any([controller.signal, deadline.signal]);
            try {
              let outcome;
              try {
                await bindPresetJob(job, signal);
                outcome = { outcome: 'bound' };
              } catch (err) {
                outcome = { outcome: 'failed', code: err.code || 'VERIFY_FAILED' };
              }
              if (!signal.aborted) {
                const result = await bridgeJson(API.presetFinish, signal, { v: 1, jobId: job.jobId, ...outcome });
                if (result.ok !== true) throw bindingError('VERIFY_FAILED');
              }
              if (outcome.code === 'LOGIN_REQUIRED') throw bindingError(outcome.code);
            } finally {
              clearTimeout(expires);
              handling = false;
            }
            backoff = 1000;
            loginReported = false;
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            delay = err.code === 'LOGIN_REQUIRED' ? 30000 : backoff;
            backoff = Math.min(backoff * 2, 30000);
            if (err.code === 'LOGIN_REQUIRED' && !loginReported) {
              loginReported = true;
              globalThis.console?.warn?.(isZh(ctx) ? 'EasyProxy 预设绑定需要恢复 DSH 页面登录。' : 'EasyProxy preset binding requires a logged-in DSH page.');
            }
          }
        } finally {
          running = false;
          controller = null;
          schedule(delay);
        }
      }

      const wake = () => {
        if (!running) schedule(0);
      };
      const visibility = () => {
        if (doc.hidden) {
          clearTimeout(timer);
          if (!handling) controller?.abort();
        } else wake();
      };
      wakePresetWorker = wake;
      doc.addEventListener('visibilitychange', visibility);
      globalThis.addEventListener('online', wake);
      wake();
      return () => {
        stopped = true;
        clearTimeout(timer);
        controller?.abort();
        doc.removeEventListener('visibilitychange', visibility);
        globalThis.removeEventListener('online', wake);
        if (wakePresetWorker === wake) wakePresetWorker = () => {};
      };
    }

    function PanelIcon(props) {
      const size = props?.size || 16;
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.75',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true'
      },
      h('path', { d: 'M12 3v3' }),
      h('path', { d: 'M12 18v3' }),
      h('rect', { x: '4', y: '6', width: '16', height: '12', rx: '3' }),
      h('path', { d: 'M8 12h8' }),
      h('circle', { cx: '9.5', cy: '12', r: '1.2' }),
      h('circle', { cx: '14.5', cy: '12', r: '1.2' }));
    }

    const EMPTY_FORM = {
      targetId: null,
      id: '',
      name: '',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      clearApiKey: false,
      hasApiKey: false,
      apiKeyPreview: '',
      authHeader: 'auto',
      model: '',
      extraModelsText: '',
      subagentPresets: [],
      maxConcurrency: '1',
      rpm: '10',
      onLimit: 'queue',
      queueTimeoutMs: '60000',
      maxQueueSize: '50',
      requestTimeoutMs: '300000',
      contextWindow: '128000',
      maxTokens: '8192',
      supportsImages: false,
      reasoningEfforts: [],
      defaultReasoningEffort: '',
      reasoningFormat: 'auto',
      exposeToDsh: true,
      enabled: true,
      notes: '',
      extraHeadersText: ''
    };

    const TEMPLATES = [
      {
        key: 'openai',
        zh: 'OpenAI 兼容',
        en: 'OpenAI-compat',
        patch: {
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          authHeader: 'auto',
          exposeToDsh: true,
          contextWindow: '128000',
          maxTokens: '8192'
        }
      },
      {
        key: 'anthropic',
        zh: 'Anthropic 兼容',
        en: 'Anthropic-compat',
        patch: {
          protocol: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          authHeader: 'auto',
          exposeToDsh: true,
          contextWindow: '200000',
          maxTokens: '8192'
        }
      },
      {
        key: 'local',
        zh: '本地反代',
        en: 'Local proxy',
        patch: {
          protocol: 'openai',
          baseUrl: 'http://127.0.0.1:8080/v1',
          authHeader: 'bearer',
          exposeToDsh: true,
          maxConcurrency: '1',
          rpm: '12'
        }
      },
      {
        key: 'passthrough',
        zh: '通用 HTTP 透传',
        en: 'Passthrough',
        patch: {
          protocol: 'passthrough',
          baseUrl: 'https://example.com',
          authHeader: 'bearer',
          exposeToDsh: false,
          model: ''
        }
      }
    ];

    function apiToForm(api) {
      return {
        targetId: api.id,
        id: api.id,
        name: api.name || api.id,
        protocol: api.protocol || 'openai',
        baseUrl: api.baseUrl || '',
        apiKey: '',
        clearApiKey: false,
        hasApiKey: Boolean(api.hasApiKey),
        apiKeyPreview: api.apiKeyPreview || '',
        authHeader: api.authHeader || 'auto',
        model: api.model || '',
        extraModelsText: Array.isArray(api.extraModels) ? api.extraModels.join(', ') : '',
        subagentPresets: Array.isArray(api.subagentPresets) ? api.subagentPresets.map(({ model, presetId }) => ({ model, presetId })) : [],
        maxConcurrency: String(api.maxConcurrency ?? 1),
        rpm: String(api.rpm ?? 10),
        onLimit: api.onLimit === 'reject' ? 'reject' : 'queue',
        queueTimeoutMs: String(api.queueTimeoutMs ?? 60000),
        maxQueueSize: String(api.maxQueueSize ?? 50),
        requestTimeoutMs: String(api.requestTimeoutMs ?? 300000),
        contextWindow: String(api.contextWindow ?? 128000),
        maxTokens: String(api.maxTokens ?? 8192),
        supportsImages: Boolean(api.supportsImages),
        reasoningEfforts: Array.isArray(api.reasoningEfforts) ? [...api.reasoningEfforts] : [],
        defaultReasoningEffort: api.defaultReasoningEffort || '',
        reasoningFormat: api.reasoningFormat || 'auto',
        exposeToDsh: api.protocol !== 'passthrough' && api.exposeToDsh !== false,
        enabled: api.enabled !== false,
        notes: api.notes || '',
        extraHeadersText: api.extraHeaders && Object.keys(api.extraHeaders).length > 0
          ? JSON.stringify(api.extraHeaders, null, 2)
          : ''
      };
    }

    function parseExtraModelsText(text) {
      return String(text || '')
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    function configuredModels(form) {
      return new Set([form.model.trim() || form.id.trim(), ...parseExtraModelsText(form.extraModelsText)].filter(Boolean));
    }

    function presetMappingsForForm(form) {
      const models = configuredModels(form);
      return form.subagentPresets.filter((entry) => models.has(entry.model));
    }

    function setPresetSelection(form, model, presetId) {
      return {
        ...form,
        subagentPresets: [
          ...form.subagentPresets.filter((entry) => entry.model !== model),
          ...(presetId ? [{ model, presetId }] : [])
        ]
      };
    }

    function suggestApiId(modelId) {
      return String(modelId || '')
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[^a-z0-9]+/, '')
        .replace(/-+/g, '-')
        .slice(0, 64);
    }

    const S = {
      root: {
        height: '100%',
        overflowY: 'auto',
        WebkitOverflowScrolling: 'touch',
        boxSizing: 'border-box',
        padding: 'clamp(12px, 3.5vw, 28px)',
        paddingBottom: 'calc(clamp(20px, 5vw, 36px) + env(safe-area-inset-bottom, 0px))',
        background: 'var(--dsw-alias-bg-base, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontFamily: 'var(--dsw-font-family, system-ui, -apple-system, sans-serif)'
      },
      wrap: {
        maxWidth: '760px',
        margin: '0 auto',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px'
      },
      header: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px'
      },
      title: { margin: 0, fontSize: '20px', fontWeight: 700, lineHeight: 1.25 },
      subtitle: {
        margin: '4px 0 0',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.9))',
        overflowWrap: 'anywhere'
      },
      badge: (tone) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '5px 11px',
        borderRadius: '999px',
        fontSize: '12px',
        fontWeight: 600,
        border: `1px solid ${
          tone === 'ok'
            ? 'var(--dsw-alias-state-success-primary, #16a34a)'
            : tone === 'warn'
              ? 'var(--dsw-alias-state-warn-primary, #d97706)'
              : tone === 'err'
                ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                : 'var(--dsw-alias-border-l3, rgba(128,128,128,0.3))'
        }`,
        color: tone === 'ok'
          ? 'var(--dsw-alias-state-success-primary, #16a34a)'
          : tone === 'warn'
            ? 'var(--dsw-alias-state-warn-primary, #d97706)'
            : tone === 'err'
              ? 'var(--dsw-alias-state-error-primary, #dc2626)'
              : 'var(--dsw-alias-label-secondary, inherit)',
        background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.06))'
      }),
      tabs: {
        display: 'grid',
        gridTemplateColumns: 'repeat(3, 1fr)',
        gap: '6px',
        padding: '4px',
        borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.08))',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2))'
      },
      tab: (active) => ({
        minHeight: '44px',
        borderRadius: '9px',
        border: 'none',
        cursor: 'pointer',
        fontSize: '14px',
        fontWeight: active ? 600 : 500,
        padding: '8px 6px',
        background: active ? 'var(--dsw-alias-bg-base, rgba(255,255,255,0.12))' : 'transparent',
        color: active
          ? 'var(--dsw-alias-label-primary, inherit)'
          : 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.9))',
        boxShadow: active ? '0 1px 2px rgba(0,0,0,0.08)' : 'none'
      }),
      card: {
        padding: '14px',
        borderRadius: '12px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24))',
        background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.05))',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        minWidth: 0
      },
      banner: (tone) => ({
        padding: '11px 13px',
        borderRadius: '10px',
        fontSize: '13px',
        lineHeight: 1.5,
        overflowWrap: 'anywhere',
        border: `1px solid ${
          tone === 'err'
            ? 'var(--dsw-alias-state-error-primary, #dc2626)'
            : tone === 'warn'
              ? 'var(--dsw-alias-state-warn-primary, #d97706)'
              : 'var(--dsw-alias-state-success-primary, #16a34a)'
        }`,
        color: tone === 'err'
          ? 'var(--dsw-alias-state-error-primary, #ef4444)'
          : tone === 'warn'
            ? 'var(--dsw-alias-state-warn-primary, #d97706)'
            : 'var(--dsw-alias-state-success-primary, #16a34a)',
        background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.06))'
      }),
      row: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '8px'
      },
      grid2: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
        gap: '10px'
      },
      meterGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(3, 1fr)',
        gap: '8px'
      },
      meter: {
        padding: '8px 10px',
        borderRadius: '9px',
        background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.09))',
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))',
        minWidth: 0
      },
      meterLabel: {
        fontSize: '11px',
        color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.85))'
      },
      meterValue: {
        fontSize: '15px',
        fontWeight: 700,
        marginTop: '2px',
        fontVariantNumeric: 'tabular-nums'
      },
      field: {
        display: 'flex',
        flexDirection: 'column',
        gap: '5px',
        minWidth: 0
      },
      label: {
        fontSize: '13px',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary, inherit)'
      },
      hint: {
        fontSize: '12px',
        color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.85))',
        lineHeight: 1.45,
        overflowWrap: 'anywhere'
      },
      // 16px prevents automatic zoom on iOS Safari / Android browsers.
      input: {
        width: '100%',
        minHeight: '44px',
        boxSizing: 'border-box',
        padding: '10px 12px',
        borderRadius: '9px',
        border: '1px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.3))',
        background: 'var(--dsw-alias-bg-base, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontSize: '16px',
        fontFamily: 'inherit',
        outline: 'none'
      },
      monoInput: {
        width: '100%',
        minHeight: '44px',
        boxSizing: 'border-box',
        padding: '10px 12px',
        borderRadius: '9px',
        border: '1px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.3))',
        background: 'var(--dsw-alias-bg-base, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontSize: '16px',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        outline: 'none'
      },
      btn: {
        minHeight: '44px',
        padding: '9px 14px',
        borderRadius: '9px',
        border: '1px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.32))',
        background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.1))',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontSize: '14px',
        fontWeight: 500,
        cursor: 'pointer'
      },
      btnPrimary: {
        minHeight: '44px',
        padding: '9px 16px',
        borderRadius: '9px',
        border: 'none',
        background: 'var(--dsw-alias-button-primary-fill, #2563eb)',
        color: 'var(--dsw-alias-label-primary-foreground, #ffffff)',
        fontSize: '14px',
        fontWeight: 600,
        cursor: 'pointer'
      },
      btnDanger: {
        minHeight: '44px',
        padding: '9px 14px',
        borderRadius: '9px',
        border: '1px solid var(--dsw-alias-state-error-primary, #dc2626)',
        background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary, #ef4444)',
        fontSize: '14px',
        fontWeight: 500,
        cursor: 'pointer'
      },
      codeBox: {
        padding: '9px 11px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))',
        background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08))',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '13px',
        overflowWrap: 'anywhere',
        wordBreak: 'break-all'
      },
      checkboxRow: {
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        minHeight: '44px',
        fontSize: '14px',
        cursor: 'pointer'
      },
      barTrack: {
        height: '5px',
        borderRadius: '99px',
        background: 'var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
        overflow: 'hidden',
        marginTop: '6px'
      },
      barFill: (ratio, warn) => ({
        height: '100%',
        width: `${Math.min(100, Math.max(0, Math.round(ratio * 100)))}%`,
        background: warn
          ? 'var(--dsw-alias-state-warn-primary, #d97706)'
          : 'var(--dsw-alias-state-business-primary, #2563eb)',
        transition: 'width 0.2s ease'
      }),
      chip: (active) => ({
        minHeight: '40px',
        padding: '7px 12px',
        borderRadius: '999px',
        border: `1px solid ${
          active
            ? 'var(--dsw-alias-button-primary-fill, #2563eb)'
            : 'var(--dsw-alias-border-l3, rgba(128,128,128,0.32))'
        }`,
        background: active
          ? 'var(--dsw-alias-button-primary-fill, #2563eb)'
          : 'var(--dsw-alias-bg-base, transparent)',
        color: active
          ? 'var(--dsw-alias-label-primary-foreground, #ffffff)'
          : 'var(--dsw-alias-label-primary, inherit)',
        fontSize: '13px',
        fontWeight: active ? 600 : 500,
        cursor: 'pointer'
      }),
      discoverBox: {
        padding: '10px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
        background: 'var(--dsw-alias-bg-base, transparent)',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px'
      },
      discoverList: {
        maxHeight: '280px',
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px'
      },
      discoverItem: {
        padding: '9px 10px',
        borderRadius: '9px',
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
        background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.05))',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px'
      },
      logRow: {
        padding: '9px 11px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))',
        background: 'var(--dsw-alias-bg-base, transparent)',
        fontSize: '12px',
        lineHeight: 1.5,
        overflowWrap: 'anywhere'
      }
    };

    function EasyProxyPanel(props) {
      const zh = isZh(props.ctx);
      const t = (a, b) => (zh ? a : b);

      const [tab, setTab] = useState('apis');
      const [statusData, setStatusData] = useState(null);
      const [configData, setConfigData] = useState(null);
      const [logs, setLogs] = useState([]);
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState(false);
      const [notice, setNotice] = useState(null); // { tone, text }
      const [form, setForm] = useState({ ...EMPTY_FORM });
      const [presetDirectory, setPresetDirectory] = useState(null);
      const [presetDirectoryError, setPresetDirectoryError] = useState('');
      const [gwForm, setGwForm] = useState({
        enabled: true,
        host: '127.0.0.1',
        port: '18080',
        autoPort: true,
        autoAuthorizeSubagent: true,
        gatewayToken: '',
        clearGatewayToken: false
      });
      const [confirmDeleteId, setConfirmDeleteId] = useState(null);
      const [probeResults, setProbeResults] = useState({});
      const [copyFallback, setCopyFallback] = useState(null);
      const [autoRefresh, setAutoRefresh] = useState(true);
      const [discoverBusy, setDiscoverBusy] = useState(false);
      const [discoverError, setDiscoverError] = useState('');
      const [discoveredModels, setDiscoveredModels] = useState(null);
      const [discoverFilter, setDiscoverFilter] = useState('');
      const timerRef = useRef(null);
      const presetEditable = statusData?.dsh?.presetLink?.bridgeVersion === 1 && statusData.dsh.presetLink.channelAvailable === true;

      useEffect(() => {
        if (tab !== 'form' || !presetEditable) return undefined;
        let active = true;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        setPresetDirectory(null);
        setPresetDirectoryError('');
        void readPresetPicker(controller.signal).then(({ presets }) => {
          if (active && !controller.signal.aborted) setPresetDirectory(presets);
        }).catch((error) => {
          if (active) setPresetDirectoryError(error.code);
        }).finally(() => clearTimeout(timeout));
        return () => { active = false; clearTimeout(timeout); controller.abort(); };
      }, [tab, presetEditable, form.targetId]);

      const refreshAll = useCallback(async ({ includeConfig = false, includeLogs = false } = {}) => {
        try {
          const st = await requestJson(API.status);
          setStatusData(st);
          if (includeConfig) {
            const cfg = await requestJson(API.config);
            setConfigData(cfg.config);
            const gw = cfg.config.gateway;
            setGwForm((prev) => ({
              ...prev,
              enabled: gw.enabled !== false,
              host: gw.host || '127.0.0.1',
              port: String(gw.port ?? 18080),
              autoPort: gw.autoPort !== false,
              autoAuthorizeSubagent: gw.autoAuthorizeSubagent !== false,
              gatewayToken: '',
              clearGatewayToken: false
            }));
          }
          if (includeLogs) {
            const lg = await requestJson(`${API.logs}?limit=60`);
            setLogs(Array.isArray(lg.logs) ? lg.logs : []);
          }
        } catch (err) {
          setNotice({ tone: 'err', text: err.message });
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => {
        void refreshAll({ includeConfig: true, includeLogs: true });
      }, [refreshAll]);

      useEffect(() => {
        if (!autoRefresh) return undefined;
        timerRef.current = setInterval(() => {
          void refreshAll({ includeConfig: false, includeLogs: tab === 'gateway' });
        }, 2000);
        return () => {
          if (timerRef.current) clearInterval(timerRef.current);
        };
      }, [autoRefresh, tab, refreshAll]);

      const doCopy = useCallback(async (text, label) => {
        const ok = await copyText(text);
        if (ok) {
          setNotice({ tone: 'ok', text: t(`已复制 ${label}`, `Copied ${label}`) });
          setCopyFallback(null);
        } else {
          setCopyFallback({ label, text });
        }
      }, [zh]);

      const openNewForm = () => {
        setForm({ ...EMPTY_FORM });
        setDiscoveredModels(null);
        setDiscoverError('');
        setDiscoverFilter('');
        setTab('form');
      };

      const openEditForm = (api) => {
        setForm(apiToForm(api));
        setDiscoveredModels(null);
        setDiscoverError('');
        setDiscoverFilter('');
        setTab('form');
      };

      const updateField = (key, value) => {
        setForm((prev) => {
          const next = { ...prev, [key]: value };
          if (key === 'protocol' && value === 'passthrough') {
            next.exposeToDsh = false;
            next.reasoningEfforts = [];
            next.defaultReasoningEffort = '';
          }
          return next;
        });
      };

      const renderPresetSelect = (model, showModel = false) => {
        if (!model || form.protocol === 'passthrough') return null;
        const selected = form.subagentPresets.find((entry) => entry.model === model)?.presetId || '';
        const presets = presetDirectory || [];
        const missing = selected && !presets.some((entry) => entry.id === selected);
        return h('label', { key: model, style: S.field },
          h('span', { style: S.label }, showModel ? `${model} · ${t('选择预设', 'Select preset')}` : t('选择预设', 'Select preset')),
          h('select', {
            style: S.input,
            value: selected,
            disabled: !presetEditable,
            onChange: (e) => {
              const presetId = e.target.value;
              setForm((prev) => setPresetSelection(prev, model, presetId));
            }
          },
          h('option', { value: '' }, t('沿用工作台规则', 'Use workbench rules')),
          missing ? h('option', { value: selected }, presetDirectory
            ? t(`预设已不存在 (${selected})`, `Missing preset (${selected})`)
            : t(`已保存预设 (${selected})`, `Saved preset (${selected})`)) : null,
          presets.map((preset) => {
            const duplicate = presets.some((other) => other.id !== preset.id && other.name === preset.name);
            const shortId = preset.id.slice(0, 8);
            const collision = duplicate && presets.some((other) => other.id !== preset.id && other.name === preset.name && other.id.startsWith(shortId));
            return h('option', { key: preset.id, value: preset.id }, duplicate
              ? `${preset.name} (${collision ? preset.id : shortId})` : preset.name);
          }))
        );
      };

      const presetPickerHint = () => {
        if (form.protocol === 'passthrough') return null;
        if (!presetEditable) return h('div', { style: S.hint },
          t('预设编辑暂不可用，请确认 DSH 已重启并加载新版 EasyProxy。', 'Preset editing unavailable. Restart DSH to load the updated EasyProxy.'));
        if (presetDirectoryError) return h('div', { style: S.hint }, presetDirectoryError === 'LOGIN_REQUIRED'
          ? t('请恢复 DSH 页面登录后重新打开编辑窗口。', 'Restore your DSH login and reopen the editor.')
          : t('预设目录暂不可用，可保留或解除已有选择。', 'Preset list unavailable. You can keep or clear existing selections.'));
        if (!presetDirectory) return h('div', { style: S.hint }, t('正在获取预设…', 'Loading presets…'));
        return null;
      };

      const toggleEffort = (effortId) => {
        setForm((prev) => {
          const current = Array.isArray(prev.reasoningEfforts) ? prev.reasoningEfforts : [];
          const has = current.includes(effortId);
          const nextSet = new Set(current);
          if (has) nextSet.delete(effortId);
          else nextSet.add(effortId);
          const ordered = ALL_6_EFFORTS.filter((e) => nextSet.has(e));
          const nextDefault = ordered.includes(prev.defaultReasoningEffort) ? prev.defaultReasoningEffort : '';
          return { ...prev, reasoningEfforts: ordered, defaultReasoningEffort: nextDefault };
        });
      };

      const setEffortPreset = (preset) => {
        setForm((prev) => ({
          ...prev,
          reasoningEfforts: [...preset],
          defaultReasoningEffort: preset.includes(prev.defaultReasoningEffort)
            ? prev.defaultReasoningEffort
            : (preset.includes('high') ? 'high' : (preset[0] || ''))
        }));
      };

      const discoverModels = async () => {
        setDiscoverBusy(true);
        setDiscoverError('');
        try {
          let extraHeaders = {};
          if (form.extraHeadersText.trim()) {
            const parsed = JSON.parse(form.extraHeadersText);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              extraHeaders = parsed;
            }
          }
          const res = await requestJson(API.discover, {
            method: 'POST',
            body: JSON.stringify({
              targetId: form.targetId,
              baseUrl: form.baseUrl.trim(),
              protocol: form.protocol,
              authHeader: form.authHeader.trim() || 'auto',
              ...(form.apiKey ? { apiKey: form.apiKey } : {}),
              ...(form.clearApiKey ? { clearApiKey: true } : {}),
              extraHeaders
            })
          });
          setDiscoveredModels(Array.isArray(res.models) ? res.models : []);
          if (!res.models || res.models.length === 0) {
            setDiscoverError(t('接口返回成功，但未发现可用模型。', 'Endpoint returned 0 models.'));
          }
        } catch (err) {
          setDiscoverError(err.message);
        } finally {
          setDiscoverBusy(false);
        }
      };

      const pickDefaultModel = (m) => {
        setForm((prev) => {
          const next = { ...prev, model: m.id };
          if (!prev.targetId && !prev.id.trim()) {
            const suggested = suggestApiId(m.id);
            if (suggested) next.id = suggested;
          }
          if (!prev.targetId && !prev.name.trim()) {
            next.name = m.name || m.id;
          }
          if (m.contextWindow) next.contextWindow = String(m.contextWindow);
          if (m.maxTokens) next.maxTokens = String(m.maxTokens);
          if (m.supportsImages === true) next.supportsImages = true;
          if (m.supportsReasoning === true && prev.reasoningEfforts.length === 0) {
            next.reasoningEfforts = [...COMMON_5_EFFORTS];
            next.defaultReasoningEffort = 'high';
          }
          return next;
        });
      };

      const toggleExtraModel = (modelId) => {
        setForm((prev) => {
          const items = parseExtraModelsText(prev.extraModelsText);
          const idx = items.indexOf(modelId);
          if (idx >= 0) items.splice(idx, 1);
          else items.push(modelId);
          return { ...prev, extraModelsText: items.join(', ') };
        });
      };

      const authorizeSubagentNow = async () => {
        setBusy(true);
        setNotice(null);
        try {
          const res = await requestJson(API.subagentAuth, {
            method: 'POST',
            body: JSON.stringify({ enable: true })
          });
          if (res.status) setStatusData(res.status);
          if (res.result?.synced) {
            setNotice({
              tone: 'ok',
              text: t(
                `已实时授权 ${(res.result.easyProxyModels || []).length} 个 EasyProxy 模型给 DSH 子智能体，立即生效无需重启。`,
                `Authorized ${(res.result.easyProxyModels || []).length} EasyProxy model(s) for DSH subagents (live, no restart needed).`
              )
            });
          } else {
            setNotice({
              tone: 'warn',
              text: t(
                `未能自动写入 DSH 设置（${res.result?.reason || res.result?.error || 'unknown'}）。请手动前往「插件 → 子智能体 → 模型选择」开启并勾选 easy-proxy。`,
                `Could not update DSH settings automatically (${res.result?.reason || res.result?.error || 'unknown'}). Enable it manually in Plugins → Subagent → Model selection.`
              )
            });
          }
        } catch (err) {
          setNotice({ tone: 'err', text: err.message });
        } finally {
          setBusy(false);
        }
      };

      const saveApi = async (e) => {
        e?.preventDefault?.();
        setBusy(true);
        setNotice(null);
        try {
          let extraHeaders = {};
          if (form.extraHeadersText.trim()) {
            const parsed = JSON.parse(form.extraHeadersText);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error(t('自定义请求头必须是 JSON 对象', 'Extra headers must be a JSON object'));
            }
            extraHeaders = parsed;
          }
          const payload = {
            targetId: form.targetId,
            id: form.id.trim(),
            name: form.name.trim(),
            protocol: form.protocol,
            baseUrl: form.baseUrl.trim(),
            ...(form.apiKey ? { apiKey: form.apiKey } : {}),
            ...(form.clearApiKey ? { clearApiKey: true } : {}),
            authHeader: form.authHeader.trim() || 'auto',
            model: form.model.trim(),
            extraModels: form.extraModelsText,
            ...(presetEditable ? {
              subagentPresets: presetMappingsForForm(form)
            } : {}),
            maxConcurrency: Number(form.maxConcurrency || 1),
            rpm: Number(form.rpm || 0),
            onLimit: form.onLimit,
            queueTimeoutMs: Number(form.queueTimeoutMs || 60000),
            maxQueueSize: Number(form.maxQueueSize || 50),
            requestTimeoutMs: Number(form.requestTimeoutMs || 300000),
            contextWindow: Number(form.contextWindow || 128000),
            maxTokens: Number(form.maxTokens || 8192),
            supportsImages: Boolean(form.supportsImages),
            reasoningEfforts: form.protocol === 'passthrough' ? [] : (form.reasoningEfforts || []),
            defaultReasoningEffort: form.protocol === 'passthrough' ? '' : (form.defaultReasoningEffort || ''),
            reasoningFormat: form.reasoningFormat || 'auto',
            exposeToDsh: form.protocol !== 'passthrough' && Boolean(form.exposeToDsh),
            enabled: Boolean(form.enabled),
            notes: form.notes.trim(),
            extraHeaders
          };
          const res = await requestJson(API.saveApi, {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          setConfigData(res.config);
          if (res.status) setStatusData(res.status);
          if (presetEditable && (!Array.isArray(res.api.subagentPresets)
              || res.api.subagentPresets.length !== payload.subagentPresets.length
              || payload.subagentPresets.some((entry) => !res.api.subagentPresets.some((saved) => saved.model === entry.model && saved.presetId === entry.presetId)))) {
            throw new Error(t('预设关联保存未得到确认，请重启 DSH 后重试。', 'Preset mappings were not confirmed. Restart DSH and retry.'));
          }
          wakePresetWorker();
          setNotice({
            tone: 'ok',
            text: t(
              `已保存 API「${res.api.name}」（${res.api.maxConcurrency} 并发 / ${res.api.rpm} RPM）`,
              `Saved API "${res.api.name}" (${res.api.maxConcurrency}c / ${res.api.rpm} RPM)`
            )
          });
          setForm({ ...EMPTY_FORM });
          setTab('apis');
        } catch (err) {
          setNotice({ tone: 'err', text: err.message });
        } finally {
          setBusy(false);
        }
      };

      const toggleApi = async (api) => {
        setBusy(true);
        try {
          const res = await requestJson(API.toggleApi, {
            method: 'POST',
            body: JSON.stringify({ id: api.id, enabled: !api.enabled })
          });
          setConfigData(res.config);
          if (res.status) setStatusData(res.status);
        } catch (err) {
          setNotice({ tone: 'err', text: err.message });
        } finally {
          setBusy(false);
        }
      };

      const deleteApi = async (id) => {
        setBusy(true);
        try {
          const res = await requestJson(API.deleteApi, {
            method: 'POST',
            body: JSON.stringify({ id })
          });
          setConfigData(res.config);
          if (res.status) setStatusData(res.status);
          setConfirmDeleteId(null);
          setNotice({ tone: 'ok', text: t(`已删除 ${id}`, `Deleted ${id}`) });
        } catch (err) {
          setNotice({ tone: 'err', text: err.message });
        } finally {
          setBusy(false);
        }
      };

      const testApi = async (api) => {
        setProbeResults((prev) => ({ ...prev, [api.id]: { loading: true } }));
        try {
          const res = await requestJson(API.testApi, {
            method: 'POST',
            body: JSON.stringify({ id: api.id })
          });
          setProbeResults((prev) => ({ ...prev, [api.id]: res.probe }));
        } catch (err) {
          setProbeResults((prev) => ({
            ...prev,
            [api.id]: { ok: false, detail: err.message, latencyMs: 0 }
          }));
        }
      };

      const saveGateway = async (e) => {
        e?.preventDefault?.();
        setBusy(true);
        setNotice(null);
        try {
          const payload = {
            enabled: gwForm.enabled,
            host: gwForm.host.trim() || '127.0.0.1',
            port: Number(gwForm.port || 18080),
            autoPort: gwForm.autoPort,
            autoAuthorizeSubagent: gwForm.autoAuthorizeSubagent,
            ...(gwForm.gatewayToken ? { gatewayToken: gwForm.gatewayToken } : {}),
            ...(gwForm.clearGatewayToken ? { clearGatewayToken: true } : {})
          };
          const res = await requestJson(API.gateway, {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          setConfigData(res.config);
          if (res.status) setStatusData(res.status);
          setGwForm((prev) => ({ ...prev, gatewayToken: '', clearGatewayToken: false }));
          setNotice({ tone: 'ok', text: t('网关设置已保存并生效。', 'Gateway settings saved.') });
        } catch (err) {
          setNotice({ tone: 'err', text: err.message });
        } finally {
          setBusy(false);
        }
      };

      const resetStats = async () => {
        setBusy(true);
        try {
          const res = await requestJson(API.resetStats, { method: 'POST', body: '{}' });
          if (res.status) setStatusData(res.status);
          setLogs([]);
          setNotice({ tone: 'ok', text: t('统计与日志已清空。', 'Stats and logs cleared.') });
        } catch (err) {
          setNotice({ tone: 'err', text: err.message });
        } finally {
          setBusy(false);
        }
      };

      const gw = statusData?.gateway;
      const dsh = statusData?.dsh;
      const statsMap = statusData?.stats || {};
      const apis = configData?.apis || [];
      const listenUrl = gw?.listenUrl || '';
      const subSel = dsh?.subagentSelection;
      const allowedEasySet = new Set(subSel?.allowedEasyProxyModels || []);
      const allEasyModels = dsh?.allEasyProxyModels || [];
      const missingSubagentModels = allEasyModels.filter((m) => !allowedEasySet.has(m));
      const missingSubagentAuth = dsh?.llmRegistered
        && allEasyModels.length > 0
        && (!subSel?.enabled || missingSubagentModels.length > 0);
      const extraModelsList = parseExtraModelsText(form.extraModelsText);
      const filteredDiscovered = Array.isArray(discoveredModels)
        ? discoveredModels.filter((m) => {
            const q = discoverFilter.trim().toLowerCase();
            if (!q) return true;
            return m.id.toLowerCase().includes(q) || String(m.name || '').toLowerCase().includes(q);
          })
        : [];

      const statusTone = gw?.status === 'ready' ? 'ok' : gw?.status === 'error' ? 'err' : 'warn';
      const statusText = gw?.status === 'ready'
        ? t('网关运行中', 'Running')
        : gw?.status === 'disabled'
          ? t('已停用', 'Disabled')
          : gw?.status === 'error'
            ? t('启动失败', 'Error')
            : t('启动中', 'Starting');

      return h('div', { style: S.root },
        h('div', { style: S.wrap },
          // Header
          h('div', { style: S.header },
            h('div', null,
              h('h1', { style: S.title }, 'EasyProxy'),
              h('p', { style: S.subtitle },
                listenUrl
                  ? `${listenUrl} · v${statusData?.version || '0.3.0'}`
                  : t('API 并发 / RPM 限流网关与单轮子代理插件', 'Concurrency & RPM API gateway + one-turn subagent skill'))
            ),
            h('span', { style: S.badge(statusTone) },
              h('span', null, '●'),
              h('span', null, statusText))
          ),

          // Tabs
          h('div', { style: S.tabs, role: 'tablist' },
            h('button', {
              type: 'button',
              role: 'tab',
              'aria-selected': tab === 'apis',
              style: S.tab(tab === 'apis'),
              onClick: () => setTab('apis')
            }, t(`API (${apis.length})`, `APIs (${apis.length})`)),
            h('button', {
              type: 'button',
              role: 'tab',
              'aria-selected': tab === 'form',
              style: S.tab(tab === 'form'),
              onClick: openNewForm
            }, form.targetId ? t('编辑 API', 'Edit API') : t('＋ 新增', '＋ Add')),
            h('button', {
              type: 'button',
              role: 'tab',
              'aria-selected': tab === 'gateway',
              style: S.tab(tab === 'gateway'),
              onClick: () => { setTab('gateway'); void refreshAll({ includeLogs: true }); }
            }, t('网关与日志', 'Gateway & Logs'))
          ),

          // Notice banner
          notice ? h('div', { style: S.banner(notice.tone) },
            h('div', { style: { ...S.row, justifyContent: 'space-between' } },
              h('span', null, notice.text),
              h('button', {
                type: 'button',
                style: { ...S.btn, minHeight: '34px', padding: '4px 10px', fontSize: '12px' },
                onClick: () => setNotice(null)
              }, t('关闭', 'Close'))
            )
          ) : null,

          // Manual copy fallback
          copyFallback ? h('div', { style: S.card },
            h('div', { style: S.label }, t(`长按复制 ${copyFallback.label}：`, `Long-press to copy ${copyFallback.label}:`)),
            h('input', {
              type: 'text',
              readOnly: true,
              value: copyFallback.text,
              style: S.monoInput,
              onFocus: (e) => e.target.select()
            })
          ) : null,

          // TAB 1: API LIST
          tab === 'apis' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
            // Subagent readiness banner
            missingSubagentAuth ? h('div', { style: S.banner('warn') },
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                h('span', null, t(
                  `检测到 ${missingSubagentModels.length || allEasyModels.length} 个 EasyProxy 模型尚未授权给 DSH 子智能体（${!subSel?.enabled ? '子智能体模型选择未开启' : '未全部勾选'}）。点下方按钮可立即自动授权，或手动前往「插件 → 子智能体 → 模型选择」。`,
                  `${missingSubagentModels.length || allEasyModels.length} EasyProxy model(s) are not yet authorized for DSH subagents. Tap below to authorize live, or open Plugins → Subagent → Model selection.`
                )),
                h('div', { style: S.row },
                  h('button', {
                    type: 'button',
                    style: S.btnPrimary,
                    disabled: busy,
                    onClick: () => void authorizeSubagentNow()
                  }, t('一键授权给子智能体', 'Authorize for subagents'))
                )
              )
            ) : null,

            // Quick status row
            h('div', { style: { ...S.card, padding: '11px 13px' } },
              h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                h('div', { style: S.row },
                  h('span', { style: S.badge(dsh?.llmRegistered ? 'ok' : 'neutral') },
                    t(`模型接入: ${dsh?.llmRegistered ? '就绪' : '未加载'}`, `LLM: ${dsh?.llmRegistered ? 'ON' : 'OFF'}`)),
                  h('span', { style: S.badge(dsh?.skillRegistered ? 'ok' : 'neutral') },
                    t(`Skill: ${dsh?.skillRegistered ? '就绪' : '未加载'}`, `Skill: ${dsh?.skillRegistered ? 'ON' : 'OFF'}`))
                ),
                h('div', { style: S.row },
                  h('button', {
                    type: 'button',
                    style: { ...S.btn, minHeight: '38px', padding: '6px 12px', fontSize: '13px' },
                    onClick: () => void refreshAll({ includeConfig: true, includeLogs: true })
                  }, t('刷新', 'Refresh')),
                  h('button', {
                    type: 'button',
                    style: { ...S.btnPrimary, minHeight: '38px', padding: '6px 14px', fontSize: '13px' },
                    onClick: openNewForm
                  }, t('＋ 添加 API', '＋ Add API'))
                )
              )
            ),

            loading ? h('div', { style: { ...S.card, textAlign: 'center', fontSize: '14px' } },
              t('正在加载配置…', 'Loading configuration…')) : null,

            !loading && apis.length === 0 ? h('div', { style: { ...S.card, textAlign: 'center', padding: '28px 16px' } },
              h('div', { style: { fontSize: '15px', fontWeight: 600 } },
                t('还没有配置任何 API', 'No APIs configured yet')),
              h('div', { style: S.hint },
                t('添加后即可通过 EasyProxy 限制并发和 RPM，并在 DSH 中用 /easy-proxy 技能派发单轮子代理。',
                  'Add an API to enforce concurrency & RPM limits and call it via /easy-proxy subagent skill.')),
              h('div', { style: { ...S.row, justifyContent: 'center', marginTop: '6px' } },
                h('button', { type: 'button', style: S.btnPrimary, onClick: openNewForm },
                  t('立即添加第一个 API', 'Add your first API')))
            ) : null,

            ...apis.map((api) => {
              const st = statsMap[api.id] || {
                active: 0, queued: 0, rpmUsed: 0, rpmLimit: api.rpm, maxConcurrency: api.maxConcurrency,
                nextResetMs: 0, totalRequests: 0, totalRejected: 0
              };
              const concRatio = api.maxConcurrency > 0 ? st.active / api.maxConcurrency : 0;
              const rpmRatio = api.rpm > 0 ? st.rpmUsed / api.rpm : 0;
              const proxyUrl = listenUrl ? `${listenUrl}/proxy/${api.id}` : `/proxy/${api.id}`;
              const probe = probeResults[api.id];
              const isConfirming = confirmDeleteId === api.id;

              return h('div', { key: api.id, style: { ...S.card, opacity: api.enabled ? 1 : 0.7 } },
                h('div', { style: { ...S.row, justifyContent: 'space-between', alignItems: 'flex-start' } },
                  h('div', { style: { minWidth: 0, flex: '1 1 180px' } },
                    h('div', { style: { fontSize: '16px', fontWeight: 700, overflowWrap: 'anywhere' } },
                      api.name || api.id),
                    h('div', { style: S.hint },
                      `${api.id} · ${api.protocol}${api.model ? ` · ${api.model}` : ''} · ${api.onLimit === 'reject' ? t('超限429', 'Reject 429') : t('排队等待', 'Queue')}`)
                  ),
                  h('span', { style: S.badge(api.enabled ? 'ok' : 'neutral') },
                    api.enabled ? t('启用', 'ON') : t('停用', 'OFF'))
                ),

                // Live meters
                h('div', { style: S.meterGrid },
                  h('div', { style: S.meter },
                    h('div', { style: S.meterLabel }, t('并发', 'Active')),
                    h('div', { style: S.meterValue }, `${st.active}/${api.maxConcurrency}`),
                    h('div', { style: S.barTrack },
                      h('div', { style: S.barFill(concRatio, st.active >= api.maxConcurrency) }))
                  ),
                  h('div', { style: S.meter },
                    h('div', { style: S.meterLabel }, 'RPM'),
                    h('div', { style: S.meterValue }, api.rpm > 0 ? `${st.rpmUsed}/${api.rpm}` : `${st.rpmUsed}/∞`),
                    h('div', { style: S.barTrack },
                      h('div', { style: S.barFill(rpmRatio, api.rpm > 0 && st.rpmUsed >= api.rpm) }))
                  ),
                  h('div', { style: S.meter },
                    h('div', { style: S.meterLabel }, t('排队 / 拒绝', 'Queue / 429')),
                    h('div', { style: S.meterValue }, `${st.queued} / ${st.totalRejected}`),
                    h('div', { style: S.hint },
                      st.nextResetMs > 0
                        ? t(`${Math.ceil(st.nextResetMs / 1000)}s 恢复`, `${Math.ceil(st.nextResetMs / 1000)}s reset`)
                        : t(`共 ${st.totalRequests} 次`, `${st.totalRequests} total`))
                  )
                ),

                h('div', { style: S.codeBox },
                  h('div', { style: S.hint }, t('代理地址', 'Proxy URL')),
                  proxyUrl,
                  api.protocol !== 'passthrough' && api.exposeToDsh !== false
                    ? h('div', { style: { ...S.hint, marginTop: '4px' } },
                        t('DSH 模型: ', 'DSH Model: ') + `easy-proxy / ${api.id}`
                        + (api.extraModels?.length ? ` (+${api.extraModels.length})` : '')
                        + (subSel?.enabled && allowedEasySet.has(api.id)
                          ? t(' · ✓ 子智能体已授权', ' · ✓ Authorized')
                          : t(' · 未授权子智能体', ' · Not authorized')))
                    : null,
                  Array.isArray(api.reasoningEfforts) && api.reasoningEfforts.length > 0
                    ? h('div', { style: { ...S.hint, marginTop: '3px' } },
                        t('思考强度: ', 'Reasoning: ')
                        + (api.defaultReasoningEffort ? `${api.defaultReasoningEffort} ` : '')
                        + `(${api.reasoningEfforts.join('/')})`)
                    : null
                ),

                probe ? h('div', { style: S.banner(probe.loading ? 'warn' : probe.ok ? 'ok' : 'err') },
                  probe.loading
                    ? t('正在测试连通性…', 'Testing connectivity…')
                    : `${probe.ok ? '✓' : '✕'} ${probe.detail} (${probe.latencyMs}ms)`
                ) : null,

                h('div', { style: S.row },
                  h('button', {
                    type: 'button',
                    style: S.btn,
                    disabled: busy,
                    onClick: () => void toggleApi(api)
                  }, api.enabled ? t('停用', 'Disable') : t('启用', 'Enable')),
                  h('button', {
                    type: 'button',
                    style: S.btn,
                    onClick: () => void testApi(api)
                  }, t('测试', 'Test')),
                  h('button', {
                    type: 'button',
                    style: S.btn,
                    onClick: () => void doCopy(proxyUrl, t('代理地址', 'Proxy URL'))
                  }, t('复制地址', 'Copy URL')),
                  h('button', {
                    type: 'button',
                    style: S.btn,
                    onClick: () => openEditForm(api)
                  }, t('编辑', 'Edit')),
                  !isConfirming
                    ? h('button', {
                        type: 'button',
                        style: S.btnDanger,
                        onClick: () => setConfirmDeleteId(api.id)
                      }, t('删除', 'Delete'))
                    : null
                ),

                isConfirming ? h('div', { style: S.banner('err') },
                  h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                    h('span', null, t(`确定删除「${api.name}」吗？`, `Delete "${api.name}"?`)),
                    h('div', { style: S.row },
                      h('button', {
                        type: 'button',
                        style: S.btn,
                        onClick: () => setConfirmDeleteId(null)
                      }, t('取消', 'Cancel')),
                      h('button', {
                        type: 'button',
                        style: S.btnDanger,
                        disabled: busy,
                        onClick: () => void deleteApi(api.id)
                      }, t('确认删除', 'Confirm'))
                    )
                  )
                ) : null
              );
            })
          ) : null,

          // TAB 2: CREATE / EDIT FORM
          tab === 'form' ? h('form', { style: S.card, onSubmit: saveApi },
            h('div', { style: { fontSize: '16px', fontWeight: 700 } },
              form.targetId ? t(`编辑 API：${form.targetId}`, `Edit API: ${form.targetId}`) : t('新增 API', 'Add API')),

            !form.targetId ? h('div', { style: S.field },
              h('div', { style: S.label }, t('快速模板', 'Quick templates')),
              h('div', { style: S.row },
                ...TEMPLATES.map((tpl) => h('button', {
                  key: tpl.key,
                  type: 'button',
                  style: { ...S.btn, minHeight: '38px', fontSize: '13px', padding: '6px 12px' },
                  onClick: () => setForm((prev) => ({ ...prev, ...tpl.patch }))
                }, zh ? tpl.zh : tpl.en))
              )
            ) : null,

            h('div', { style: S.grid2 },
              h('div', { style: S.field },
                h('label', { style: S.label }, t('ID（唯一标识）*', 'ID (unique) *')),
                h('input', {
                  type: 'text',
                  required: true,
                  disabled: Boolean(form.targetId),
                  value: form.id,
                  placeholder: 'my-gpt',
                  autoCapitalize: 'none',
                  autoCorrect: 'off',
                  style: S.monoInput,
                  onChange: (e) => updateField('id', e.target.value)
                }),
                h('span', { style: S.hint }, t('小写字母/数字/._-，也作为模型路由 ID', 'Lowercase [a-z0-9._-], used as model id'))
              ),
              h('div', { style: S.field },
                h('label', { style: S.label }, t('显示名称', 'Display name')),
                h('input', {
                  type: 'text',
                  value: form.name,
                  placeholder: t('我的主力 API', 'My API'),
                  style: S.input,
                  onChange: (e) => updateField('name', e.target.value)
                })
              )
            ),

            h('div', { style: S.grid2 },
              h('div', { style: S.field },
                h('label', { style: S.label }, t('协议类型', 'Protocol')),
                h('select', {
                  value: form.protocol,
                  style: S.input,
                  onChange: (e) => updateField('protocol', e.target.value)
                },
                h('option', { value: 'openai' }, 'OpenAI Compatible'),
                h('option', { value: 'anthropic' }, 'Anthropic Compatible'),
                h('option', { value: 'passthrough' }, t('通用 HTTP 透传', 'Generic HTTP Passthrough')))
              ),
              h('div', { style: S.field },
                h('label', { style: S.label }, t('默认上游模型', 'Upstream model')),
                h('input', {
                  type: 'text',
                  value: form.model,
                  placeholder: form.protocol === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4.1',
                  autoCapitalize: 'none',
                  autoCorrect: 'off',
                  style: S.monoInput,
                  onChange: (e) => updateField('model', e.target.value)
                }),
                renderPresetSelect(form.model.trim() || form.id.trim()),
                presetPickerHint()
              )
            ),

            h('div', { style: S.field },
              h('label', { style: S.label }, t('上游 Base URL *', 'Upstream Base URL *')),
              h('input', {
                type: 'url',
                required: true,
                value: form.baseUrl,
                placeholder: 'https://api.openai.com/v1',
                autoCapitalize: 'none',
                autoCorrect: 'off',
                style: S.monoInput,
                onChange: (e) => updateField('baseUrl', e.target.value)
              })
            ),

            h('div', { style: S.field },
              h('label', { style: S.label }, t('API Key（留空保留原值）', 'API Key (blank keeps current)')),
              h('input', {
                type: 'password',
                value: form.apiKey,
                placeholder: form.hasApiKey
                  ? t(`已保存：${form.apiKeyPreview}`, `Stored: ${form.apiKeyPreview}`)
                  : 'sk-...',
                autoComplete: 'off',
                style: S.monoInput,
                onChange: (e) => updateField('apiKey', e.target.value)
              }),
              form.hasApiKey ? h('label', { style: S.checkboxRow },
                h('input', {
                  type: 'checkbox',
                  checked: form.clearApiKey,
                  onChange: (e) => updateField('clearApiKey', e.target.checked)
                }),
                h('span', null, t('清除已保存的 API Key', 'Clear stored API Key'))
              ) : null
            ),

            form.protocol !== 'passthrough' ? h('div', { style: S.field },
              h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                h('label', { style: S.label }, t('上游模型列表', 'Upstream model discovery')),
                h('button', {
                  type: 'button',
                  style: { ...S.btn, minHeight: '40px', padding: '7px 14px', fontSize: '13px' },
                  disabled: discoverBusy || !form.baseUrl.trim(),
                  onClick: () => void discoverModels()
                }, discoverBusy ? t('获取中…', 'Fetching…') : t('获取模型列表', 'Fetch models'))
              ),
              discoverError ? h('div', { style: S.banner('err') }, discoverError) : null,
              Array.isArray(discoveredModels) && discoveredModels.length > 0 ? h('div', { style: S.discoverBox },
                h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                  h('span', { style: S.hint },
                    t(`共获取 ${discoveredModels.length} 个模型，匹配 ${filteredDiscovered.length} 个`,
                      `${discoveredModels.length} fetched, ${filteredDiscovered.length} shown`)),
                  h('button', {
                    type: 'button',
                    style: { ...S.btn, minHeight: '34px', padding: '4px 10px', fontSize: '12px' },
                    onClick: () => setDiscoveredModels(null)
                  }, t('收起', 'Hide'))
                ),
                h('input', {
                  type: 'search',
                  value: discoverFilter,
                  placeholder: t('搜索模型 ID 或名称…', 'Filter models…'),
                  autoCapitalize: 'none',
                  autoCorrect: 'off',
                  style: S.input,
                  onChange: (e) => setDiscoverFilter(e.target.value)
                }),
                h('div', { style: S.discoverList },
                  ...filteredDiscovered.slice(0, 80).map((m) => {
                    const isDefault = form.model === m.id;
                    const isExtra = extraModelsList.includes(m.id);
                    const meta = [
                      m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K ctx` : '',
                      m.maxTokens ? `${Math.round(m.maxTokens / 1000)}K out` : '',
                      m.supportsImages ? t('图', 'img') : '',
                      m.supportsReasoning ? t('思考', 'think') : ''
                    ].filter(Boolean).join(' · ');
                    return h('div', { key: m.id, style: S.discoverItem },
                      h('div', { style: { minWidth: 0 } },
                        h('div', { style: { fontSize: '14px', fontWeight: 600, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', overflowWrap: 'anywhere' } }, m.id),
                        meta ? h('div', { style: S.hint }, meta) : null
                      ),
                      h('div', { style: S.row },
                        h('button', {
                          type: 'button',
                          style: isDefault ? { ...S.btnPrimary, minHeight: '38px', fontSize: '13px', padding: '6px 12px' } : { ...S.btn, minHeight: '38px', fontSize: '13px', padding: '6px 12px' },
                          onClick: () => pickDefaultModel(m)
                        }, isDefault ? t('✓ 当前默认', '✓ Default') : t('设为默认', 'Set default')),
                        h('button', {
                          type: 'button',
                          style: isExtra ? { ...S.chip(true), minHeight: '38px' } : { ...S.btn, minHeight: '38px', fontSize: '13px', padding: '6px 12px' },
                          onClick: () => toggleExtraModel(m.id)
                        }, isExtra ? t('✓ 已加入额外', '✓ In extra') : t('+ 额外模型', '+ Extra'))
                      )
                    );
                  })
                )
              ) : null
            ) : null,

            form.protocol !== 'passthrough' ? h('div', { style: S.field },
              h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                h('label', { style: S.label }, t('思考强度（可多选，供 DSH/子智能体选择）', 'Reasoning efforts')),
                h('div', { style: S.row },
                  h('button', {
                    type: 'button',
                    style: { ...S.btn, minHeight: '34px', padding: '4px 9px', fontSize: '12px' },
                    onClick: () => setEffortPreset(COMMON_5_EFFORTS)
                  }, t('常用5档', 'Common 5')),
                  h('button', {
                    type: 'button',
                    style: { ...S.btn, minHeight: '34px', padding: '4px 9px', fontSize: '12px' },
                    onClick: () => setEffortPreset(ALL_6_EFFORTS)
                  }, t('全6档', 'All 6')),
                  h('button', {
                    type: 'button',
                    style: { ...S.btn, minHeight: '34px', padding: '4px 9px', fontSize: '12px' },
                    onClick: () => setEffortPreset([])
                  }, t('清空', 'Clear'))
                )
              ),
              h('div', { style: S.row },
                ...EFFORT_OPTIONS.map((opt) => {
                  const active = (form.reasoningEfforts || []).includes(opt.id);
                  return h('button', {
                    key: opt.id,
                    type: 'button',
                    style: S.chip(active),
                    onClick: () => toggleEffort(opt.id)
                  }, zh ? opt.zh : opt.en);
                })
              ),
              (form.reasoningEfforts || []).length > 0 ? h('div', { style: S.grid2 },
                h('div', { style: S.field },
                  h('label', { style: S.label }, t('默认思考强度', 'Default effort')),
                  h('select', {
                    value: form.defaultReasoningEffort,
                    style: S.input,
                    onChange: (e) => updateField('defaultReasoningEffort', e.target.value)
                  },
                  h('option', { value: '' }, t('不指定（交给上游）', 'Unset (upstream default)')),
                  ...(form.reasoningEfforts || []).map((id) => h('option', { key: id, value: id }, id)))
                ),
                h('div', { style: S.field },
                  h('label', { style: S.label }, t('思考参数格式', 'Reasoning wire format')),
                  h('select', {
                    value: form.reasoningFormat,
                    style: S.input,
                    onChange: (e) => updateField('reasoningFormat', e.target.value)
                  },
                  h('option', { value: 'auto' }, t('auto（自动适配）', 'auto')),
                  h('option', { value: 'openai-effort' }, 'openai-effort (reasoning_effort)'),
                  h('option', { value: 'deepseek-thinking' }, 'deepseek-thinking (thinking.type)'),
                  h('option', { value: 'anthropic-adaptive' }, 'anthropic-adaptive (output_config)'))
                )
              ) : null
            ) : null,

            h('div', { style: S.grid2 },
              h('div', { style: S.field },
                h('label', { style: S.label }, t('最大并发数', 'Max concurrency')),
                h('input', {
                  type: 'number',
                  min: 1,
                  max: 1000,
                  inputMode: 'numeric',
                  value: form.maxConcurrency,
                  style: S.input,
                  onChange: (e) => updateField('maxConcurrency', e.target.value)
                })
              ),
              h('div', { style: S.field },
                h('label', { style: S.label }, t('RPM（每分钟请求，0=不限）', 'RPM (0 = unlimited)')),
                h('input', {
                  type: 'number',
                  min: 0,
                  max: 100000,
                  inputMode: 'numeric',
                  value: form.rpm,
                  style: S.input,
                  onChange: (e) => updateField('rpm', e.target.value)
                })
              ),
              h('div', { style: S.field },
                h('label', { style: S.label }, t('超限策略', 'On limit')),
                h('select', {
                  value: form.onLimit,
                  style: S.input,
                  onChange: (e) => updateField('onLimit', e.target.value)
                },
                h('option', { value: 'queue' }, t('排队等待（推荐）', 'Queue & wait (default)')),
                h('option', { value: 'reject' }, t('立即返回 429', 'Reject immediately (429)')))
              )
            ),

            form.protocol !== 'passthrough' ? h('label', { style: S.checkboxRow },
              h('input', {
                type: 'checkbox',
                checked: form.exposeToDsh,
                onChange: (e) => updateField('exposeToDsh', e.target.checked)
              }),
              h('span', null, t('暴露为 DSH 模型（provider: easy-proxy）', 'Expose as DSH model (provider: easy-proxy)'))
            ) : null,

            h('details', null,
              h('summary', { style: { cursor: 'pointer', minHeight: '40px', display: 'flex', alignItems: 'center', fontWeight: 600, fontSize: '14px' } },
                t('高级设置（鉴权头 / 队列 / 多模型 / 请求头）', 'Advanced (auth header / queue / extra models / headers)')),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px' } },
                h('div', { style: S.grid2 },
                  h('div', { style: S.field },
                    h('label', { style: S.label }, t('鉴权方式', 'Auth header')),
                    h('input', {
                      type: 'text',
                      value: form.authHeader,
                      placeholder: 'auto | bearer | x-api-key | none | X-Custom',
                      style: S.monoInput,
                      onChange: (e) => updateField('authHeader', e.target.value)
                    })
                  ),
                  h('div', { style: S.field },
                    h('label', { style: S.label }, t('额外模型（逗号分隔）', 'Extra models (comma-separated)')),
                    h('input', {
                      type: 'text',
                      value: form.extraModelsText,
                      placeholder: 'gpt-4.1-mini, o4-mini',
                      style: S.monoInput,
                      onChange: (e) => updateField('extraModelsText', e.target.value)
                    }),
                    [...new Set(extraModelsList)].filter((model) => model !== (form.model.trim() || form.id.trim()))
                      .map((model) => renderPresetSelect(model, true))
                  ),
                  h('div', { style: S.field },
                    h('label', { style: S.label }, t('排队超时 (ms)', 'Queue timeout (ms)')),
                    h('input', {
                      type: 'number',
                      min: 1000,
                      inputMode: 'numeric',
                      value: form.queueTimeoutMs,
                      style: S.input,
                      onChange: (e) => updateField('queueTimeoutMs', e.target.value)
                    })
                  ),
                  h('div', { style: S.field },
                    h('label', { style: S.label }, t('最大排队长度', 'Max queue size')),
                    h('input', {
                      type: 'number',
                      min: 1,
                      inputMode: 'numeric',
                      value: form.maxQueueSize,
                      style: S.input,
                      onChange: (e) => updateField('maxQueueSize', e.target.value)
                    })
                  ),
                  h('div', { style: S.field },
                    h('label', { style: S.label }, t('请求超时 (ms)', 'Request timeout (ms)')),
                    h('input', {
                      type: 'number',
                      min: 1000,
                      inputMode: 'numeric',
                      value: form.requestTimeoutMs,
                      style: S.input,
                      onChange: (e) => updateField('requestTimeoutMs', e.target.value)
                    })
                  ),
                  h('div', { style: S.field },
                    h('label', { style: S.label }, t('上下文窗口', 'Context window')),
                    h('input', {
                      type: 'number',
                      min: 1024,
                      inputMode: 'numeric',
                      value: form.contextWindow,
                      style: S.input,
                      onChange: (e) => updateField('contextWindow', e.target.value)
                    })
                  ),
                  h('div', { style: S.field },
                    h('label', { style: S.label }, t('默认 max_tokens', 'Default max_tokens')),
                    h('input', {
                      type: 'number',
                      min: 1,
                      inputMode: 'numeric',
                      value: form.maxTokens,
                      style: S.input,
                      onChange: (e) => updateField('maxTokens', e.target.value)
                    })
                  )
                ),
                h('label', { style: S.checkboxRow },
                  h('input', {
                    type: 'checkbox',
                    checked: form.supportsImages,
                    onChange: (e) => updateField('supportsImages', e.target.checked)
                  }),
                  h('span', null, t('声明支持图片输入', 'Supports image input'))
                ),
                h('div', { style: S.field },
                  h('label', { style: S.label }, t('备注（会展示在模型说明中）', 'Notes (shown in model picker)')),
                  h('input', {
                    type: 'text',
                    value: form.notes,
                    placeholder: t('例如：免费额度，严格限制 1 并发', 'e.g. Free tier, 1 concurrency'),
                    style: S.input,
                    onChange: (e) => updateField('notes', e.target.value)
                  })
                ),
                h('div', { style: S.field },
                  h('label', { style: S.label }, t('额外请求头 JSON', 'Extra headers JSON')),
                  h('textarea', {
                    rows: 3,
                    value: form.extraHeadersText,
                    placeholder: '{"HTTP-Referer": "https://example.com"}',
                    style: { ...S.monoInput, minHeight: '88px', resize: 'vertical' },
                    onChange: (e) => updateField('extraHeadersText', e.target.value)
                  })
                )
              )
            ),

            h('div', { style: { ...S.row, marginTop: '6px' } },
              h('button', { type: 'submit', style: { ...S.btnPrimary, flex: '1 1 160px' }, disabled: busy },
                busy ? t('保存中…', 'Saving…') : t('保存 API', 'Save API')),
              h('button', {
                type: 'button',
                style: S.btn,
                onClick: () => { setForm({ ...EMPTY_FORM }); setTab('apis'); }
              }, t('取消', 'Cancel'))
            )
          ) : null,

          // TAB 3: GATEWAY & LOGS
          tab === 'gateway' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
            h('form', { style: S.card, onSubmit: saveGateway },
              h('div', { style: { fontSize: '16px', fontWeight: 700 } }, t('本地网关设置', 'Gateway Settings')),
              h('label', { style: S.checkboxRow },
                h('input', {
                  type: 'checkbox',
                  checked: gwForm.enabled,
                  onChange: (e) => setGwForm((p) => ({ ...p, enabled: e.target.checked }))
                }),
                h('span', null, t('启用本地 HTTP 网关', 'Enable local HTTP gateway'))
              ),
              h('div', { style: S.grid2 },
                h('div', { style: S.field },
                  h('label', { style: S.label }, t('监听地址', 'Bind host')),
                  h('input', {
                    type: 'text',
                    value: gwForm.host,
                    style: S.monoInput,
                    onChange: (e) => setGwForm((p) => ({ ...p, host: e.target.value }))
                  })
                ),
                h('div', { style: S.field },
                  h('label', { style: S.label }, t('端口', 'Port')),
                  h('input', {
                    type: 'number',
                    min: 0,
                    max: 65535,
                    inputMode: 'numeric',
                    value: gwForm.port,
                    style: S.input,
                    onChange: (e) => setGwForm((p) => ({ ...p, port: e.target.value }))
                  })
                )
              ),
              h('label', { style: S.checkboxRow },
                h('input', {
                  type: 'checkbox',
                  checked: gwForm.autoPort,
                  onChange: (e) => setGwForm((p) => ({ ...p, autoPort: e.target.checked }))
                }),
                h('span', null, t('端口被占用时自动顺延（+1..+9）', 'Auto-pick next free port on conflict'))
              ),
              h('label', { style: S.checkboxRow },
                h('input', {
                  type: 'checkbox',
                  checked: gwForm.autoAuthorizeSubagent,
                  onChange: (e) => setGwForm((p) => ({ ...p, autoAuthorizeSubagent: e.target.checked }))
                }),
                h('span', null, t('自动授权 EasyProxy 模型给 DSH 子智能体', 'Auto-authorize EasyProxy models for DSH subagents'))
              ),
              h('div', { style: S.field },
                h('label', { style: S.label }, t('网关访问令牌（可选）', 'Gateway token (optional)')),
                h('input', {
                  type: 'password',
                  value: gwForm.gatewayToken,
                  placeholder: configData?.gateway?.hasGatewayToken
                    ? t(`已设置：${configData.gateway.gatewayTokenPreview}`, `Set: ${configData.gateway.gatewayTokenPreview}`)
                    : t('留空表示本机无需鉴权', 'Leave blank for no auth on loopback'),
                  style: S.monoInput,
                  onChange: (e) => setGwForm((p) => ({ ...p, gatewayToken: e.target.value }))
                }),
                configData?.gateway?.hasGatewayToken ? h('label', { style: S.checkboxRow },
                  h('input', {
                    type: 'checkbox',
                    checked: gwForm.clearGatewayToken,
                    onChange: (e) => setGwForm((p) => ({ ...p, clearGatewayToken: e.target.checked }))
                  }),
                  h('span', null, t('清除网关访问令牌', 'Clear gateway token'))
                ) : null
              ),
              configData?.configPath ? h('div', { style: S.hint },
                t('配置文件：', 'Config file: ') + configData.configPath) : null,
              h('button', { type: 'submit', style: S.btnPrimary, disabled: busy },
                busy ? t('保存中…', 'Saving…') : t('保存并应用网关设置', 'Save gateway settings'))
            ),

            h('div', { style: S.card },
              h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                h('div', { style: { fontSize: '16px', fontWeight: 700 } },
                  t(`最近请求日志 (${logs.length})`, `Recent Logs (${logs.length})`)),
                h('div', { style: S.row },
                  h('label', { style: { ...S.checkboxRow, minHeight: '36px', fontSize: '13px' } },
                    h('input', {
                      type: 'checkbox',
                      checked: autoRefresh,
                      onChange: (e) => setAutoRefresh(e.target.checked)
                    }),
                    h('span', null, t('自动刷新', 'Auto'))
                  ),
                  h('button', {
                    type: 'button',
                    style: { ...S.btnDanger, minHeight: '38px', padding: '6px 12px', fontSize: '13px' },
                    disabled: busy,
                    onClick: () => void resetStats()
                  }, t('清空统计', 'Reset'))
                )
              ),
              logs.length === 0 ? h('div', { style: S.hint }, t('暂无请求记录。', 'No requests recorded yet.')) : null,
              ...logs.map((entry) => h('div', { key: entry.id, style: S.logRow },
                h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                  h('strong', null, `${entry.apiId} · ${entry.source}`),
                  h('span', {
                    style: {
                      fontWeight: 600,
                      color: entry.ok
                        ? 'var(--dsw-alias-state-success-primary, #16a34a)'
                        : 'var(--dsw-alias-state-error-primary, #ef4444)'
                    }
                  }, `${entry.status || 'ERR'} · ${entry.durationMs}ms`)
                ),
                h('div', { style: S.hint },
                  `${entry.method} ${entry.path}${entry.model ? ` [${entry.model}]` : ''}`
                  + (entry.waitedMs > 0 ? t(` · 排队 ${entry.waitedMs}ms`, ` · wait ${entry.waitedMs}ms`) : '')
                  + ` · ${String(entry.ts || '').slice(11, 19)}`),
                entry.error ? h('div', {
                  style: { color: 'var(--dsw-alias-state-error-primary, #ef4444)', marginTop: '3px' }
                }, entry.error) : null
              ))
            )
          ) : null
        )
      );
    }

    function apply(ctx) {
      ctx.effect(() => startPresetWorker(ctx));
      ctx.effect(() => {
        const disposeMain = ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'easy-proxy' }, function BoundEasyProxyPanel() {
            return h(EasyProxyPanel, { ctx });
          })
        );
        const disposeSidebar = ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({
            name: 'sidebar.panellist',
            id: 'easy-proxy',
            order: 55,
            label: () => 'EasyProxy'
          }, PanelIcon)
        );
        return () => {
          if (typeof disposeSidebar === 'function') disposeSidebar();
          if (typeof disposeMain === 'function') disposeMain();
        };
      });
    }

    const mod = { inject: ['slots'], apply };
    Object.defineProperty(mod, Symbol.toStringTag, { value: 'Module' });
    return mod;
  }
});
