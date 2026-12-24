/** Service worker — điều phối job lồng tiếng */
importScripts('lib/config.js', 'lib/vtt.js', 'lib/plan.js');

const PLAN_VERSION = DUB.config.planVersion;

const DEFAULT_SETTINGS = {
  apiBaseUrl: 'https://api.xah.io/v1',
  apiKey: '',
  translationModel: 'deepseek-v4.1-flash',
  timeoutMs: 120000,

  ttsModel: 'namth/grok-voice-latest',
  voice: 'alloy',
  ttsSpeed: 1.2,
  supportedSites: { coursera: true, youtube: true },

  viSyllablesPerSec: 3.8,

  planVersion: PLAN_VERSION,
};


/** Phải khớp PROTOCOL_VERSION trong content/content.js: tải lại extension không thay content script của tab đang mở. */
const PROTOCOL_VERSION = 2;

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const TRANSLATE_MAX_TOKENS = 8192;
const TRANSLATE_CHUNK_SIZE = 25;
const TRANSLATE_CHUNK_INPUT_CHARS = 12000;
const TRANSLATE_CHUNK_OUTPUT_TOKENS = 6300;
const TRANSLATE_CONCURRENCY = 3;
const TTS_MAX_SEGMENT_CHARS = 2000;
const TTS_MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const TTS_CONCURRENCY = 6;
let apiCooldownUntil = 0;

/** Log vào console của service worker */
function log(...args) { console.log('[dub]', ...args); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const JSON_ROW_OVERHEAD_TOKENS = 25;
const PROMPT_TAIL_TOKENS = 200;

/** Trần cho bước DỊCH, ước lượng theo kích thước nội dung thực. */
function outputTokenBudget(rows, floor = 600) {
  const characters = rows.reduce((sum, row) => sum + String(row.en || '').length, 0);
  const estimate = Math.ceil(characters / 2) + rows.length * JSON_ROW_OVERHEAD_TOKENS + PROMPT_TAIL_TOKENS;
  return Math.min(TRANSLATE_MAX_TOKENS, Math.max(floor, estimate));
}

/** Trần cho các bước VIẾT LẠI */
function reviewTokenBudget(rows, floor = 800) {
  const characters = rows.reduce((sum, row) => sum + String(row.vi || row.en || '').length, 0);
  const estimate = Math.ceil(characters / 2) + rows.length * JSON_ROW_OVERHEAD_TOKENS + PROMPT_TAIL_TOKENS;
  return Math.min(TRANSLATE_MAX_TOKENS, Math.max(floor, estimate));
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

async function waitForApiCooldown() {
  const remaining = apiCooldownUntil - Date.now();
  if (remaining > 0) await sleep(remaining);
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
  if (settings.planVersion !== DEFAULT_SETTINGS.planVersion) {
    settings.planVersion = DEFAULT_SETTINGS.planVersion;
    settings.viSyllablesPerSec = DEFAULT_SETTINGS.viSyllablesPerSec;
    if (settings.voice === 'vi') settings.voice = DEFAULT_SETTINGS.voice;
    delete settings.model;
    delete settings.reviewModel;
    delete settings.sendSystemRole;
    changed = true;
  }
  if (!settings.apiKey && settings.ttsApiKey) settings.apiKey = settings.ttsApiKey;
  if (settings.translationModel === 'gpt-4o-mini') {
    settings.translationModel = DEFAULT_SETTINGS.translationModel;
    changed = true;
  }
  if ((stored.settings && stored.settings.ttsModelMigrationVersion) !== 2) {
    if (settings.ttsModel === 'dungcsnd113/grok-tts-4k' || settings.ttsModel === 'Speakvela/ElevenLabs-TTS') {
      settings.ttsModel = DEFAULT_SETTINGS.ttsModel;
    }
    settings.ttsModelMigrationVersion = 2;
    changed = true;
  }
  if (settings.ttsSpeed === undefined) {
    settings.ttsSpeed = DEFAULT_SETTINGS.ttsSpeed;
    changed = true;
  }
  for (const key of ['geminiApiKey', 'ttsApiKey', 'ttsApiUrl', 'serverUrl', 'serverApiKey']) {
    if (Object.hasOwn(settings, key)) {
      delete settings[key];
      changed = true;
    }
  }
  for (const key of ['serverUrl', 'serverApiKey']) {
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

function logApiTest(level, message, data) {
  const logger = console[level] || console.log;
  logger(`[dub] API test ${message}`, data);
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

async function chatComplete(settings, systemPrompt, userPrompt, maxTokens = TRANSLATE_MAX_TOKENS, options = {}) {
  const apiBaseUrl = String(settings.apiBaseUrl || DEFAULT_SETTINGS.apiBaseUrl).replace(/\/+$/, '');
  const url = `${apiBaseUrl}/chat/completions`;
  const model = settings.translationModel || DEFAULT_SETTINGS.translationModel;
  const body = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.2,
    max_tokens: maxTokens,
  });

  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (settings.shouldContinue && !settings.shouldContinue()) throw new Error('Job đã huỷ vì tab đã đóng');
    await waitForApiCooldown();
    if (settings.shouldContinue && !settings.shouldContinue()) throw new Error('Job đã huỷ vì tab đã đóng');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.timeoutMs || DEFAULT_SETTINGS.timeoutMs);
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.apiKey}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const detail = error && error.name === 'AbortError'
        ? 'Hết thời gian chờ API dịch (timeout)'
        : 'Lỗi mạng khi gọi API dịch: ' + (error && error.message ? error.message : String(error));
      if (options.debugLabel) logApiTest('error', 'network failure', { model, attempt, error: detail });
      throw new Error(detail);
    }
    clearTimeout(timer);

    if (res.ok) {
      const raw = await res.text();
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        if (options.debugLabel) logApiTest('error', 'non-JSON response', {
          model, attempt, status: res.status, response: responsePreview(raw),
        });
        throw new Error('Phản hồi API dịch không phải JSON: ' + raw.slice(0, 200));
      }
      if (payload.error && payload.error.message) {
        if (options.debugLabel) logApiTest('error', 'error payload', { model, attempt, status: res.status });
        throw new Error('API dịch báo lỗi: ' + payload.error.message);
      }
      const finishReason = responseFinishReason(payload);
      if (finishReason === 'length') {
        const error = /** @type {Error & { code?: string }} */ (
          new Error(`API dịch cắt phản hồi ở trần ${maxTokens} token`)
        );
        error.code = 'LLM_MAX_TOKENS';
        throw error;
      }
      const content = responseText(payload);
      if (!content) throw new Error('API dịch trả về rỗng (thiếu choices[0].message.content)');
      if (options.debugLabel) logApiTest('log', 'completed', { model, attempt });
      return content;
    }

    const errBody = await res.text().catch(() => '');
    const detail = buildErrorDetail(res.status, errBody);
    lastErr = new Error(detail);
    if (options.debugLabel) logApiTest('error', 'HTTP failure', {
      model, attempt, status: res.status, response: responsePreview(errBody),
    });
    if (res.status === 401 || res.status === 403) throw new Error('API key sai, bị hạn chế hoặc hết hạn — ' + detail);
    if (!RETRYABLE_STATUSES.has(res.status) || attempt === MAX_ATTEMPTS) throw lastErr;
    const fallbackMs = 1000 * 2 ** (attempt - 1) + Math.round(Math.random() * 400);
    const delayMs = retryDelayMs(res, errBody, fallbackMs);
    if (res.status === 429) apiCooldownUntil = Math.max(apiCooldownUntil, Date.now() + delayMs);
    const label = res.status === 429 ? 'API dịch chạm rate limit' : 'API dịch lỗi tạm thời';
    console.warn(`[dub] ${label} (lần ${attempt}/${MAX_ATTEMPTS}): ${detail} — chờ ${(delayMs / 1000).toFixed(1)}s`);
    await sleep(delayMs);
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
    if (!parsed || parsed.ok !== true) throw new Error('API không trả JSON kiểm tra hợp lệ');
    return config.translationModel;
  } catch (error) {
    logApiTest('error', 'failed', {
      model: config.translationModel, error: error && error.message ? error.message : String(error),
    });
    throw error;
  }
}

async function analyzeTerminology(plan, settings) {
  let terminology;
  try {
    const raw = await chatComplete(
      settings,
      DUB.plan.buildTerminologySystemPrompt(),
      DUB.plan.buildTerminologyUserPrompt(plan.segments),
      700,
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
        outputTokenBudget(rows, 600),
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
    raw = await chatComplete(settings, system, user, outputTokenBudget(rows, 600));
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
  const chunks = DUB.plan.chunkSegments(plan.segments, {
    maxSegments: TRANSLATE_CHUNK_SIZE,
    maxInputChars: TRANSLATE_CHUNK_INPUT_CHARS,
    maxOutputTokens: TRANSLATE_CHUNK_OUTPUT_TOKENS,
  });
  const results = new Array(chunks.length);
  const workers = Math.min(TRANSLATE_CONCURRENCY, chunks.length);
  const t0 = Date.now();
  let cursor = 0;
  let doneCount = 0;

  log(`dịch ${plan.segments.length} câu — ${chunks.length} chunk theo ngân sách ${TRANSLATE_CHUNK_SIZE} câu/${TRANSLATE_CHUNK_INPUT_CHARS} ký tự, ${workers} luồng song song`);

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
  const chunks = DUB.plan.chunkSegments(rows, {
    maxSegments: TRANSLATE_CHUNK_SIZE,
    maxInputChars: TRANSLATE_CHUNK_INPUT_CHARS,
    maxOutputTokens: TRANSLATE_CHUNK_OUTPUT_TOKENS,
  });
  const reviewed = new Map();
  let cursor = 0;
  let done = 0;

  async function worker() {
    for (let index = cursor++; index < chunks.length; index = cursor++) {
      const raw = await chatComplete(
        settings,
        DUB.plan.buildReviewSystemPrompt(settings.viSyllablesPerSec, terminology),
        DUB.plan.buildReviewUserPrompt(chunks[index]),
        reviewTokenBudget(chunks[index]),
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
    reviewTokenBudget(rows),
  );
  const replacements = new Map(DUB.plan.parseTranslationResponse(raw).map((segment) => [segment.id, segment.vi]));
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
      outputTokenBudget(rows),
    );
    const compacted = DUB.plan.parseTranslationResponse(raw);
    const originalById = new Map(current.map((segment) => [segment.id, segment.vi]));
    const replacements = new Map(compacted
      .filter((segment) => {
        const original = originalById.get(segment.id);
        return original && DUB.plan.countViSyllables(segment.vi) < DUB.plan.countViSyllables(original);
      })
      .map((segment) => [segment.id, segment.vi]));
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

function validateApiSettings(settings) {
  if (!settings.apiKey) throw new Error('Chưa nhập API key trong Cài đặt extension');
  let url;
  try { url = new URL(settings.apiBaseUrl); } catch { throw new Error('API Base URL không hợp lệ'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('API Base URL cần HTTPS, không được nhúng credential/query');
  }
  if (!settings.translationModel || !settings.ttsModel || !settings.voice) {
    throw new Error('Cần cấu hình model dịch, model TTS và voice');
  }
  const ttsSpeed = Number(settings.ttsSpeed ?? DEFAULT_SETTINGS.ttsSpeed);
  if (!Number.isFinite(ttsSpeed) || ttsSpeed < 0.7 || ttsSpeed > 1.5) {
    throw new Error('Tốc độ TTS phải nằm trong khoảng 0,7–1,5');
  }
  return url.href.replace(/\/+$/, '');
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

function ttsLanguageOptions(model) {
  const modelId = String(model || '');
  return modelId === 'namth/grok-voice-latest' || modelId.startsWith('Speakvela/ElevenLabs-TTS')
    ? { language: 'vi' }
    : {};
}

async function requestTtsAudio(text, settings, voice = settings.voice, signal = null, timeoutMs = 120000) {
  const url = `${validateApiSettings(settings)}/audio/speech`;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg, application/octet-stream',
      },
      body: JSON.stringify({
        model: settings.ttsModel,
        input: text,
        voice,
        response_format: 'mp3',
        speed: Number(settings.ttsSpeed ?? DEFAULT_SETTINGS.ttsSpeed),
        ...ttsLanguageOptions(settings.ttsModel),
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`TTS API: ${buildErrorDetail(res.status, await res.text().catch(() => ''))}`);
    const mime = (res.headers.get('content-type') || 'audio/mpeg').split(';', 1)[0];
    if (!mime.startsWith('audio/') && mime !== 'application/octet-stream') {
      throw new Error('TTS API không trả audio; kiểm tra model/voice đã chọn');
    }
    const buf = await res.arrayBuffer();
    if (!buf.byteLength) throw new Error('TTS API trả audio rỗng');
    if (buf.byteLength > TTS_MAX_AUDIO_BYTES) throw new Error('Audio TTS vượt giới hạn 32 MB');
    return { base64: arrayBufferToBase64(buf), mime };
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(signal && signal.aborted ? 'Đã huỷ tổng hợp giọng' : 'Hết thời gian chờ TTS API');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function synthesizeSegments(plan, translated, settings, signal, onWindow, onProgress) {
  validateApiSettings(settings);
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
  const worker = async () => {
    try {
      while (cursor < segments.length) {
        if (controller.signal.aborted) throw new Error('Đã huỷ tổng hợp giọng');
        const index = cursor++;
        const segment = segments[index];
        const audio = await requestTtsAudio(segment.vi, settings, settings.voice, controller.signal);
        const next = segments[index + 1];
        const plannedEnd = Number.isFinite(segment.windowEnd)
          ? segment.windowEnd
          : Number.isFinite(segment.usableSlot)
            ? segment.start + segment.usableSlot
            : next ? Math.min(segment.end, next.start) : segment.end;
        const win = {
          index,
          startSec: segment.start,
          endSec: plannedEnd,
          base64: audio.base64,
          mime: audio.mime,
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
      Array.from({ length: Math.min(TTS_CONCURRENCY, segments.length) }, worker),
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

async function runJob(msg, port) {
  const state = { controller: new AbortController() };
  jobsByPort.set(port, state);
  const settings = await loadSettings();
  validateApiSettings(settings);
  settings.shouldContinue = () => jobsByPort.has(port);
  assertPortAlive(port);
  if (!settings.apiKey) throw new Error('Chưa cấu hình API key trong Cài đặt extension');
  const reviewerSettings = settings;

  const tJob = Date.now();
  post(port, 'PROGRESS', { stage: 'plan', pct: 5, note: 'Đang dựng timeline...' });
  const plan = DUB.plan.buildPlan(msg.cues, msg.durationSec, { viSyllablesPerSec: settings.viSyllablesPerSec });
  log(`plan: ${msg.cues.length} cue -> ${plan.segments.length} câu | video ${msg.durationSec}s | model=${settings.translationModel}`);

  let terminologyDraft = { subject: '', terms: [] };
  let terminology = terminologyDraft;
  post(port, 'PROGRESS', { stage: 'terminology', pct: 8, note: 'Đang phân tích lĩnh vực và thuật ngữ...' });
  const cachedGlossary = await loadCachedGlossary(msg.videoId);
  assertPortAlive(port);
  if (cachedGlossary) {
    terminologyDraft = cachedGlossary;
    terminology = cachedGlossary;
    log(`thuật ngữ: dùng lại glossary đã lưu của bài này | ${terminology.terms.length} mục`);
  } else {
    try {
      terminologyDraft = await analyzeTerminology(plan, settings);
      terminology = terminologyDraft;
      post(port, 'PROGRESS', { stage: 'terminology', pct: 10, note: 'Đang kiểm định thuật ngữ chuyên ngành...' });
      try {
        terminology = await reviewTerminology(terminologyDraft, reviewerSettings);
        if (!DUB.plan.isUsableTerminology(terminology)) {
          terminology = terminologyDraft;
          throw new Error('bản kiểm định trả về glossary rỗng');
        }
      } catch (error) {
        console.warn('[dub] không kiểm định lại được glossary, dùng bản phân tích đầu:', error);
      }
      log(`thuật ngữ: lĩnh vực=${terminology.subject || '?'} | ${terminology.terms.length} mục`);
      await saveCachedGlossary(msg.videoId, terminology);
    } catch (error) {
      console.warn('[dub] không tạo được glossary riêng, dùng quy tắc nền:', error);
    }
  }

  assertPortAlive(port);
  post(port, 'PROGRESS', { stage: 'translate', pct: 12, note: `Đang dịch ${plan.segments.length} câu...` });
  assertPortAlive(port);
  let translated;
  try {
    translated = await translatePlan(plan, settings, terminology, (done, total) => {
      post(port, 'PROGRESS', { stage: 'translate', pct: 12 + Math.round((done / total) * 38), note: `Dịch ${done}/${total} câu` });
    });
    post(port, 'PROGRESS', { stage: 'review', pct: 49, note: 'Đang đối chiếu bản dịch với câu gốc...' });
    try {
      translated = await reviewTranslations(plan, translated, reviewerSettings, terminology, (done, total) => {
        post(port, 'PROGRESS', { stage: 'review', pct: 49 + Math.round((done / total) * 3), note: `Đang review bản dịch ${done}/${total}...` });
      });
    } catch (error) {
      console.warn('[dub] review bản dịch thất bại, giữ bản dịch đầu:', error);
    }
    try {
      translated = await enforceKeptTerms(plan, translated, reviewerSettings, terminology);
    } catch (error) {
      console.warn('[dub] không khôi phục được canonical term, giữ bản review:', error);
    }
    const beforeCompact = DUB.plan.verifyPlan(plan, translated, settings.viSyllablesPerSec).overflowCount;
    if (beforeCompact > 0) {
      post(port, 'PROGRESS', { stage: 'translate', pct: 51, note: `Đang rút gọn ${beforeCompact} câu dài...` });
      try {
        translated = await compactOverflowTranslations(plan, translated, settings, terminology);
      } catch (error) {
        console.warn('[dub] không rút gọn lại được câu dài, giữ bản dịch đầu:', error);
      }
    }
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    throw new Error('API dịch thất bại: ' + detail);
  }

  const verify = DUB.plan.verifyPlan(plan, translated, settings.viSyllablesPerSec);
  log(`verify: ${verify.overflowCount}/${verify.total} câu vượt hạn mức âm tiết`);
  if (verify.overflowCount > 0) {
    post(port, 'PROGRESS', {
      stage: 'translate', pct: 52,
      note: `${verify.overflowCount} câu còn dài — khi phát sẽ tự tăng tốc nhẹ tối đa 15% để khớp cửa sổ`,
    });
  }

  const subtitles = buildSubtitles(plan, translated);

  post(port, 'PROGRESS', { stage: 'synthesize', pct: 55, note: 'Đang gọi TTS API...' });
  assertPortAlive(port);
  const tTts = Date.now();
  const windows = [];
  await synthesizeSegments(
    plan, translated, settings, state.controller.signal,
    (win) => {
      const first = !windows.length;
      windows.push(win);
      post(port, 'WINDOW', first ? { window: win, plan, translated, subtitles } : { window: win });
    },
    (done, total) => post(port, 'PROGRESS', {
      stage: 'synthesize', pct: 55 + Math.round((done / total) * 40),
      note: `Đang tổng hợp giọng đọc — ${done}/${total} câu`,
    }),
  );
  log(`TTS xong sau ${((Date.now() - tTts) / 1000).toFixed(1)}s — ${windows.length} câu`);

  jobsByPort.delete(port);
  post(port, 'DONE', {
    plan, terminology, translated, verify, subtitles,
    windows: windows.map(({ base64, mime, ...window }) => window),
    overflowSegmentIds: [],
  });
  log(`job xong toàn bộ sau ${((Date.now() - tJob) / 1000).toFixed(1)}s`);
}

/** Chạy lại chỉ bước tổng hợp giọng, dùng bản dịch đã có (đổi giọng, không tốn lượt gọi LLM). */
async function runResynth(msg, port) {
  const state = { controller: new AbortController() };
  jobsByPort.set(port, state);
  const settings = await loadSettings();
  validateApiSettings(settings);
  assertPortAlive(port);
  const subtitles = buildSubtitles(msg.plan, msg.translated);

  post(port, 'PROGRESS', { stage: 'synthesize', pct: 10, note: 'Đang tổng hợp lại với giọng mới...' });
  const windows = [];
  await synthesizeSegments(
    msg.plan, msg.translated, { ...settings, voice: msg.voice || settings.voice }, state.controller.signal,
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
  );
  jobsByPort.delete(port);
  post(port, 'DONE', {
    plan: msg.plan, translated: msg.translated, subtitles,
    windows: windows.map(({ base64, mime, ...window }) => window),
    overflowSegmentIds: [],
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dub-job') return;
  port.onDisconnect.addListener(() => {
    const running = jobsByPort.get(port);
    if (!running) return;
    jobsByPort.delete(port);
    if (running.controller) running.controller.abort();
  });
  port.onMessage.addListener((msg) => {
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
      post(port, 'ERROR', { message: (err && err.message) ? err.message : String(err) });
    });
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_CONTENT_SETTINGS') {
    loadSettings().then((settings) => {
      const { apiKey, ...contentSettings } = settings;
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
        const allowedKeys = ['subtitlesOn', 'subtitleOffsetX', 'subtitleOffsetY', 'voice'];
        const patch = Object.fromEntries(
          Object.entries(requestedPatch).filter(([key]) => allowedKeys.includes(key)),
        );
        const settings = { ...current, ...patch };
        await chrome.storage.local.set({ settings });
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
    })();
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
  if (msg.type === 'TEST_TTS_API') {
    loadSettings()
      .then((settings) => {
        const merged = { ...settings, ...(msg.config || {}) };
        return requestTtsAudio('Xin chào, kiểm tra giọng đọc.', merged, merged.voice, null, 30000)
          .then(() => merged.ttsModel);
      })
      .then((model) => sendResponse({ ok: true, model }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.type === 'TTS_PREVIEW_API') {
    loadSettings()
      .then((settings) => requestTtsAudio(
        msg.text, { ...settings, ...(msg.config || {}) }, msg.voice || msg.config?.voice || settings.voice,
        null, msg.timeoutMs || 30000,
      ))
      .then(({ base64, mime }) => sendResponse({ ok: true, base64, mime }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  return false;
});
