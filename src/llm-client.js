/**
 * Secondary LLM client supporting:
 * 1. Independent OpenAI-compatible Chat Completions API (with full model params & retries)
 * 2. SillyTavern Connection Manager Profile (server-proxied, immune to browser CORS!)
 * 3. SillyTavern built-in generateQuietPrompt fallback
 * Includes AbortController, timeout protection, refusal detection, friendly error hints, and tolerant JSON extraction.
 */

import { diagnoseError } from './error-hints.js';

const REFUSAL_PATTERNS = [
  /I(?:'m| am) sorry,?\s+(?:but )?I (?:cannot|can't|won't)/i,
  /I cannot fulfill this request/i,
  /as an AI(?: language model)?,?\s+I (?:cannot|can't)/i,
  /抱歉[，,]?\s*我(?:无法|不能)(?:处理|生成|总结|提供|协助)/,
  /涉及(?:成人|色情|暴力|敏感)内容[，,]?\s*(?:无法|不能)/,
];

export function stripThinkBlocks(raw) {
  let text = String(raw ?? '');
  // Remove paired <think>...</think> and <thought>...</thought> blocks
  text = text.replace(/<(think|thought)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  // If an unclosed <think> precedes a JSON block, drop up to the first '{' or '['
  const openThink = text.match(/<(think|thought)\b[^>]*>/i);
  if (openThink) {
    const afterOpen = text.slice(openThink.index + openThink[0].length);
    const jsonStart = afterOpen.search(/[\[{]/);
    if (jsonStart >= 0) {
      text = text.slice(0, openThink.index) + afterOpen.slice(jsonStart);
    } else {
      text = text.slice(0, openThink.index);
    }
  }
  return text.trim();
}

export function detectPossibleRefusal(rawText) {
  const cleaned = stripThinkBlocks(rawText);
  if (!cleaned) return false;
  // If it already contains valid JSON structure markers, don't false-positive on refusal
  if (cleaned.includes('{') && cleaned.includes('}')) {
    const parsed = tryParseJsonLoose(cleaned);
    if (parsed.ok) return false;
  }
  return REFUSAL_PATTERNS.some(pattern => pattern.test(cleaned));
}

function removeTrailingCommas(jsonText) {
  return jsonText.replace(/,\s*([}\]])/g, '$1');
}

function scanBalancedJsonCandidates(text) {
  const candidates = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const open = ch;
    const close = ch === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j += 1) {
      const c = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === open) {
        depth += 1;
      } else if (c === close) {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(i, j + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

function tryParseJsonLoose(candidate) {
  const attempts = [
    candidate,
    removeTrailingCommas(candidate),
    removeTrailingCommas(candidate.replace(/[\u201C\u201D]/g, '"')),
  ];
  for (const text of attempts) {
    try {
      const data = JSON.parse(text);
      if (data !== null && typeof data === 'object') {
        return { ok: true, data };
      }
    } catch {
      // Try next repair pass
    }
  }
  return { ok: false, data: null };
}

/**
 * Tolerantly extract a JSON object or array from noisy LLM output.
 * Handles <think> blocks, markdown code fences, prose wrappers, and trailing commas.
 */
export function extractJsonFromLlmOutput(rawText) {
  const stripped = stripThinkBlocks(rawText);
  if (!stripped) {
    return { ok: false, data: null, error: 'empty_response', refusal: false };
  }

  // 1. Direct parse
  const direct = tryParseJsonLoose(stripped);
  if (direct.ok) return { ok: true, data: direct.data, error: null, refusal: false };

  // 2. Markdown code fences (prefer ```json)
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRegex.exec(stripped)) !== null) {
    const inner = match[1].trim();
    const parsed = tryParseJsonLoose(inner);
    if (parsed.ok) return { ok: true, data: parsed.data, error: null, refusal: false };
    for (const candidate of scanBalancedJsonCandidates(inner)) {
      const nested = tryParseJsonLoose(candidate);
      if (nested.ok) return { ok: true, data: nested.data, error: null, refusal: false };
    }
  }

  // 3. Balanced JSON block anywhere in text
  for (const candidate of scanBalancedJsonCandidates(stripped)) {
    const parsed = tryParseJsonLoose(candidate);
    if (parsed.ok) return { ok: true, data: parsed.data, error: null, refusal: false };
  }

  const refusal = REFUSAL_PATTERNS.some(pattern => pattern.test(stripped));
  return {
    ok: false,
    data: null,
    error: refusal ? 'model_refusal' : 'json_parse_failed',
    refusal,
  };
}

export function normalizeOpenAiEndpoint(baseUrl, pathSuffix = '/chat/completions') {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.endsWith(pathSuffix)) return trimmed;
  if (trimmed.endsWith('/v1')) return `${trimmed}${pathSuffix}`;
  // If user pasted full endpoint ending in /completions or /embeddings or /rerank, keep as-is
  if (/\/(chat\/completions|embeddings|rerank)$/i.test(trimmed)) return trimmed;
  return `${trimmed}/v1${pathSuffix}`;
}

export function isSecondaryLlmConfigured(settings, _secrets) {
  if (settings?.llmMode === 'st_quiet') return true;
  if (settings?.llmMode === 'tavern_profile') {
    return Boolean(settings?.tavernProfileId?.trim());
  }
  return Boolean(settings?.llmBaseUrl?.trim() && settings?.llmModel?.trim());
}

/**
 * List available SillyTavern Connection Manager profiles (when present in host).
 */
export function listTavernConnectionProfiles(context = null) {
  try {
    const profiles = context?.extensionSettings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) return [];
    return profiles
      .filter(p => p && typeof p === 'object' && (p.id || p.name))
      .map(p => ({
        id: String(p.id || p.name),
        name: String(p.name || p.id),
        api: String(p.api || ''),
        model: String(p.model || ''),
      }));
  } catch {
    return [];
  }
}

export function resolveEffectiveApiKey(settings, secrets) {
  if (settings?.activeApiPresetId && secrets?.presetKeys?.[settings.activeApiPresetId]) {
    return secrets.presetKeys[settings.activeApiPresetId];
  }
  return secrets?.llmApiKey || '';
}

export function isLikelyCorsOrNetworkError(error) {
  const msg = String(error?.message || error || '');
  return /failed to fetch|networkerror|load failed|cors|access-control-allow-origin/i.test(msg)
    || (error instanceof TypeError && /fetch|network/i.test(msg));
}

export function formatFriendlyNetworkError(error, targetLabel = '副 API') {
  if (isLikelyCorsOrNetworkError(error)) {
    return `连接${targetLabel}失败（Failed to fetch）：该中转站可能未开放浏览器 CORS 跨域允许，请更换支持 CORS 的中转地址，或切到「沿用酒馆静默连接」。`;
  }
  return error?.message || String(error);
}

/**
 * Low-level secondary LLM text call with timeout, retry, Tavern Connection Manager support, and AbortController.
 */
export async function callSecondaryLlmText({
  settings,
  secrets,
  context = null,
  messages,
  timeoutMs = null,
  externalSignal = null,
  temperature = null,
  maxTokens = null,
  retries = null,
  fetchImpl = null,
}) {
  const effectiveTimeout = timeoutMs ?? ((settings?.llmTimeoutSec || 90) * 1000);
  const effectiveTemp = temperature !== null && temperature !== undefined ? temperature : (settings?.llmTemperature ?? 0.2);
  const effectiveMaxTokens = maxTokens !== null && maxTokens !== undefined ? maxTokens : (settings?.llmMaxTokens ?? 1600);
  const maxRetries = Math.max(0, Math.min(3, retries !== null && retries !== undefined ? retries : (settings?.llmRetries ?? 1)));

  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (externalSignal?.aborted) {
      const err = Object.assign(new Error('请求已手动取消'), { code: 'aborted' });
      err.hint = diagnoseError(err, 'aborted');
      throw err;
    }

    try {
      return await singleLlmAttempt({
        settings,
        secrets,
        context,
        messages,
        effectiveTimeout,
        externalSignal,
        effectiveTemp,
        effectiveMaxTokens,
        fetchImpl,
      });
    } catch (error) {
      lastError = error;
      if (!error.hint) error.hint = diagnoseError(error, error.code);
      const retryable = error.code === 'timeout'
        || (error.code === 'http_error' && (error.status === 429 || (error.status >= 500 && error.status <= 599)));
      if (!retryable || attempt >= maxRetries || externalSignal?.aborted) {
        throw error;
      }
      await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function singleLlmAttempt({
  settings,
  secrets,
  context,
  messages,
  effectiveTimeout,
  externalSignal,
  effectiveTemp,
  effectiveMaxTokens,
  fetchImpl,
}) {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort(externalSignal?.reason || new Error('aborted'));
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw Object.assign(new Error('请求已手动取消'), { code: 'aborted' });
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('timeout'));
  }, effectiveTimeout);

  try {
    if (settings?.llmMode === 'tavern_profile') {
      const profileId = String(settings?.tavernProfileId || '').trim();
      if (!profileId) {
        throw Object.assign(new Error('尚未选择酒馆连接预设'), { code: 'not_configured' });
      }
      const cmService = context?.ConnectionManagerRequestService || globalThis.SillyTavern?.getContext?.()?.ConnectionManagerRequestService;
      if (typeof cmService?.sendRequest !== 'function') {
        throw Object.assign(
          new Error('当前酒馆版本或扩展未提供 ConnectionManagerRequestService，请改用独立副 API 或「借用酒馆当前模型」'),
          { code: 'not_configured' }
        );
      }
      const result = await cmService.sendRequest(
        profileId,
        messages,
        effectiveMaxTokens,
        { stream: false, signal: controller.signal },
        { temperature: effectiveTemp }
      );
      if (controller.signal.aborted) {
        throw Object.assign(new Error(timedOut ? '副脑请求超时' : '副脑请求已取消'), { code: timedOut ? 'timeout' : 'aborted' });
      }
      const content = typeof result === 'string'
        ? result
        : (result?.content ?? result?.choices?.[0]?.message?.content ?? '');
      return String(content ?? '');
    }

    if (settings?.llmMode === 'st_quiet') {
      const quietFn = context?.generateQuietPrompt;
      if (typeof quietFn !== 'function') {
        throw Object.assign(new Error('当前 SillyTavern 上下文不支持 generateQuietPrompt'), { code: 'not_configured' });
      }
      const combinedPrompt = messages
        .map(m => `[${String(m.role || 'user').toUpperCase()}]\n${m.content}`)
        .join('\n\n');
      const quietResult = await quietFn({ quietPrompt: combinedPrompt, skipWIAN: true });
      if (controller.signal.aborted) {
        throw Object.assign(new Error(timedOut ? '副脑请求超时' : '副脑请求已取消'), { code: timedOut ? 'timeout' : 'aborted' });
      }
      return String(quietResult ?? '');
    }

    const endpoint = normalizeOpenAiEndpoint(settings?.llmBaseUrl, '/chat/completions');
    const model = String(settings?.llmModel || '').trim();
    if (!endpoint || !model) {
      throw Object.assign(new Error('独立副 API 尚未配置 Base URL 或模型名称'), { code: 'not_configured' });
    }

    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== 'function') {
      throw Object.assign(new Error('当前运行环境缺少 fetch 接口'), { code: 'fetch_unavailable' });
    }

    const headers = { 'Content-Type': 'application/json' };
    const apiKey = resolveEffectiveApiKey(settings, secrets);
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const resp = await doFetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages,
        temperature: effectiveTemp,
        max_tokens: effectiveMaxTokens,
        stream: false,
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw Object.assign(new Error(`副 API HTTP ${resp.status}: ${errText.slice(0, 180)}`), {
        code: 'http_error',
        status: resp.status,
      });
    }

    const payload = await resp.json();
    const content = payload?.choices?.[0]?.message?.content
      ?? payload?.choices?.[0]?.text
      ?? '';
    return String(content ?? '');
  } catch (error) {
    if (error?.code) throw error;
    if (controller.signal.aborted) {
      throw Object.assign(new Error(timedOut ? '副脑请求超时' : '副脑请求已取消'), {
        code: timedOut ? 'timeout' : 'aborted',
      });
    }
    const isCors = isLikelyCorsOrNetworkError(error);
    throw Object.assign(new Error(formatFriendlyNetworkError(error, '副 API')), {
      code: isCors ? 'cors_or_network_error' : 'network_error',
    });
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Call secondary LLM and parse JSON with at most 1 automatic JSON-format repair retry.
 */
export async function callSecondaryLlmJson(params) {
  const {
    messages,
    validate = null,
    retryOnParseFail = true,
    ...rest
  } = params;

  const firstRaw = await callSecondaryLlmText({ ...rest, messages });
  const firstParsed = extractJsonFromLlmOutput(firstRaw);
  if (firstParsed.ok && (!validate || validate(firstParsed.data))) {
    return { data: firstParsed.data, raw: firstRaw, retried: false };
  }

  if (firstParsed.refusal) {
    throw Object.assign(new Error('副脑返回疑似拒答内容，未输出有效 JSON（待整理楼层已保留）'), {
      code: 'model_refusal',
      rawSnippet: stripThinkBlocks(firstRaw).slice(0, 160),
    });
  }

  if (!retryOnParseFail) {
    throw Object.assign(new Error('副脑返回的 JSON 格式不合法'), {
      code: 'json_parse_failed',
      rawSnippet: stripThinkBlocks(firstRaw).slice(0, 160),
    });
  }

  // One automatic format-repair retry
  const repairMessages = [
    ...messages,
    { role: 'assistant', content: stripThinkBlocks(firstRaw).slice(0, 1200) || '(empty)' },
    {
      role: 'user',
      content: '你上一次的回复不是合法或结构完整的 JSON。请立刻只输出一个严格合法的 JSON 对象，不要包含 Markdown 代码围栏或任何多余解释文字。',
    },
  ];

  const secondRaw = await callSecondaryLlmText({ ...rest, messages: repairMessages, temperature: 0.1 });
  const secondParsed = extractJsonFromLlmOutput(secondRaw);
  if (secondParsed.ok && (!validate || validate(secondParsed.data))) {
    return { data: secondParsed.data, raw: secondRaw, retried: true };
  }

  throw Object.assign(
    new Error(secondParsed.refusal ? '副脑重试仍拒答，待整理楼层已保留' : '副脑连续两次未输出有效 JSON，待整理楼层已保留'),
    {
      code: secondParsed.refusal ? 'model_refusal' : 'json_parse_failed',
      rawSnippet: stripThinkBlocks(secondRaw).slice(0, 160),
    }
  );
}

/**
 * Fetch available model IDs from an OpenAI-compatible /v1/models endpoint.
 */
export async function fetchAvailableModels({
  baseUrl,
  apiKey = '',
  timeoutMs = 15000,
  fetchImpl = null,
}) {
  const cleanedBase = String(baseUrl || '').trim().replace(/\/chat\/completions\/?$/i, '').replace(/\/+$/, '');
  if (!cleanedBase) {
    return { ok: false, models: [], error: '请先填写副接口网址（Base URL）。' };
  }
  const endpoint = cleanedBase.endsWith('/models')
    ? cleanedBase
    : cleanedBase.endsWith('/v1')
      ? `${cleanedBase}/models`
      : `${cleanedBase}/v1/models`;

  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, models: [], error: '当前运行环境不支持网络请求。' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const resp = await doFetch(endpoint, { method: 'GET', headers, signal: controller.signal });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      return { ok: false, models: [], error: `拉取失败（HTTP ${resp.status}）：${txt.slice(0, 120) || '请检查地址或密钥'}` };
    }
    const payload = await resp.json();
    const rawList = Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload?.models) ? payload.models : []);
    const models = [...new Set(
      rawList
        .map(item => (typeof item === 'string' ? item : (item?.id || item?.name || '')))
        .map(id => String(id || '').trim())
        .filter(Boolean)
    )].sort();
    if (models.length === 0) {
      return { ok: false, models: [], error: '接口返回成功，但未解析到可用模型列表，请手动输入模型名。' };
    }
    return { ok: true, models, error: null };
  } catch (error) {
    if (controller.signal.aborted) {
      return { ok: false, models: [], error: '拉取模型列表超时，请检查网络或中转站状态。' };
    }
    return { ok: false, models: [], error: formatFriendlyNetworkError(error, '副接口') };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lightweight connection probe for secondary LLM configuration.
 */
export async function testSecondaryLlmConnection({
  settings,
  secrets,
  context = null,
  fetchImpl = null,
}) {
  const startedAt = Date.now();
  try {
    const reply = await callSecondaryLlmText({
      settings,
      secrets,
      context,
      messages: [
        { role: 'system', content: '只回复 OK 两个字母。' },
        { role: 'user', content: 'ping' },
      ],
      timeoutMs: 20000,
      temperature: 0,
      maxTokens: 16,
      fetchImpl,
    });
    return {
      ok: true,
      elapsedMs: Date.now() - startedAt,
      sample: stripThinkBlocks(reply).slice(0, 40) || 'OK',
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      elapsedMs: Date.now() - startedAt,
      sample: '',
      error: error?.message || String(error),
    };
  }
}
