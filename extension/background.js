/** Service worker — điều phối job lồng tiếng */
importScripts('lib/config.js', 'lib/vtt.js', 'lib/plan.js');

const PLAN_VERSION = DUB.config.planVersion;

const DEFAULT_SETTINGS = {
  backendMode: 'server',
  timeoutMs: 120000,

  localBaseUrl: 'http://127.0.0.1:18765/v1',
  localToken: '',
  llmMode: 'disabled',
  llmBaseUrl: '',
  llmApiKey: '',
  localTranslationModel: '',
  localTtsModel: 'korvatts',
  localVoice: 'khanh_vy',
  supportedSites: { coursera: true, youtube: true },

  viSyllablesPerSec: 3.3,
  voiceSpeechRates: {},
  fastTranslation: false,

  planVersion: PLAN_VERSION,
};


/** Phải khớp PROTOCOL_VERSION trong content/content.js: tải lại extension không thay content script của tab đang mở. */
const PROTOCOL_VERSION = 3;

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const TRANSLATE_MAX_TOKENS = 8192;
const TRANSLATE_CHUNK_SIZE = 25;
const TRANSLATE_CHUNK_INPUT_CHARS = 12000;
const TRANSLATE_CHUNK_OUTPUT_TOKENS = 6300;
const TRANSLATE_CONCURRENCY = 3;
const TTS_MAX_SEGMENT_CHARS = 2000;
const TTS_MAX_AUDIO_BYTES = 32 * 1024 * 1024;
// Gateway KorvaTTS chạy một model dưới tts_lock; nhiều request song song chỉ xếp hàng,
// làm các cửa sổ sau đến trễ hơn cả phát audio. Giữ một request TTS đang bay.
const TTS_CONCURRENCY = 1;
const TTS_BASE_SPEED = 1.05;
const TTS_MAX_SPEED = 1.32;
let apiCooldownUntil = 0;

/** Log vào console của service worker */
function log(...args) { console.log('[dub]', new Date().toISOString(), ...args); }

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal) {
      signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    }
  });
}

const JSON_ROW_OVERHEAD_TOKENS = 25;
const PROMPT_TAIL_TOKENS = 200;

/** Trần cho bước DỊCH, ước lượng theo kích thước nội dung thực. */
function outputTokenBudget(rows, floor = 600, maxTokens = TRANSLATE_MAX_TOKENS) {
  const characters = rows.reduce((sum, row) => sum + String(row.en || '').length, 0);
  const estimate = Math.ceil(characters / 2) + rows.length * JSON_ROW_OVERHEAD_TOKENS + PROMPT_TAIL_TOKENS;
  return Math.min(maxTokens, Math.max(floor, estimate));
}

/** Trần cho các bước VIẾT LẠI */
function reviewTokenBudget(rows, floor = 800, maxTokens = TRANSLATE_MAX_TOKENS) {
  const characters = rows.reduce((sum, row) => sum + String(row.vi || row.en || '').length, 0);
  const estimate = Math.ceil(characters / 2) + rows.length * JSON_ROW_OVERHEAD_TOKENS + PROMPT_TAIL_TOKENS;
  return Math.min(maxTokens, Math.max(floor, estimate));
}

function localLlmTokenLimit() {
  return TRANSLATE_MAX_TOKENS;
}

function translationChunkPolicy() {
  return {
    maxSegments: TRANSLATE_CHUNK_SIZE,
    maxInputChars: TRANSLATE_CHUNK_INPUT_CHARS,
    maxOutputTokens: TRANSLATE_CHUNK_OUTPUT_TOKENS,
  };
}

function retryDelayMs(response, rawBody, fallbackMs) {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(fallbackMs, seconds * 1000 + 500);
    const timestamp = Date.parse(retryAfter);
    if (Number.isFinite(timestamp)) return Math.max(fallbackMs, timestamp - Date.now() + 500);
  }
  const match = String(rawBody).match(/(?:try again|retry) in\s+([\d.]+)\s*(ms|s)|retryDelay["\s:]+["']?([\d.]+)s/i);
  if (!match) return fallbackMs;
  const amount = Number(match[1] || match[3]);
  const unit = match[2] || 's';
  return Math.max(fallbackMs, amount * (unit.toLowerCase() === 'ms' ? 1 : 1000) + 500);
}

async function waitForApiCooldown(signal) {
  const remaining = apiCooldownUntil - Date.now();
  if (remaining > 0) await sleep(remaining, signal);
}

async function loadSettings() {
  const stored = await chrome.storage.local.get('settings');
  const settings = {
    ...DEFAULT_SETTINGS,
    ...(stored.settings || {}),
    supportedSites: {
      ...DEFAULT_SETTINGS.supportedSites,
      ...((stored.settings && stored.settings.supportedSites) || {}),
    },
  };
  let changed = false;
  if (settings.localBaseUrl === 'http://127.0.0.1:8765/v1') {
    settings.localBaseUrl = DEFAULT_SETTINGS.localBaseUrl;
    changed = true;
  }
  if (settings.planVersion !== DEFAULT_SETTINGS.planVersion) {
    settings.planVersion = DEFAULT_SETTINGS.planVersion;
    settings.viSyllablesPerSec = DEFAULT_SETTINGS.viSyllablesPerSec;
    delete settings.model;
    delete settings.reviewModel;
    delete settings.sendSystemRole;
    changed = true;
  }
  if (settings.localTtsMigrationVersion !== 3) {
    if (!stored.settings?.localTtsModel
      || ['zerotts-onnx', 'vieneu-v3-turbo', 'vieneu-v3-nano'].includes(stored.settings.localTtsModel)) {
      settings.localTtsModel = DEFAULT_SETTINGS.localTtsModel;
    }
    if (!stored.settings?.localVoice
      || ['huuduc', 'maichi', 'minh', 'Mai Anh', 'Adam', 'Minh Quân'].includes(stored.settings.localVoice)) {
      settings.localVoice = DEFAULT_SETTINGS.localVoice;
    }
    settings.localTtsMigrationVersion = 3;
    changed = true;
  }
  for (const key of ['apiBaseUrl', 'apiKey', 'translationModel', 'ttsModel', 'voice', 'ttsSpeed',
    'geminiApiKey', 'ttsApiKey', 'ttsApiUrl', 'serverUrl', 'serverApiKey', 'ttsModelMigrationVersion']) {
    if (Object.hasOwn(settings, key)) {
      delete settings[key];
      changed = true;
    }
  }
  // 30s từng là mặc định; batch dịch hiện có thể cần lâu hơn.
  if (settings.timeoutMs === 30000) {
    settings.timeoutMs = DEFAULT_SETTINGS.timeoutMs;
    changed = true;
  }
  const rawVoiceRates = settings.voiceSpeechRates;
  const safeVoiceRates = rawVoiceRates && typeof rawVoiceRates === 'object' && !Array.isArray(rawVoiceRates)
    ? Object.fromEntries(Object.entries(rawVoiceRates).filter(([key, value]) =>
      key.length <= 512 && Number.isFinite(Number(value)) && Number(value) >= 2 && Number(value) <= 6))
    : {};
  if (JSON.stringify(rawVoiceRates || {}) !== JSON.stringify(safeVoiceRates)) {
    settings.voiceSpeechRates = safeVoiceRates;
    changed = true;
  }
  if (changed) await chrome.storage.local.set({ settings });
  return settings;
}

/** Rút gọn lỗi API về thông báo đủ ngắn cho UI. */
function buildErrorDetail(status, rawBody) {
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed && parsed.error && parsed.error.message) return `HTTP ${status}: ${parsed.error.message}`;
    if (parsed && typeof parsed.detail === 'string') return `HTTP ${status}: ${parsed.detail}`;
  } catch (e) { /* không phải JSON, dùng nguyên văn */ }
  const trimmed = rawBody.trim();
  return trimmed ? `HTTP ${status}: ${trimmed.slice(0, 300)}` : `HTTP ${status}`;
}

function logApiTest(level, message, data = {}) {
  const logger = console[level] || console.log;
  const fields = [];
  if (typeof data.model === 'string' && data.model) fields.push(`model=${data.model}`);
  if (Number.isInteger(data.attempt)) fields.push(`attempt=${data.attempt}`);
  if (Number.isInteger(data.status)) fields.push(`status=${data.status}`);
  const suffix = fields.length ? ` (${fields.join(', ')})` : '';
  logger(`[dub] API test ${message}${suffix}`);
}

function responsePreview(raw) {
  return String(raw).slice(0, 4000);
}

function responseFinishReason(payload) {
  const choice = payload && payload.choices && payload.choices[0];
  return choice && choice.finish_reason ? choice.finish_reason : '';
}

function responseText(payload) {
  const content = payload && payload.choices && payload.choices[0]
    && payload.choices[0].message && payload.choices[0].message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((part) => part && typeof part.text === 'string')
      .map((part) => part.text).join('');
  }
  return '';
}

function normalizeProviderBaseUrl(value, mode) {
  let url;
  try { url = new URL(String(value || '')); } catch { throw new Error('Base URL không hợp lệ'); }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Base URL không được chứa credential, query hoặc fragment');
  }
  if (mode === 'local') {
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.pathname.replace(/\/+$/, '') !== '/v1') {
      throw new Error('Local server chỉ được dùng http://127.0.0.1:<port>/v1');
    }
  } else if (url.protocol !== 'https:'
    && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error('Server URL cần HTTPS (HTTP chỉ được phép với loopback)');
  }
  return url.href.replace(/\/+$/, '');
}

function normalizeLlmEndpoint(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { throw new Error('LLM Base URL không hợp lệ'); }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('LLM Base URL không được chứa credential, query hoặc fragment');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('LLM Base URL cần HTTPS (HTTP chỉ được phép với loopback)');
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith('/chat/completions')) {
    if (!pathname || pathname === '/') pathname = '/v1';
    pathname += '/chat/completions';
  }
  return `${url.origin}${pathname}`;
}

function resolveProviderConfig(settings, service = 'llm') {
  const local = service === 'tts';
  const mode = local ? 'local' : 'api';
  return {
    mode,
    baseUrl: normalizeProviderBaseUrl(
      settings.localBaseUrl || DEFAULT_SETTINGS.localBaseUrl,
      mode,
    ),
    token: String(settings.localToken || ''),
    llmMode: local ? 'disabled' : String(settings.llmMode || (settings.llmBaseUrl ? 'openai-compatible' : 'disabled')),
    llmEndpoint: !local && settings.llmMode !== 'disabled' && settings.llmBaseUrl
      ? normalizeLlmEndpoint(settings.llmBaseUrl) : '',
    llmApiKey: local ? '' : String(settings.llmApiKey || ''),
    translationModel: String(settings.localTranslationModel || DEFAULT_SETTINGS.localTranslationModel),
    ttsModel: String(settings.localTtsModel || DEFAULT_SETTINGS.localTtsModel),
    voice: String(settings.localVoice || DEFAULT_SETTINGS.localVoice),
    timeoutMs: Number(settings.timeoutMs || DEFAULT_SETTINGS.timeoutMs),
  };
}

function voiceSpeechRateKey(provider) {
  return JSON.stringify([provider.baseUrl, provider.ttsModel, provider.voice]);
}

function effectiveVoiceSpeechRate(settings, provider) {
  const saved = Number(settings.voiceSpeechRates?.[voiceSpeechRateKey(provider)]);
  return Number.isFinite(saved) && saved >= 2 && saved <= 6
    ? saved
    : Number(settings.viSyllablesPerSec) || DUB.plan.DEFAULT_RATE;
}

async function saveVoiceSpeechCalibration(provider, syllables, durationSec) {
  if (!Number.isFinite(syllables) || syllables < 20
    || !Number.isFinite(durationSec) || durationSec < 5) return null;
  const measured = syllables / durationSec;
  if (measured < 2 || measured > 6) return null;
  const stored = await chrome.storage.local.get('settings');
  const currentSettings = stored.settings || {};
  const rates = currentSettings.voiceSpeechRates && typeof currentSettings.voiceSpeechRates === 'object'
    && !Array.isArray(currentSettings.voiceSpeechRates)
    ? { ...currentSettings.voiceSpeechRates } : {};
  const key = voiceSpeechRateKey(provider);
  const oldRate = Number(rates[key]);
  const current = Number.isFinite(oldRate) && oldRate >= 2 && oldRate <= 6
    ? oldRate
    : Number(currentSettings.viSyllablesPerSec) || DUB.plan.DEFAULT_RATE;
  const next = DUB.plan.nextCalibratedRate(current, measured);
  if (Math.abs(next - current) < 0.05) return { current, next, measured };
  rates[key] = next;
  const rateKeys = Object.keys(rates);
  while (rateKeys.length > 64) delete rates[rateKeys.shift()];
  await chrome.storage.local.set({ settings: { ...currentSettings, voiceSpeechRates: rates } });
  return { current, next, measured };
}

function audioDurationFromWav(buffer) {
  if (!buffer || typeof buffer.byteLength !== 'number' || buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const ascii = (offset, length) => String.fromCharCode(...new Uint8Array(buffer, offset, length));
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') return null;
  let byteRate = 0;
  let dataBytes = 0;
  for (let offset = 12; offset + 8 <= buffer.byteLength;) {
    const chunkId = ascii(offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const dataOffset = offset + 8;
    if (chunkSize > buffer.byteLength - dataOffset) break;
    if (chunkId === 'fmt ' && chunkSize >= 12) byteRate = view.getUint32(dataOffset + 8, true);
    if (chunkId === 'data') dataBytes = chunkSize;
    if (byteRate > 0 && dataBytes > 0) return dataBytes / byteRate;
    offset = dataOffset + chunkSize + (chunkSize & 1);
  }
  return null;
}

function computeAdaptiveTtsSpeed(syllables, usableSlotSec, speechRate) {
  if (!Number.isFinite(usableSlotSec) || usableSlotSec <= 0
    || !Number.isFinite(syllables) || syllables <= 0) return TTS_BASE_SPEED;
  const rate = Number(speechRate) || DUB.plan.DEFAULT_RATE;
  const expectedSec = syllables / rate;
  if (expectedSec <= usableSlotSec * 1.02) return TTS_BASE_SPEED;
  const raw = TTS_BASE_SPEED * (expectedSec / usableSlotSec);
  return Math.min(TTS_MAX_SPEED, Math.max(TTS_BASE_SPEED, Math.round(raw * 100) / 100));
}

function traceHeadersFrom(trace) {
  if (!trace || typeof trace !== 'object') return {};
  const headers = {};
  if (trace.jobId) headers['X-SynthDub-Job-ID'] = String(trace.jobId);
  if (trace.stage) headers['X-SynthDub-Stage'] = String(trace.stage);
  if (trace.segmentId !== undefined && trace.segmentId !== null && trace.segmentId !== '') {
    headers['X-SynthDub-Segment-ID'] = String(trace.segmentId);
  }
  if (Number.isFinite(trace.slotSec) && trace.slotSec > 0) {
    headers['X-SynthDub-Slot-Sec'] = Number(trace.slotSec).toFixed(3);
  }
  return headers;
}

function sendServiceLogEvents(settings, events) {
  if (!Array.isArray(events) || !events.length) return Promise.resolve();
  try {
    const provider = resolveProviderConfig(settings, 'tts');
    if (!provider.token) return Promise.resolve();
    const origin = new URL(provider.baseUrl).origin;
    const payload = events.slice(0, 50);
    return fetch(`${origin}/logs/events`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${provider.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ events: payload }),
      cache: 'no-store',
    }).then(() => {}).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

let gatewayRequestSequence = 0;

/** Attach a request ID so the gateway can stop an upstream inference when this fetch aborts. */
async function fetchGatewayRequest(url, options) {
  const requestId = `sd-${Date.now().toString(36)}-${(++gatewayRequestSequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const headers = { ...(options.headers || {}), 'X-SynthDub-Request-ID': requestId };
  const authorization = headers.Authorization || headers.authorization || '';
  const signal = options.signal;
  let cancelPromise = null;
  const sendCancel = () => {
    if (cancelPromise) return cancelPromise;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    cancelPromise = fetch(`${new URL(url).origin}/cancel`, {
      method: 'POST',
      headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: requestId }),
      cache: 'no-store',
      signal: controller.signal,
    }).catch(() => {}).finally(() => clearTimeout(timer));
    return cancelPromise;
  };
  const onAbort = () => { void sendCancel(); };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...options, headers });
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (signal && signal.aborted && cancelPromise) await cancelPromise;
  }
}

async function chatComplete(settings, systemPrompt, userPrompt, maxTokens = TRANSLATE_MAX_TOKENS, options = {}) {
  const provider = resolveProviderConfig(settings);
  if (!provider.token) throw new Error('Chưa nhập pairing token của server trong Cài đặt');
  if (provider.llmMode !== 'openai-compatible') throw new Error('LLM đang tắt hoặc chưa được cấu hình trong Cài đặt');
  if (!provider.llmEndpoint) throw new Error('Chưa nhập LLM API Base URL trong Cài đặt');
  if (!/^[A-Za-z0-9._:/+-]{1,120}$/.test(provider.translationModel)) {
    throw new Error('Chưa nhập Model ID hợp lệ trong Cài đặt');
  }
  const url = `${provider.baseUrl}/chat/completions`;
  const model = provider.translationModel;
  // Keep prompts provider-neutral so custom OpenAI-compatible models can be swapped without hidden model-specific flags.
  const effectiveSystemPrompt = systemPrompt;
  const body = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: effectiveSystemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.2,
    max_tokens: maxTokens,
  });

  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (settings.shouldContinue && !settings.shouldContinue()) throw new Error('Job đã huỷ vì tab đã đóng');
    if (provider.mode === 'api') await waitForApiCooldown(settings.jobSignal);
    if ((settings.jobSignal && settings.jobSignal.aborted)
        || (settings.shouldContinue && !settings.shouldContinue())) throw new Error('Job đã huỷ vì tab/video đã rời');
    const controller = new AbortController();
    const onJobAbort = () => controller.abort();
    if (settings.jobSignal) {
      if (settings.jobSignal.aborted) controller.abort();
      else settings.jobSignal.addEventListener('abort', onJobAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), settings.timeoutMs || DEFAULT_SETTINGS.timeoutMs);
    let res;
    try {
      res = await fetchGatewayRequest(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.token}`,
          'X-SynthDub-LLM-Endpoint': provider.llmEndpoint,
          ...(provider.llmApiKey ? { 'X-SynthDub-LLM-Key': provider.llmApiKey } : {}),
          ...traceHeadersFrom(options.trace),
          'Content-Type': 'application/json',
        },
        body,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if (settings.jobSignal) settings.jobSignal.removeEventListener('abort', onJobAbort);
      if ((settings.jobSignal && settings.jobSignal.aborted)
          || (settings.shouldContinue && !settings.shouldContinue())) {
        throw new Error('Job đã huỷ vì tab/video đã rời');
      }
      const source = 'server gateway LLM';
      const detail = error && error.name === 'AbortError'
        ? `Hết thời gian chờ ${source} (timeout)`
        : `Lỗi mạng khi gọi ${source}: ` + (error && error.message ? error.message : String(error));
      if (options.debugLabel) logApiTest('error', 'network failure', { model, attempt, error: detail });
      throw new Error(detail);
    }
    clearTimeout(timer);
    if (settings.jobSignal) settings.jobSignal.removeEventListener('abort', onJobAbort);

    if (res.ok) {
      const raw = await res.text();
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        if (options.debugLabel) logApiTest('error', 'non-JSON response', {
          model, attempt, status: res.status, response: responsePreview(raw),
        });
        throw new Error('Phản hồi LLM server không phải JSON: ' + raw.slice(0, 200));
      }
      if (payload.error && payload.error.message) {
        if (options.debugLabel) logApiTest('error', 'error payload', { model, attempt, status: res.status });
        throw new Error(`LLM server báo lỗi: ` + payload.error.message);
      }
      const finishReason = responseFinishReason(payload);
      if (finishReason === 'length') {
        const error = /** @type {Error & { code?: string }} */ (
          new Error(`LLM server cắt phản hồi ở trần ${maxTokens} token`)
        );
        error.code = 'LLM_MAX_TOKENS';
        throw error;
      }
      const content = responseText(payload);
      if (!content) throw new Error('LLM server trả về rỗng (thiếu choices[0].message.content)');
      if (options.debugLabel) logApiTest('log', 'completed', { model, attempt });
      return content;
    }

    const errBody = await res.text().catch(() => '');
    const detail = buildErrorDetail(res.status, errBody);
    lastErr = new Error(detail);
    if (options.debugLabel) logApiTest('error', 'HTTP failure', {
      model, attempt, status: res.status, response: responsePreview(errBody),
    });
    if (res.status === 401 || res.status === 403) throw new Error('Pairing token server không hợp lệ — ' + detail);
    if (!RETRYABLE_STATUSES.has(res.status) || attempt === MAX_ATTEMPTS) throw lastErr;
    const fallbackMs = 1000 * 2 ** (attempt - 1) + Math.round(Math.random() * 400);
    const delayMs = retryDelayMs(res, errBody, fallbackMs);
    if (res.status === 429) apiCooldownUntil = Math.max(apiCooldownUntil, Date.now() + delayMs);
    const label = res.status === 429 ? 'API dịch chạm rate limit' : 'API dịch lỗi tạm thời';
    console.warn(`[dub] ${label} (lần ${attempt}/${MAX_ATTEMPTS}): ${detail} — chờ ${(delayMs / 1000).toFixed(1)}s`);
    await sleep(delayMs, settings.jobSignal);
  }
  throw lastErr || new Error('Gọi API dịch thất bại không rõ lý do');
}

async function testLlmApi(settings) {
  const config = { ...settings, timeoutMs: settings.timeoutMs || 15000, shouldContinue: null };
  try {
    const content = await chatComplete(
      config,
      'Return only a JSON object with the exact shape {"ok":true}.',
      'Check API connectivity.',
      32,
      { debugLabel: 'manual' },
    );
    const parsed = DUB.plan.extractJson(content);
    if (!parsed || parsed.ok !== true) throw new Error('LLM không trả JSON kiểm tra hợp lệ');
    return resolveProviderConfig(config).translationModel;
  } catch (error) {
    logApiTest('error', 'failed', {
      model: resolveProviderConfig(config).translationModel, error: error && error.message ? error.message : String(error),
    });
    throw error;
  }
}

async function checkLocalServer(settings, jobSignal) {
  const provider = resolveProviderConfig({ ...settings, backendMode: 'local' });
  if (!provider.token) throw new Error('Chưa nhập pairing token của local runtime');
  const rootUrl = provider.baseUrl.slice(0, -3);
  const headers = { Authorization: `Bearer ${provider.token}` };
  const fetchJson = async (url, label) => {
    const controller = new AbortController();
    const onJobAbort = () => controller.abort();
    if (jobSignal) {
      if (jobSignal.aborted) controller.abort();
      else jobSignal.addEventListener('abort', onJobAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch(url, { headers, signal: controller.signal });
      const raw = await response.text();
      if (!response.ok) throw new Error(`${label}: ${buildErrorDetail(response.status, raw)}`);
      try { return JSON.parse(raw); } catch { throw new Error(`${label}: phản hồi không phải JSON`); }
    } catch (error) {
      if (jobSignal && jobSignal.aborted) throw new Error('Job đã huỷ vì tab/video đã rời');
      if (error && error.name === 'AbortError') throw new Error(`${label}: hết thời gian chờ`);
      throw error;
    } finally {
      clearTimeout(timer);
      if (jobSignal) jobSignal.removeEventListener('abort', onJobAbort);
    }
  };
  const [health, modelPayload] = await Promise.all([
    fetchJson(`${rootUrl}/health`, 'Health check'),
    fetchJson(`${provider.baseUrl}/models`, 'Đọc danh sách model'),
  ]);
  if (!health || health.ok !== true) throw new Error('Server chưa báo trạng thái sẵn sàng');
  const models = Array.isArray(modelPayload.data)
    ? modelPayload.data.map((model) => String(model && model.id || '')).filter(Boolean)
    : [];
  if (!models.length) throw new Error('Server chưa báo model nào');
  const ttsModel = resolveProviderConfig(settings, 'tts').ttsModel;
  if (!models.includes(ttsModel)) throw new Error(`TTS model “${ttsModel}” không có trong server profiles`);
  return models;
}

async function analyzeTerminology(plan, settings) {
  let terminology;
  try {
    const raw = await chatComplete(
      settings,
      DUB.plan.buildTerminologySystemPrompt(),
      DUB.plan.buildTerminologyUserPrompt(plan.segments),
      700,
      { trace: { jobId: settings.jobId, stage: 'terminology' } },
    );
    terminology = DUB.plan.parseTerminologyResponse(raw);
    if (!DUB.plan.isUsableTerminology(terminology)) {
      throw new Error('glossary rỗng (không có lĩnh vực hoặc không có thuật ngữ nào)');
    }
  } catch (firstError) {
    const raw = await chatComplete(
      settings,
      DUB.plan.buildTerminologySystemPrompt(),
      DUB.plan.buildTerminologyRetryUserPrompt(plan.segments),
      450,
      { trace: { jobId: settings.jobId, stage: 'terminology_retry' } },
    );
    try {
      terminology = DUB.plan.parseTerminologyResponse(raw);
      if (!DUB.plan.isUsableTerminology(terminology)) {
        throw new Error('glossary vẫn rỗng ở lần thử lại');
      }
    } catch (secondError) {
      throw new Error(`Glossary không hợp lệ sau 2 lần thử: ${secondError.message}; lần đầu: ${firstError.message}`);
    }
  }
  const transcript = plan.segments.map((segment) => segment.en).join(' ').toLocaleLowerCase('en');
  return {
    subject: terminology.subject,
    terms: terminology.terms.filter((term) => transcript.includes(term.source.toLocaleLowerCase('en'))),
  };
}

async function reviewTerminology(terminology, settings) {
  const raw = await chatComplete(
    settings,
    DUB.plan.buildTerminologyReviewSystemPrompt(),
    DUB.plan.buildTerminologyReviewUserPrompt(terminology),
    700,
    { trace: { jobId: settings.jobId, stage: 'terminology_review' } },
  );
  return DUB.plan.parseTerminologyResponse(raw);
}

/** Dịch lại riêng những câu chunk vừa rồi bỏ sót. */
async function fillMissingSentences(segments, parsed, settings, system, chunkNumber, attempts = 2) {
  let filled = parsed;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const missing = segments.filter((seg) => !filled.some((row) => row.id === seg.id));
    if (!missing.length) return filled;
    console.warn(`[dub] chunk ${chunkNumber} thiếu ${missing.length} câu (id: ${missing.map((s) => s.id).join(', ')}) — dịch lại lần ${attempt}`);
    const rows = missing.map((seg) => ({ ...seg, __rate: settings.viSyllablesPerSec }));
    let retry = [];
    try {
      const raw = await chatComplete(
        settings,
        system,
        DUB.plan.buildTranslateUserPrompt(rows),
        outputTokenBudget(rows, 600, localLlmTokenLimit()),
        { trace: { jobId: settings.jobId, stage: `translate_fill_c${chunkNumber}` } },
      );
      retry = DUB.plan.parseTranslationResponse(raw);
    } catch (error) {
      if (error.code === 'LLM_MAX_TOKENS' && missing.length > 1) {
        const recovered = await splitTranslateChunk(missing, settings, system, chunkNumber, error);
        const wanted = new Set(missing.map((seg) => seg.id));
        const recoveredRows = recovered.filter((row) => wanted.has(row.id) && row.vi && row.vi.trim());
        return filled.concat(recoveredRows);
      }
      console.warn(`[dub] chunk ${chunkNumber} dịch lại lần ${attempt} lỗi:`, error);
      continue;
    }
    const wanted = new Set(missing.map((seg) => seg.id));
    const added = retry.filter((row) => wanted.has(row.id) && row.vi && row.vi.trim());
    filled = filled.concat(added);
  }
  return filled;
}

async function translateChunk(segments, settings, system, chunkNumber) {
  const rows = segments.map((segment) => ({ ...segment, __rate: settings.viSyllablesPerSec }));
  const user = DUB.plan.buildTranslateUserPrompt(rows);
  let raw;
  try {
    raw = await chatComplete(
      settings,
      system,
      user,
      outputTokenBudget(rows, 600, localLlmTokenLimit()),
      { trace: { jobId: settings.jobId, stage: `translate_c${chunkNumber}` } },
    );
  } catch (error) {
    if (error.code !== 'LLM_MAX_TOKENS' || segments.length === 1) throw error;
    return splitTranslateChunk(segments, settings, system, chunkNumber, error);
  }

  let parsed;
  try {
    parsed = DUB.plan.parseTranslationResponse(raw);
  } catch (error) {
    if (segments.length === 1) throw error;
    return splitTranslateChunk(segments, settings, system, chunkNumber, error);
  }
  return fillMissingSentences(segments, parsed, settings, system, chunkNumber);
}

async function splitTranslateChunk(segments, settings, system, chunkNumber, error) {
  const middle = Math.ceil(segments.length / 2);
  console.warn(`[dub] chunk ${chunkNumber} phản hồi lỗi/cắt ngắn — chia ${segments.length} câu thành ${middle}+${segments.length - middle}:`, error.message);
  const first = await translateChunk(segments.slice(0, middle), settings, system, chunkNumber);
  const second = await translateChunk(segments.slice(middle), settings, system, chunkNumber);
  return first.concat(second);
}

async function translatePlan(plan, settings, terminology, onProgress) {
  const system = DUB.plan.buildTranslateSystemPrompt(settings.viSyllablesPerSec, terminology);
  const chunkPolicy = translationChunkPolicy();
  const chunks = DUB.plan.chunkSegments(plan.segments, chunkPolicy);
  const results = new Array(chunks.length);
  const workers = Math.min(TRANSLATE_CONCURRENCY, chunks.length);
  const t0 = Date.now();
  let cursor = 0;
  let doneCount = 0;

  log(`dịch ${plan.segments.length} câu — ${chunks.length} chunk theo ngân sách ${chunkPolicy.maxSegments} câu/${chunkPolicy.maxInputChars} ký tự, ${workers} luồng song song`);

  async function worker() {
    for (let i = cursor++; i < chunks.length; i = cursor++) {
      const parsed = await translateChunk(chunks[i], settings, system, i + 1);
      results[i] = parsed;
      doneCount += parsed.length;
      if (onProgress) onProgress(doneCount, plan.segments.length);
    }
  }

  await Promise.all(Array.from({ length: workers }, worker));

  const all = results.flat();
  const expectedIds = new Set(plan.segments.map((segment) => segment.id));
  const returnedIds = all.map((segment) => segment.id);
  const missingIds = [...expectedIds].filter((id) => !returnedIds.includes(id));
  const invalidIds = returnedIds.filter((id) => !expectedIds.has(id));
  const duplicateIds = returnedIds.filter((id, index) => returnedIds.indexOf(id) !== index);
  if (missingIds.length || invalidIds.length || duplicateIds.length) {
    throw new Error(
      `Bản dịch không đầy đủ (thiếu: ${missingIds.join(', ') || 'không'}; ` +
      `sai ID: ${invalidIds.join(', ') || 'không'}; trùng: ${duplicateIds.join(', ') || 'không'})`,
    );
  }
  log(`dịch xong ${all.length}/${plan.segments.length} câu trong ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return all;
}

function translationNeedsReview(row, source, terminology) {
  const sourceText = String(source.en || '');
  const translation = String(row.vi || '');
  const semanticRisk = /\b(?:not|never|no|none|neither|nor|without|unless|except|only|if|whether|provided\s+that|assuming|must|shall|should|cannot|can['’]t|could|may|might|would)\b/i.test(sourceText);
  const numericRisk = /(?:\d|[%$€£])/u.test(sourceText);
  const termRisk = (terminology.terms || []).some((term) => (
    term.source && sourceText.toLocaleLowerCase('en').includes(term.source.toLocaleLowerCase('en'))
  ));
  const overlong = translation.length > 500
    || translation.length > Math.max(180, sourceText.length * 2)
    || DUB.plan.countViSyllables(translation) > (source.budget && source.budget.max || Infinity);
  return semanticRisk || numericRisk || termRisk || overlong;
}

async function reviewTranslations(plan, translated, settings, terminology, onProgress) {
  const sourceById = new Map(plan.segments.map((segment) => [segment.id, segment]));
  const rows = translated.map((segment) => ({
    id: segment.id,
    en: sourceById.get(segment.id).en,
    vi: segment.vi,
    max: sourceById.get(segment.id).budget.max,
  })).filter((row) => translationNeedsReview(row, sourceById.get(row.id), terminology));
  if (!rows.length) {
    log(`review bỏ qua ${translated.length} câu: không có dấu hiệu rủi ro`);
    return translated;
  }
  const chunks = DUB.plan.chunkSegments(rows, translationChunkPolicy());
  const reviewed = new Map();
  let cursor = 0;
  let done = 0;

  async function worker() {
    for (let index = cursor++; index < chunks.length; index = cursor++) {
      const raw = await chatComplete(
        settings,
        DUB.plan.buildReviewSystemPrompt(settings.viSyllablesPerSec, terminology),
        DUB.plan.buildReviewUserPrompt(chunks[index]),
        reviewTokenBudget(chunks[index], 800, localLlmTokenLimit()),
        { trace: { jobId: settings.jobId, stage: `review_c${index + 1}` } },
      );
      const parsed = DUB.plan.parseTranslationResponse(raw);
      const expectedIds = new Set(chunks[index].map((row) => row.id));
      for (const segment of parsed) {
        if (expectedIds.has(segment.id) && segment.vi.trim()) reviewed.set(segment.id, segment.vi.trim());
      }
      done++;
      if (onProgress) onProgress(done, chunks.length);
    }
  }

  const workerCount = Math.min(TRANSLATE_CONCURRENCY, chunks.length);
  await Promise.all(Array.from({ length: workerCount }, worker));

  return translated.map((segment) => (
    reviewed.has(segment.id) ? { ...segment, vi: reviewed.get(segment.id) } : segment
  ));
}


async function enforceKeptTerms(plan, translated, settings, terminology) {
  const keptTerms = (terminology.terms || []).filter((term) => term.action === 'keep');
  if (!keptTerms.length) return translated;

  const sourceById = new Map(plan.segments.map((segment) => [segment.id, segment]));
  const rows = translated.map((segment) => {
    const source = sourceById.get(segment.id);
    const required = keptTerms.filter((term) => (
      source.en.toLocaleLowerCase('en').includes(term.source.toLocaleLowerCase('en'))
      && !segment.vi.toLocaleLowerCase('en').includes(term.target.toLocaleLowerCase('en'))
    ));
    return required.length ? {
      id: segment.id,
      en: source.en,
      vi: segment.vi,
      max: source.budget.max,
      required,
    } : null;
  }).filter(Boolean);
  if (!rows.length) return translated;

  const terms = [...new Map(rows.flatMap((row) => row.required).map((term) => [term.source, term])).values()];
  const raw = await chatComplete(
    settings,
    DUB.plan.buildReviewSystemPrompt(settings.viSyllablesPerSec, terminology),
    DUB.plan.buildGlossaryCompliancePrompt(rows, terms),
    reviewTokenBudget(rows, 800, localLlmTokenLimit()),
    { trace: { jobId: settings.jobId, stage: 'glossary_compliance' } },
  );
  const replacements = new Map(DUB.plan.parseTranslationResponse(raw)
    .filter((segment) => segment.vi && segment.vi.trim() && /[\p{L}\p{N}]/u.test(segment.vi))
    .map((segment) => [segment.id, segment.vi.trim()]));
  return translated.map((segment) => (
    replacements.has(segment.id) ? { ...segment, vi: replacements.get(segment.id) } : segment
  ));
}

async function compactOverflowTranslations(plan, translated, settings, terminology) {
  let current = translated;
  const maxPasses = 2;
  const byId = new Map(plan.segments.map((segment) => [segment.id, segment]));

  for (let pass = 0; pass < maxPasses; pass++) {
    const verification = DUB.plan.verifyPlan(plan, current, settings.viSyllablesPerSec);
    const overflow = verification.rows.filter((row) => row.status === 'VƯỢT');
    if (!overflow.length) break;

    const rows = overflow.map((row) => ({
      id: row.id,
      en: row.en,
      vi: row.vi,
      max: byId.get(row.id).budget.max,
    }));
    const raw = await chatComplete(
      settings,
      DUB.plan.buildTranslateSystemPrompt(settings.viSyllablesPerSec, terminology, { compaction: true }),
      DUB.plan.buildCompactUserPrompt(rows),
      outputTokenBudget(rows, 600, localLlmTokenLimit()),
      { trace: { jobId: settings.jobId, stage: `compact_p${pass + 1}` } },
    );
    const compacted = DUB.plan.parseTranslationResponse(raw);
    const originalById = new Map(current.map((segment) => [segment.id, segment.vi]));
    const replacements = new Map(compacted
      .filter((segment) => {
        const original = originalById.get(segment.id);
        const text = segment && typeof segment.vi === 'string' ? segment.vi.trim() : '';
        if (!original || !text || !/[\p{L}\p{N}]/u.test(text)) return false;
        const nextSyl = DUB.plan.countViSyllables(text);
        return nextSyl >= 1 && nextSyl < DUB.plan.countViSyllables(original);
      })
      .map((segment) => [segment.id, segment.vi.trim()]));
    if (!replacements.size) break;
    current = current.map((segment) => (
      replacements.has(segment.id) ? { ...segment, vi: replacements.get(segment.id) } : segment
    ));
  }

  return current;
}

const GLOSSARY_CACHE_KEY = 'glossaryCache';
const GLOSSARY_CACHE_MAX = 30;

async function loadCachedGlossary(videoId) {
  if (!videoId) return null;
  try {
    const stored = await chrome.storage.local.get(GLOSSARY_CACHE_KEY);
    const entry = (stored[GLOSSARY_CACHE_KEY] || {})[videoId];
    return entry && DUB.plan.isUsableTerminology(entry.terminology) ? entry.terminology : null;
  } catch (error) {
    console.warn('[dub] không đọc được glossary đã lưu:', error);
    return null;
  }
}

async function saveCachedGlossary(videoId, terminology) {
  if (!videoId || !DUB.plan.isUsableTerminology(terminology)) return;
  try {
    const stored = await chrome.storage.local.get(GLOSSARY_CACHE_KEY);
    const cache = { ...(stored[GLOSSARY_CACHE_KEY] || {}) };
    cache[videoId] = { terminology, savedAt: Date.now() };
    const ids = Object.keys(cache).sort((a, b) => (cache[b].savedAt || 0) - (cache[a].savedAt || 0));
    const trimmed = Object.fromEntries(ids.slice(0, GLOSSARY_CACHE_MAX).map((id) => [id, cache[id]]));
    await chrome.storage.local.set({ [GLOSSARY_CACHE_KEY]: trimmed });
  } catch (error) {
    console.warn('[dub] không lưu được glossary:', error);
  }
}

function validateServerSettings(settings) {
  const provider = resolveProviderConfig(settings);
  const tts = resolveProviderConfig(settings, 'tts');
  if (!provider.token) throw new Error('Chưa nhập pairing token của server trong Cài đặt');
  if (!provider.translationModel || !tts.ttsModel || !tts.voice) {
    throw new Error('Cần cấu hình model dịch, model TTS và voice');
  }
  normalizeProviderBaseUrl(settings.localBaseUrl, 'local');
  return provider.baseUrl;
}

function arrayBufferToBase64(buf) {
  let binary = '';
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function requestTtsAudio(text, settings, voice = null, signal = null, timeoutMs = 120000, options = {}) {
  const provider = resolveProviderConfig(settings, 'tts');
  validateServerSettings(settings);
  const selectedVoice = voice || provider.voice;
  const url = `${provider.baseUrl}/audio/speech`;
  const reqSpeed = options && Number.isFinite(options.speed) ? Number(options.speed) : null;
  const includeSpeed = reqSpeed !== null && Math.abs(reqSpeed - TTS_BASE_SPEED) > 0.005;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchGatewayRequest(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${provider.token}`,
        'Content-Type': 'application/json',
        Accept: 'audio/wav, audio/*, application/octet-stream',
        ...traceHeadersFrom(options && options.trace),
      },
      body: JSON.stringify({
        model: provider.ttsModel,
        input: text,
        voice: selectedVoice,
        response_format: 'wav',
        ...(includeSpeed ? { speed: reqSpeed } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Server TTS: ${buildErrorDetail(res.status, await res.text().catch(() => ''))}`);
    const mime = (res.headers.get('content-type') || 'audio/mpeg').split(';', 1)[0];
    if (!mime.startsWith('audio/') && mime !== 'application/octet-stream') {
      throw new Error('Server TTS không trả audio; kiểm tra model/voice đã chọn');
    }
    const buf = await res.arrayBuffer();
    if (!buf.byteLength) throw new Error('Server TTS trả audio rỗng');
    if (buf.byteLength > TTS_MAX_AUDIO_BYTES) throw new Error('Audio TTS vượt giới hạn 32 MB');
    return { base64: arrayBufferToBase64(buf), mime, durationSec: audioDurationFromWav(buf) };
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(signal && signal.aborted ? 'Đã huỷ tổng hợp giọng' : 'Hết thời gian chờ server TTS');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function synthesizeSegments(plan, translated, settings, signal, onWindow, onProgress, onMeasurement = null) {
  validateServerSettings(settings);
  const translatedById = new Map(translated.map((item) => [item.id, item.vi]));
  const segments = plan.segments.map((segment) => ({ ...segment, vi: translatedById.get(segment.id) || '' }));
  const oversized = segments.find((segment) => String(segment.vi).length > TTS_MAX_SEGMENT_CHARS);
  if (oversized) throw new Error(`Bản dịch câu ${oversized.id} dài hơn giới hạn TTS ${TTS_MAX_SEGMENT_CHARS} ký tự`);
  let cursor = 0;
  let completed = 0;
  let nextToDeliver = 0;
  const windows = [];
  const ready = new Map();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const tts = resolveProviderConfig(settings, 'tts');
  const workerCount = Math.min(TTS_CONCURRENCY, segments.length);
  const worker = async () => {
    try {
      while (cursor < segments.length) {
        if (controller.signal.aborted) throw new Error('Đã huỷ tổng hợp giọng');
        const index = cursor++;
        const segment = segments[index];
        const next = segments[index + 1];
        const plannedEnd = Number.isFinite(segment.windowEnd)
          ? segment.windowEnd
          : Number.isFinite(segment.usableSlot)
            ? segment.start + segment.usableSlot
            : next ? Math.min(segment.end, next.start) : segment.end;
        const usableSec = Math.max(0, plannedEnd - segment.start);
        const syls = DUB.plan.countViSyllables(segment.vi);
        const targetSpeed = computeAdaptiveTtsSpeed(syls, usableSec, settings.viSyllablesPerSec);
        const audio = await requestTtsAudio(
          segment.vi,
          settings,
          tts.voice,
          controller.signal,
          undefined,
          {
            speed: targetSpeed,
            trace: {
              jobId: settings.jobId,
              stage: 'tts',
              segmentId: segment.id,
              slotSec: usableSec,
            },
          },
        );
        if (onMeasurement && Number.isFinite(audio.durationSec) && audio.durationSec > 0) {
          const normalizedDurationSec = audio.durationSec * (targetSpeed / TTS_BASE_SPEED);
          onMeasurement(syls, normalizedDurationSec);
        }
        const win = {
          index,
          segmentId: segment.id,
          startSec: segment.start,
          endSec: plannedEnd,
          base64: audio.base64,
          mime: audio.mime,
          ...(Number.isFinite(audio.durationSec) && audio.durationSec > 0
            ? { durationSec: +audio.durationSec.toFixed(3) }
            : {}),
        };
        windows[index] = win;
        ready.set(index, win);
        while (ready.has(nextToDeliver)) {
          const nextWin = ready.get(nextToDeliver);
          ready.delete(nextToDeliver++);
          if (onWindow) onWindow(nextWin);
        }
        completed++;
        if (onProgress) onProgress(completed, segments.length);
      }
    } catch (error) {
      controller.abort();
      throw error;
    }
  };
  try {
    const results = await Promise.allSettled(
      Array.from({ length: workerCount }, worker),
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    return windows;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function previewTts(settings, text, voice, timeoutMs = 30000) {
  return requestTtsAudio(text, settings, voice, null, timeoutMs);
}

const jobsByPort = new WeakMap();

function assertPortAlive(port) {
  if (!jobsByPort.has(port)) throw new Error('Tab đã đóng, job đã được huỷ');
}

function buildSubtitles(plan, translated) {
  const byId = new Map(translated.map((segment) => [segment.id, segment.vi]));
  return plan.segments.map((segment) => {
    const end = Number.isFinite(segment.windowEnd)
      ? segment.windowEnd
      : Number.isFinite(segment.usableSlot)
        ? segment.start + segment.usableSlot
        : segment.end;
    return {
      id: segment.id,
      start: segment.start,
      end,
      vi: byId.get(segment.id) || '',
      en: segment.en || '',
    };
  });
}

function post(port, type, data) {
  try {
    port.postMessage({ type, ...data });
  } catch (e) {
    const closed = /disconnected|closed/i.test(e && e.message ? e.message : '');
    if (!closed) console.warn(`[dub] không gửi được message ${type}:`, e);
  }
}

function formatJobClock(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}

async function runJob(msg, port) {
  const tJob = Date.now();
  const jobId = `job-${tJob.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const state = { controller: new AbortController(), jobId, startedAt: tJob, stage: 'settings' };
  jobsByPort.set(port, state);
  const settings = await loadSettings();
  settings.shouldContinue = () => jobsByPort.has(port);
  settings.jobSignal = state.controller.signal;
  settings.jobId = jobId;
  assertPortAlive(port);
  await checkLocalServer(settings, state.controller.signal);
  assertPortAlive(port);
  validateServerSettings(settings);
  const provider = resolveProviderConfig(settings);
  const ttsProvider = resolveProviderConfig(settings, 'tts');
  settings.viSyllablesPerSec = effectiveVoiceSpeechRate(settings, ttsProvider);
  const reviewerSettings = settings;

  state.stage = 'plan';
  post(port, 'PROGRESS', { stage: 'plan', pct: 5, note: 'Đang dựng timeline...' });
  const tPlan = Date.now();
  const plan = DUB.plan.buildPlan(msg.cues, msg.durationSec, { viSyllablesPerSec: settings.viSyllablesPerSec });
  if (!plan.segments.length) throw new Error('Không có câu phụ đề hợp lệ để dịch.');
  const batches = DUB.plan.chunkByDuration(plan.segments, 120, { firstBatchSeconds: 30 });
  log(`${jobId} bắt đầu mode=${provider.mode} model=${provider.translationModel} video=${formatJobClock(msg.durationSec)} cues=${msg.cues.length} câu=${plan.segments.length} batches=${batches.length} first_batch=30s batch_time=120s fast=${Boolean(settings.fastTranslation)}`);
  log(`${jobId} plan xong seconds=${((Date.now() - tPlan) / 1000).toFixed(1)}`);
  void sendServiceLogEvents(settings, [{
    component: 'plan',
    level: 'info',
    event: 'plan_built',
    job_id: jobId,
    fields: {
      video_id: msg.videoId || '',
      duration_sec: Math.round(Number(msg.durationSec) || 0),
      raw_cues: msg.cues.length,
      segments: plan.segments.length,
      adjusted_overlaps: plan.stats?.adjustedOverlaps || 0,
      batches: batches.length,
      speech_rate: settings.viSyllablesPerSec,
      fast: Boolean(settings.fastTranslation),
      voice: ttsProvider.voice,
    },
  }]);

  let terminology = { subject: '', terms: [] };
  state.stage = 'terminology';
  post(port, 'PROGRESS', {
    stage: 'terminology', pct: 8,
    note: 'Đang phân tích thuật ngữ trong đoạn đầu...',
  });
  {
    const cachedGlossary = await loadCachedGlossary(msg.videoId);
    assertPortAlive(port);
    if (cachedGlossary) {
      terminology = cachedGlossary;
      log(`${jobId} thuật ngữ: dùng glossary đã lưu | ${terminology.terms.length} mục`);
    } else {
      const tTerminology = Date.now();
      const firstWindowSegments = plan.segments.filter((segment) => (Number(segment.start) || 0) < 120);
      const sampleSegments = firstWindowSegments.length ? firstWindowSegments : (batches[0] || plan.segments.slice(0, 20));
      const samplePlan = { ...plan, segments: sampleSegments };
      try {
        const terminologyDraft = await analyzeTerminology(samplePlan, settings);
        terminology = terminologyDraft;
        if (!settings.fastTranslation) {
          post(port, 'PROGRESS', { stage: 'terminology', pct: 10, note: 'Đang kiểm định thuật ngữ đoạn đầu...' });
          try {
            terminology = await reviewTerminology(terminologyDraft, reviewerSettings);
            if (!DUB.plan.isUsableTerminology(terminology)) {
              terminology = terminologyDraft;
              throw new Error('bản kiểm định trả về glossary rỗng');
            }
          } catch (error) {
            terminology = terminologyDraft;
            console.warn(`[dub] ${jobId} không kiểm định lại được glossary, dùng bản phân tích đầu:`, error);
          }
        }
        log(`${jobId} thuật ngữ xong seconds=${((Date.now() - tTerminology) / 1000).toFixed(1)} subject=${terminology.subject || '?'} terms=${terminology.terms.length} sample_segments=${samplePlan.segments.length}`);
        await saveCachedGlossary(msg.videoId, terminology);
      } catch (error) {
        console.warn(`[dub] ${jobId} không tạo được glossary riêng, dùng quy tắc nền:`, error);
      }
    }
  }

  const translated = [];
  const windows = [];
  let windowOffset = 0;
  let planSent = false;
  let measuredSyllables = 0;
  let measuredAudioSeconds = 0;
  let deltaSyllables = 0;
  let deltaAudioSeconds = 0;
  let calibratedDuringJob = false;
  const batchProgress = (batchIndex, fraction) => (
    10 + Math.round(((batchIndex + Math.max(0, Math.min(1, fraction))) / batches.length) * 85)
  );
  const batchLabel = (batchIndex) => {
    const segments = batches[batchIndex];
    const firstSec = segments[0].start;
    const last = segments[segments.length - 1];
    const lastSec = Number.isFinite(last.windowEnd) ? last.windowEnd : last.end;
    return `batch ${batchIndex + 1}/${batches.length} ${formatJobClock(firstSec)}-${formatJobClock(lastSec)}`;
  };

  let activeSpeechRate = settings.viSyllablesPerSec;

  async function prepareBatch(batchIndex, { silent = false } = {}) {
    assertPortAlive(port);
    const segments = batches[batchIndex];
    const batchSettings = { ...settings, viSyllablesPerSec: activeSpeechRate };
    const batchPlan = { ...plan, segments };
    const label = batchLabel(batchIndex);
    const tBatchStart = Date.now();
    const tTranslate = Date.now();
    if (!silent) {
      state.stage = `${label}:translate`;
      post(port, 'PROGRESS', {
        stage: 'translate', pct: batchProgress(batchIndex, 0),
        note: `${label}: dịch ${segments.length} câu...`,
      });
    }
    let batchTranslated = await translatePlan(batchPlan, batchSettings, terminology, (done, total) => {
      if (!silent) {
        post(port, 'PROGRESS', {
          stage: 'translate', pct: batchProgress(batchIndex, 0.45 * done / total),
          note: `${label}: dịch ${done}/${total} câu`,
        });
      }
    });
    const translateSeconds = ((Date.now() - tTranslate) / 1000).toFixed(1);
    log(`${jobId} ${label} translate=${translateSeconds}s segments=${batchTranslated.length}${silent ? ' (prefetch)' : ''}`);

    const tReview = Date.now();
    if (!batchSettings.fastTranslation) {
      if (!silent) {
        state.stage = `${label}:review`;
        post(port, 'PROGRESS', {
          stage: 'review', pct: batchProgress(batchIndex, 0.45),
          note: `${label}: đối chiếu bản dịch...`,
        });
      }
      try {
        batchTranslated = await reviewTranslations(batchPlan, batchTranslated, batchSettings, terminology, (done, total) => {
          if (!silent) {
            post(port, 'PROGRESS', {
              stage: 'review', pct: batchProgress(batchIndex, 0.45 + 0.15 * done / total),
              note: `${label}: review ${done}/${total} câu`,
            });
          }
        });
      } catch (error) {
        console.warn(`[dub] ${jobId} ${label} review thất bại, giữ bản dịch đầu:`, error);
      }
    }
    try {
      batchTranslated = await enforceKeptTerms(batchPlan, batchTranslated, batchSettings, terminology);
    } catch (error) {
      console.warn(`[dub] ${jobId} ${label} không khôi phục được canonical term, giữ bản review:`, error);
    }
    const batchVerify = DUB.plan.verifyPlan(batchPlan, batchTranslated, batchSettings.viSyllablesPerSec);
    if (batchVerify.overflowCount > 0) {
      try {
        batchTranslated = await compactOverflowTranslations(batchPlan, batchTranslated, batchSettings, terminology);
      } catch (error) {
        console.warn(`[dub] ${jobId} ${label} không rút gọn lại được câu dài, giữ bản dịch hiện tại:`, error);
      }
    }
    const reviewCompactSeconds = ((Date.now() - tReview) / 1000).toFixed(1);
    log(`${jobId} ${label} review_compact=${reviewCompactSeconds}s overflow=${batchVerify.overflowCount}/${batchVerify.total}${silent ? ' (prefetch)' : ''}`);
    return {
      batchPlan,
      batchTranslated,
      label,
      tBatchStart,
      translateSeconds,
      reviewCompactSeconds,
    };
  }

  let currentBatchPromise = prepareBatch(0, { silent: false });
  currentBatchPromise.catch(() => {});
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const {
      batchPlan,
      batchTranslated,
      label,
      tBatchStart,
      translateSeconds,
      reviewCompactSeconds,
    } = await currentBatchPromise;
    assertPortAlive(port);
    const segments = batchPlan.segments;
    translated.push(...batchTranslated);

    if (batchIndex > 0) {
      post(port, 'TRANSLATION_BATCH', {
        translated: batchTranslated,
        subtitles: buildSubtitles(batchPlan, batchTranslated),
      });
    }

    const nextBatchPromise = batchIndex + 1 < batches.length
      ? prepareBatch(batchIndex + 1, { silent: true })
      : null;
    if (nextBatchPromise) nextBatchPromise.catch(() => {});

    state.stage = `${label}:tts`;
    const tTts = Date.now();
    post(port, 'PROGRESS', {
      stage: 'synthesize', pct: batchProgress(batchIndex, 0.60),
      note: `${label}: tổng hợp giọng đọc ${segments.length} câu...`,
    });
    await synthesizeSegments(
      batchPlan, batchTranslated, settings, state.controller.signal,
      (win) => {
        const globalWindow = { ...win, index: windowOffset + win.index };
        const { base64, mime, ...windowMetadata } = globalWindow;
        windows.push(windowMetadata);
        if (!planSent) {
          planSent = true;
          post(port, 'WINDOW', {
            window: globalWindow,
            plan,
            translated: [...translated],
            subtitles: buildSubtitles(plan, translated),
          });
        } else {
          post(port, 'WINDOW', { window: globalWindow });
        }
      },
      (done, total) => post(port, 'PROGRESS', {
        stage: 'synthesize', pct: batchProgress(batchIndex, 0.60 + 0.40 * done / total),
        note: `${label}: TTS ${done}/${total} câu`,
      }),
      (syllables, durationSec) => {
        measuredSyllables += syllables;
        measuredAudioSeconds += durationSec;
        deltaSyllables += syllables;
        deltaAudioSeconds += durationSec;
      },
    );
    assertPortAlive(port);
    if (deltaSyllables >= 20 && deltaAudioSeconds >= 5) {
      const batchCal = await saveVoiceSpeechCalibration(ttsProvider, deltaSyllables, deltaAudioSeconds);
      assertPortAlive(port);
      deltaSyllables = 0;
      deltaAudioSeconds = 0;
      calibratedDuringJob = true;
      if (batchCal && batchCal.next !== batchCal.current) {
        activeSpeechRate = batchCal.next;
        const firstFuture = nextBatchPromise ? batchIndex + 2 : batchIndex + 1;
        for (let k = firstFuture; k < batches.length; k++) {
          batches[k] = DUB.plan.rebalanceSegments(batches[k], activeSpeechRate);
        }
        log(`${jobId} voice rate calibrated ${batchCal.current.toFixed(1)}→${batchCal.next.toFixed(1)} syllables/sec (incremental)`);
      }
    }
    windowOffset += segments.length;
    const ttsSeconds = ((Date.now() - tTts) / 1000).toFixed(1);
    const batchSeconds = ((Date.now() - tBatchStart) / 1000).toFixed(1);
    log(`${jobId} ${label} tts=${ttsSeconds}s total=${batchSeconds}s`);
    void sendServiceLogEvents(settings, [{
      component: 'batch',
      level: 'info',
      event: 'batch_done',
      job_id: jobId,
      fields: {
        batch: `${batchIndex + 1}/${batches.length}`,
        segments: segments.length,
        translate_sec: translateSeconds,
        review_sec: reviewCompactSeconds,
        tts_sec: ttsSeconds,
        calibrated_rate: activeSpeechRate,
      },
    }]);
    post(port, 'PROGRESS', {
      stage: 'synthesize', pct: batchProgress(batchIndex, 1),
      note: `${label} xong — dịch ${translateSeconds}s, review ${reviewCompactSeconds}s, TTS ${ttsSeconds}s`,
    });
    currentBatchPromise = nextBatchPromise;
  }

  assertPortAlive(port);
  const finalSyllables = calibratedDuringJob ? deltaSyllables : measuredSyllables;
  const finalAudioSec = calibratedDuringJob ? deltaAudioSeconds : measuredAudioSeconds;
  const calibration = await saveVoiceSpeechCalibration(ttsProvider, finalSyllables, finalAudioSec);
  assertPortAlive(port);
  if (calibration && calibration.next !== calibration.current) {
    log(`${jobId} voice rate calibrated ${calibration.current.toFixed(1)}→${calibration.next.toFixed(1)} syllables/sec`);
  }
  const verify = DUB.plan.verifyPlan(plan, translated, settings.viSyllablesPerSec);
  log(`${jobId} verify overflow=${verify.overflowCount}/${verify.total}`);
  if (verify.overflowCount > 0) {
    post(port, 'PROGRESS', {
      stage: 'translate', pct: 96,
      note: `${verify.overflowCount} câu còn dài — khi phát sẽ tự tăng tốc nhẹ tối đa 15% để khớp cửa sổ`,
    });
  }
  const subtitles = buildSubtitles(plan, translated);
  jobsByPort.delete(port);
  post(port, 'DONE', {
    plan, terminology, translated, verify, subtitles,
    windows,
    overflowSegmentIds: [],
  });
  log(`${jobId} job xong seconds=${((Date.now() - tJob) / 1000).toFixed(1)} batches=${batches.length} windows=${windows.length}`);
  void sendServiceLogEvents(settings, [{
    component: 'job',
    level: 'info',
    event: 'job_done',
    job_id: jobId,
    fields: {
      seconds: ((Date.now() - tJob) / 1000).toFixed(1),
      batches: batches.length,
      windows: windows.length,
      overflow: verify.overflowCount,
    },
  }]);
}

/** Chạy lại chỉ bước tổng hợp giọng, dùng bản dịch đã có (đổi giọng, không tốn lượt gọi LLM). */
async function runResynth(msg, port) {
  const startedAt = Date.now();
  const state = { controller: new AbortController(), jobId: `resynth-${startedAt.toString(36)}`, startedAt, stage: 'settings' };
  jobsByPort.set(port, state);
  const settings = await loadSettings();
  settings.shouldContinue = () => jobsByPort.has(port);
  settings.jobSignal = state.controller.signal;
  settings.jobId = state.jobId;
  assertPortAlive(port);
  await checkLocalServer(settings, state.controller.signal);
  assertPortAlive(port);
  validateServerSettings(settings);
  const tts = resolveProviderConfig(settings, 'tts');
  const subtitles = buildSubtitles(msg.plan, msg.translated);
  const voice = msg.voice || tts.voice;
  const resynthSettings = { ...settings, localVoice: voice };
  const resynthProvider = resolveProviderConfig(resynthSettings, 'tts');
  resynthSettings.viSyllablesPerSec = effectiveVoiceSpeechRate(resynthSettings, resynthProvider);
  let measuredSyllables = 0;
  let measuredAudioSeconds = 0;
  let deltaSyllables = 0;
  let deltaAudioSeconds = 0;
  let calibratedDuringJob = false;
  state.stage = 'resynth';
  log(`${state.jobId} resynth start segments=${msg.plan.segments.length} server=${settings.localBaseUrl}`);
  const tTts = Date.now();

  post(port, 'PROGRESS', { stage: 'synthesize', pct: 10, note: 'Đang tổng hợp lại qua TTS server...' });
  const windows = [];
  await synthesizeSegments(
    msg.plan, msg.translated, resynthSettings, state.controller.signal,
    (win) => {
      const first = windows.length === 0;
      windows.push(win);
      post(port, 'WINDOW', first
        ? { window: win, plan: msg.plan, translated: msg.translated, subtitles }
        : { window: win });
    },
    (done, total) => post(port, 'PROGRESS', {
      stage: 'synthesize', pct: 10 + Math.round((done / total) * 85),
      note: `Đang tổng hợp giọng đọc — ${done}/${total} câu`,
    }),
    (syllables, durationSec) => {
      measuredSyllables += syllables;
      measuredAudioSeconds += durationSec;
    },
  );
  assertPortAlive(port);
  const calibration = await saveVoiceSpeechCalibration(resynthProvider, measuredSyllables, measuredAudioSeconds);
  assertPortAlive(port);
  if (calibration && calibration.next !== calibration.current) {
    log(`${state.jobId} voice rate calibrated ${calibration.current.toFixed(1)}→${calibration.next.toFixed(1)} syllables/sec`);
  }
  jobsByPort.delete(port);
  post(port, 'DONE', {
    plan: msg.plan, translated: msg.translated, subtitles,
    windows: windows.map(({ base64, mime, ...window }) => window),
    overflowSegmentIds: [],
  });
  log(`${state.jobId} resynth done seconds=${((Date.now() - tTts) / 1000).toFixed(1)} windows=${windows.length}`);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dub-job') return;
  port.onDisconnect.addListener(() => {
    const running = jobsByPort.get(port);
    if (!running) return;
    jobsByPort.delete(port);
    if (running.controller) running.controller.abort();
    const seconds = running.startedAt ? ((Date.now() - running.startedAt) / 1000).toFixed(1) : '?';
    log(`${running.jobId || 'job'} disconnected stage=${running.stage || 'unknown'} after=${seconds}s; aborted`);
    loadSettings().then((s) => sendServiceLogEvents(s, [{
      component: 'job',
      level: 'warn',
      event: 'job_disconnected',
      job_id: running.jobId || '-',
      fields: { stage: running.stage || 'unknown', after_sec: seconds },
    }])).catch(() => {});
  });
  port.onMessage.addListener((msg) => {
    if (msg.type === 'KEEPALIVE') {
      const running = jobsByPort.get(port);
      if (running) running.lastHeartbeat = Date.now();
      return;
    }
    const handler = msg.type === 'RESYNTH' ? runResynth : msg.type === 'START' ? runJob : null;
    if (!handler) return;
    if (msg.protocol !== PROTOCOL_VERSION) {
      post(port, 'ERROR', {
        message: 'Trang đang chạy bản extension cũ (giao thức v'
          + (msg.protocol || 1) + ', extension đang là v' + PROTOCOL_VERSION
          + '). Tải lại trang (Ctrl+Shift+R) rồi bấm lại — chưa tốn lượt gọi API nào.',
      });
      log(`từ chối job: content script giao thức v${msg.protocol || 1}, cần v${PROTOCOL_VERSION}`);
      return;
    }
    handler(msg, port).catch((err) => {
      const running = jobsByPort.get(port);
      if (running) {
        jobsByPort.delete(port);
        const seconds = running.startedAt ? ((Date.now() - running.startedAt) / 1000).toFixed(1) : '?';
        log(`${running.jobId || 'job'} failed stage=${running.stage || 'unknown'} after=${seconds}s error=${err && err.message ? err.message : String(err)}`);
        loadSettings().then((s) => sendServiceLogEvents(s, [{
          component: 'job',
          level: 'error',
          event: 'job_failed',
          job_id: running.jobId || '-',
          fields: { stage: running.stage || 'unknown', after_sec: seconds, error: String(err && err.message ? err.message : err) },
        }])).catch(() => {});
      }
      post(port, 'ERROR', { message: (err && err.message) ? err.message : String(err) });
    });
  });
});

const VOICE_LIST_CACHE_TTL_MS = 60_000;
const cachedVoicesByKey = new Map();

async function fetchAvailableVoices(settings) {
  try {
    const tts = resolveProviderConfig(settings, 'tts');
    if (!tts.token) return [];
    const origin = new URL(tts.baseUrl).origin;
    const cacheKey = `${origin}|${tts.ttsModel}`;
    const cached = cachedVoicesByKey.get(cacheKey);
    if (cached && Date.now() - cached.ts < VOICE_LIST_CACHE_TTL_MS) return cached.voices;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
      const response = await fetch(`${origin}/config/endpoints`, {
        headers: { Authorization: `Bearer ${tts.token}`, Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) return [];
      const payload = await response.json();
      const profile = Array.isArray(payload?.endpoints)
        ? payload.endpoints.find((row) => row && row.service === 'tts' && row.model === tts.ttsModel)
        : null;
      const voices = profile
        ? String(profile.voices || '').split(',').map((v) => v.trim()).filter(Boolean)
        : [];
      if (voices.length) cachedVoicesByKey.set(cacheKey, { voices, ts: Date.now() });
      return voices;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return [];
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_CONTENT_SETTINGS') {
    loadSettings().then(async (settings) => {
      const { apiKey, localToken, llmApiKey, ...contentSettings } = settings;
      delete contentSettings.voiceSpeechRates;
      const provider = resolveProviderConfig(settings);
      const tts = resolveProviderConfig(settings, 'tts');
      contentSettings.viSyllablesPerSec = effectiveVoiceSpeechRate(settings, tts);
      contentSettings.backendMode = 'server';
      contentSettings.apiBaseUrl = provider.baseUrl;
      contentSettings.translationModel = provider.translationModel;
      contentSettings.ttsModel = tts.ttsModel;
      contentSettings.voice = tts.voice;
      contentSettings.availableVoices = await fetchAvailableVoices(settings);
      sendResponse({ ok: true, settings: contentSettings });
    })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.type === 'PATCH_CONTENT_SETTINGS') {
    (async () => {
      try {
        const current = await loadSettings();
        const requestedPatch = msg.patch && typeof msg.patch === 'object' ? msg.patch : {};
        const allowedKeys = ['subtitlesOn', 'subtitlesEnOn', 'subtitleOffsetX', 'subtitleOffsetY'];
        const patch = Object.fromEntries(
          Object.entries(requestedPatch).filter(([key]) => allowedKeys.includes(key)),
        );
        if (typeof requestedPatch.voice === 'string') {
          patch.localVoice = requestedPatch.voice;
        }
        const settings = { ...current, ...patch };
        await chrome.storage.local.set({ settings });
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
    })();
    return true;
  }
  if (msg.type === 'LOG_CLIENT_EVENTS') {
    loadSettings()
      .then((settings) => sendServiceLogEvents(settings, msg.events))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'CLEAR_GLOSSARY_CACHE') {
    chrome.storage.local.remove(GLOSSARY_CACHE_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.type === 'TEST_LLM_API') {
    testLlmApi(msg.config).then((model) => sendResponse({ ok: true, model }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'TEST_LOCAL_SERVER') {
    checkLocalServer(msg.config)
      .then((models) => sendResponse({ ok: true, models }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.type === 'TEST_TTS_API') {
    loadSettings()
      .then((settings) => {
        const merged = { ...settings, ...(msg.config || {}) };
        const provider = resolveProviderConfig(merged, 'tts');
        return requestTtsAudio('Xin chào, kiểm tra giọng đọc.', merged, provider.voice, null, 30000)
          .then(() => provider.ttsModel);
      })
      .then((model) => sendResponse({ ok: true, model }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.type === 'TTS_PREVIEW_API') {
    loadSettings()
      .then((settings) => {
        const merged = { ...settings, ...(msg.config || {}) };
        const provider = resolveProviderConfig(merged, 'tts');
        return requestTtsAudio(
          msg.text, merged, msg.voice || provider.voice,
          null, msg.timeoutMs || 30000,
        );
      })
      .then(({ base64, mime }) => sendResponse({ ok: true, base64, mime }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  return false;
});
