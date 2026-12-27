/** Chạy background.js thật trong Node với chrome/fetch giả lập. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT = path.join(__dirname, '..', 'extension');

/** OpenAI-compatible chat completion response fixture. */
function llmReply(payload, finishReason = 'stop') {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({
      choices: [{ finish_reason: finishReason, message: {
        content: typeof payload === 'string' ? payload : JSON.stringify(payload),
      } }],
    }),
  };
}

function jsonReply(payload) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  };
}

function audioReply(bytes = 32) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'audio/opus' },
    arrayBuffer: async () => new Uint8Array(bytes).fill(7).buffer,
  };
}

/** Dựng môi trường service worker giả và nạp background.js vào đó. */
function loadWorker({ jobStates, audioWindows, llmDelayMs = 0, ttsDelayMs = 0, llmHandler }) {
  const calls = [];
  const metrics = { activeLlmRequests: 0, maxConcurrentLlmRequests: 0, abortedLlmRequests: 0, activeTtsRequests: 0, maxConcurrentTtsRequests: 0, cancellationRequests: [] };
  const context = {
    console,
    setTimeout: (fn, ms = 0) => setTimeout(fn, ms),
    clearTimeout,
    AbortController,
    atob,
    btoa,
    Uint8Array,
    String,
    Math,
    Date,
    JSON,
    Promise,
    Error,
    Number,
    Object,
    Array,
    Set,
    Map,
    RegExp,
    URL,
    isNaN,
    parseInt,
  };
  context.globalThis = context;

  context.fetch = async (url, options = {}) => {
    const call = { url, method: options.method || 'GET', headers: options.headers || {} };
    if (url.includes('/chat/completions') || url.endsWith('/audio/speech') || url.endsWith('/cancel')) call.body = options.body;
    calls.push(call);
    if (url.endsWith('/cancel')) {
      metrics.cancellationRequests.push(JSON.parse(options.body).request_id);
      return jsonReply({ accepted: true, active: true });
    }
    if (url.endsWith('/health')) return jsonReply({ ok: true, status: 'ready' });
    if (url.endsWith('/v1/models')) return jsonReply({ data: [
      { id: 'qwen3-4b-q4_k_m' }, { id: 'korvatts' }, { id: 'vieneu-v3-turbo' },
      { id: 'test/llm-model' }, { id: 'test/model' }, { id: 'test/llm' }, { id: 'test/tts' },
    ] });
    if (url.includes('/chat/completions')) {
      metrics.activeLlmRequests++;
      metrics.maxConcurrentLlmRequests = Math.max(metrics.maxConcurrentLlmRequests, metrics.activeLlmRequests);
      try {
        if (llmDelayMs) {
          await new Promise((resolve, reject) => {
            const signal = options.signal;
            const timer = setTimeout(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            }, llmDelayMs);
            const onAbort = () => {
              clearTimeout(timer);
              metrics.abortedLlmRequests++;
              const error = new Error('mock request aborted');
              error.name = 'AbortError';
              reject(error);
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        const body = JSON.parse(options.body);
        const prompt = body.messages[1].content;
        const ids = [...prompt.matchAll(/^(\d+)\t/gm)].map((m) => Number(m[1]));
        if (llmHandler) {
          const response = await llmHandler({ body, prompt, ids });
          if (response) return response;
        }
        if (!ids.length) {
          return llmReply({
            subject: 'Tin học',
            terms: [{ source: 'code smell', target: 'code smell', action: 'keep' }],
          });
        }
        const unique = [...new Set(ids)];
        return llmReply({ segments: unique.map((id) => ({ id, vi: `câu số ${id}` })) });
      } finally {
        metrics.activeLlmRequests--;
      }
    }
    if (url.endsWith('/audio/speech')) {
      metrics.activeTtsRequests++;
      metrics.maxConcurrentTtsRequests = Math.max(metrics.maxConcurrentTtsRequests, metrics.activeTtsRequests);
      try {
        if (ttsDelayMs) await new Promise((resolve) => setTimeout(resolve, ttsDelayMs));
        return audioReply();
      } finally {
        metrics.activeTtsRequests--;
      }
    }
    throw new Error(`fetch không mong đợi: ${url}`);
  };

  const ports = [];
  context.chrome = {
    storage: {
      local: {
        _data: {
          settings: {
            apiBaseUrl: 'http://127.0.0.1:18765/v1',
            apiKey: '',
            localBaseUrl: 'http://127.0.0.1:18765/v1',
            localToken: 'server-secret',
            llmMode: 'openai-compatible',
            llmBaseUrl: 'https://provider.example/v1',
            llmApiKey: 'provider-secret',
            localTranslationModel: 'test/llm-model',
            localTtsModel: 'test/model',
            localVoice: 'voice-a',
            translationModel: 'test/llm-model',
            ttsModel: 'test/model',
            voice: 'voice-a',
            viSyllablesPerSec: 3.8,
            planVersion: 'gemini-v2',
            timeoutMs: 5000,
          },
        },
        async get(key) {
          return key in this._data ? { [key]: this._data[key] } : {};
        },
        async set(patch) {
          Object.assign(this._data, patch);
        },
      },
    },
    runtime: {
      onConnect: { addListener: (fn) => { context.__onConnect = fn; } },
      onMessage: { addListener: (fn) => { context.__onMessage = fn; } },
    },
  };
  context.importScripts = (...files) => {
    for (const file of files) {
      vm.runInContext(fs.readFileSync(path.join(EXT, file), 'utf8'), context, { filename: file });
    }
  };

  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(EXT, 'background.js'), 'utf8'), context, {
    filename: 'background.js',
  });
  return { context, calls, ports, metrics };
}

/** Mở một port giả và gửi START, trả về mọi message content script nhận được. */
async function runJob(worker, cues, durationSec) {
  const received = [];
  let disconnect = () => {};
  const port = {
    name: 'dub-job',
    postMessage: (msg) => received.push(msg),
    onMessage: { addListener: (fn) => { port.__deliver = fn; } },
    onDisconnect: { addListener: (fn) => { disconnect = fn; } },
  };
  worker.context.__onConnect(port);
  port.__deliver({ type: 'START', protocol: 3, videoId: 'vid-1', durationSec, cues });

  for (let i = 0; i < 400; i++) {
    if (received.some((m) => m.type === 'DONE' || m.type === 'ERROR')) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  return { received, disconnect };
}

const CUES = [
  { start: 0, end: 4, text: 'First sentence here.' },
  { start: 4, end: 9, text: 'Second sentence here.' },
  { start: 9, end: 14, text: 'Third sentence here.' },
];

const WINDOWS = [
  { index: 0, startSec: 0, endSec: 8, url: '/audio/aaaaaaaaaaaaaaaa/w0.opus', duckEnvelope: { fps: 20, data: 'AAAA' } },
  { index: 1, startSec: 8, endSec: 20, url: '/audio/aaaaaaaaaaaaaaaa/w1.opus', duckEnvelope: { fps: 20, data: 'AAAA' } },
];

test('API test logs scalar status fields instead of an unreadable object or response body', () => {
  const worker = loadWorker({});
  const errors = [];
  worker.context.console = { error: (message) => errors.push(message), log() {}, warn() {} };
  worker.context.logApiTest('error', 'HTTP failure', {
    model: 'gpt-6-luna', attempt: 1, status: 404, response: 'secret provider response',
  });
  assert.strictEqual(errors[0], '[dub] API test HTTP failure (model=gpt-6-luna, attempt=1, status=404)');
  assert.doesNotMatch(errors[0], /object Object|secret provider response/);
});

test('WAV duration parser measures actual speech length for rate calibration', () => {
  const worker = loadWorker({});
  const sampleRate = 48000;
  const dataBytes = sampleRate * 2 * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const write = (offset, text) => [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  write(0, 'RIFF');
  view.setUint32(4, buffer.byteLength - 8, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, dataBytes, true);

  assert.equal(worker.context.audioDurationFromWav(buffer), 2);
  assert.equal(worker.context.audioDurationFromWav(new ArrayBuffer(44)), null);
});

test('speech-rate calibration is independent for each TTS model and voice', async () => {
  const worker = loadWorker({});
  const base = { baseUrl: 'http://127.0.0.1:18765/v1', ttsModel: 'vieneu-v3-turbo' };
  const voiceA = { ...base, voice: 'Mai Anh' };
  const voiceB = { ...base, voice: 'Hải Đăng' };

  const first = await worker.context.saveVoiceSpeechCalibration(voiceA, 40, 10);
  const second = await worker.context.saveVoiceSpeechCalibration(voiceB, 25, 10);
  const settings = worker.context.chrome.storage.local._data.settings;

  assert.equal(first.next, 3.9);
  assert.equal(second.next, 3.2);
  assert.equal(Object.keys(settings.voiceSpeechRates).length, 2);
  assert.equal(worker.context.effectiveVoiceSpeechRate(settings, voiceA), 3.9);
  assert.equal(worker.context.effectiveVoiceSpeechRate(settings, voiceB), 3.2);
});

test('job dùng tốc độ đã học riêng cho voice khi dựng timeline', async () => {
  const worker = loadWorker({ jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }] });
  const key = JSON.stringify(['http://127.0.0.1:18765/v1', 'test/model', 'voice-a']);
  worker.context.chrome.storage.local._data.settings.voiceSpeechRates = { [key]: 4.5 };

  const { received } = await runJob(worker, CUES, 20);
  const done = received.find((message) => message.type === 'DONE');

  assert.equal(done.plan.calibration.viSyllablesPerSec, 4.5);
});

test('mỗi câu TTS được gọi trực tiếp và gửi audio sớm về content script', async () => {
  const worker = loadWorker({
    jobStates: [
      { status: 'running', progress: 0.3, windows: [] },
      { status: 'running', progress: 0.6, windows: [WINDOWS[0]] },
      { status: 'running', progress: 0.9, windows: WINDOWS },
      { status: 'done', progress: 1, windows: WINDOWS, overflowSegmentIds: [], measuredSyllablesPerSec: 4.0 },
    ],
  });
  const { received } = await runJob(worker, CUES, 20);

  const errors = received.filter((m) => m.type === 'ERROR');
  assert.deepStrictEqual(errors.map((e) => e.message), [], 'không được có ERROR');

  const windows = received.filter((m) => m.type === 'WINDOW');
  assert.strictEqual(windows.length, 3, `phải nhận 3 câu audio, nhận ${windows.length}`);
  assert.strictEqual(windows[0].window.index, 0);
  assert.ok(windows[0].window.base64, 'cửa sổ phải kèm audio đã tải');
  assert.ok(windows[0].plan, 'cửa sổ đầu phải kèm plan để dựng phụ đề');
  assert.strictEqual(windows[1].plan, undefined, 'cửa sổ sau không gửi lại plan');

  const firstWindowAt = received.indexOf(windows[0]);
  const doneAt = received.findIndex((m) => m.type === 'DONE');
  assert.ok(firstWindowAt < doneAt, 'cửa sổ đầu phải tới trước DONE');
});

test('DONE chỉ mang metadata audio, tránh gửi lại base64', async () => {
  const worker = loadWorker({
    jobStates: [
      { status: 'running', progress: 0.5, windows: [WINDOWS[0]] },
      { status: 'done', progress: 1, windows: WINDOWS, overflowSegmentIds: [2], measuredSyllablesPerSec: 4.1 },
    ],
  });
  const { received } = await runJob(worker, CUES, 20);

  const done = received.find((m) => m.type === 'DONE');
  assert.ok(done, 'phải có DONE');
  assert.strictEqual(done.windows.length, 3);
  assert.ok(done.windows.every((w) => !w.base64), 'DONE không được nhân đôi audio base64');
  assert.strictEqual(done.overflowSegmentIds.length, 0);
  assert.ok(Array.isArray(done.subtitles) && done.subtitles.length, 'DONE phải mang phụ đề');
});

test('mọi lớp dùng chung một planVersion', async () => {
  const worker = loadWorker({ jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }] });
  let response;
  worker.context.__onMessage({ type: 'GET_CONTENT_SETTINGS' }, {}, (value) => { response = value; });
  for (let i = 0; i < 20 && !response; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.strictEqual(response.ok, true);
  assert.strictEqual(response.settings.planVersion, 'shared-api-gateway-v4');
});

test('xóa provider API secrets cũ và giữ server pairing config', async () => {
  const worker = loadWorker({ jobStates: [] });
  worker.context.chrome.storage.local._data.settings.apiKey = '';
  worker.context.chrome.storage.local._data.settings.ttsApiKey = 'existing-key';
  worker.context.chrome.storage.local._data.settings.geminiApiKey = 'obsolete-key';
  worker.context.chrome.storage.local._data.settings.ttsApiUrl = 'https://api.xah.io/v1/audio/speech';
  worker.context.chrome.storage.local._data.settings.translationModel = 'gpt-4o-mini';

  const settings = await worker.context.loadSettings();

  assert.strictEqual(Object.hasOwn(settings, 'apiKey'), false);
  assert.strictEqual(settings.localToken, 'server-secret');
  assert.strictEqual(Object.hasOwn(settings, 'ttsApiKey'), false);
  assert.strictEqual(Object.hasOwn(settings, 'geminiApiKey'), false);
  assert.strictEqual(Object.hasOwn(settings, 'ttsApiUrl'), false);
});

test('migrate stored server URL from the previous default port', async () => {
  const worker = loadWorker({ jobStates: [] });
  worker.context.chrome.storage.local._data.settings.localBaseUrl = 'http://127.0.0.1:8765/v1';

  const settings = await worker.context.loadSettings();

  assert.strictEqual(settings.localBaseUrl, 'http://127.0.0.1:18765/v1');
  assert.strictEqual(worker.context.chrome.storage.local._data.settings.localBaseUrl, 'http://127.0.0.1:18765/v1');
});

test('di chuyển cấu hình cũ sang KorvaTTS và giữ voice tuỳ chỉnh', async () => {
  const worker = loadWorker({ jobStates: [] });
  worker.context.chrome.storage.local._data.settings.localTtsModel = 'zerotts-onnx';
  worker.context.chrome.storage.local._data.settings.localVoice = 'maichi';
  delete worker.context.chrome.storage.local._data.settings.localTtsMigrationVersion;

  const migrated = await worker.context.loadSettings();
  assert.strictEqual(migrated.localTtsModel, 'korvatts');
  assert.strictEqual(migrated.localVoice, 'khanh_vy');
  assert.strictEqual(migrated.localTtsMigrationVersion, 3);

  worker.context.chrome.storage.local._data.settings.localTtsModel = 'vieneu-v3-turbo';
  worker.context.chrome.storage.local._data.settings.localVoice = 'Mai Anh';
  worker.context.chrome.storage.local._data.settings.localTtsMigrationVersion = 2;
  const migratedFromTurbo = await worker.context.loadSettings();
  assert.strictEqual(migratedFromTurbo.localTtsModel, 'korvatts');
  assert.strictEqual(migratedFromTurbo.localVoice, 'khanh_vy');
  assert.strictEqual(migratedFromTurbo.localTtsMigrationVersion, 3);

  worker.context.chrome.storage.local._data.settings.localTtsModel = 'vieneu-v3-nano';
  worker.context.chrome.storage.local._data.settings.localVoice = 'Minh Quân';
  worker.context.chrome.storage.local._data.settings.localTtsMigrationVersion = 2;
  const migratedFromNano = await worker.context.loadSettings();
  assert.strictEqual(migratedFromNano.localTtsModel, 'korvatts');
  assert.strictEqual(migratedFromNano.localVoice, 'khanh_vy');
  assert.strictEqual(migratedFromNano.localTtsMigrationVersion, 3);

  worker.context.chrome.storage.local._data.settings.localVoice = 'voice-custom';
  const selectedLater = await worker.context.loadSettings();
  assert.strictEqual(selectedLater.localVoice, 'voice-custom');
});

test('loại bỏ cấu hình TTS API cũ và giữ model TTS do server quản lý', async () => {
  const worker = loadWorker({ jobStates: [] });
  worker.context.chrome.storage.local._data.settings.ttsModel = 'dungcsnd113/grok-tts-4k';
  worker.context.chrome.storage.local._data.settings.localTtsModel = 'server-tts-v1';

  const settings = await worker.context.loadSettings();
  assert.strictEqual(settings.localTtsModel, 'server-tts-v1');
  assert.strictEqual(Object.hasOwn(settings, 'ttsModel'), false);
  assert.strictEqual(Object.hasOwn(settings, 'ttsSpeed'), false);
});

test('dịch các chunk độc lập song song tối đa ba request', async () => {
  const worker = loadWorker({ jobStates: [], llmDelayMs: 10 });
  const plan = {
    segments: Array.from({ length: 75 }, (_, index) => ({
      id: index + 1, en: `Sentence ${index + 1}.`, slot: 3, budget: { target: 8, max: 10 },
    })),
  };
  const translated = await worker.context.translatePlan(plan, {
    localBaseUrl: 'http://127.0.0.1:18765/v1', localToken: 'server-key',
    llmMode: 'openai-compatible', llmBaseUrl: 'https://provider.example/v1', llmApiKey: 'provider-key',
    localTranslationModel: 'llm',
    timeoutMs: 10000, viSyllablesPerSec: 3.8,
  }, { terms: [] });

  assert.strictEqual(translated.length, 75);
  assert.strictEqual(worker.metrics.maxConcurrentLlmRequests, 3);
});

test('video dài được xử lý theo batch 2 phút, phát nối tiếp và giữ index toàn cục', async () => {
  const worker = loadWorker({ jobStates: [] });
  const cues = [
    { start: 0, end: 4, text: 'First part sentence.' },
    { start: 121, end: 125, text: 'Second part sentence.' },
  ];
  const { received } = await runJob(worker, cues, 130);
  const windows = received.filter((message) => message.type === 'WINDOW');
  const updates = received.filter((message) => message.type === 'TRANSLATION_BATCH');
  const done = received.find((message) => message.type === 'DONE');

  assert.strictEqual(windows.length, 2);
  assert.strictEqual(windows[0].window.index, 0);
  assert.strictEqual(windows[1].window.index, 1);
  assert.strictEqual(windows[0].plan.segments.length, 2);
  assert.strictEqual(updates.length, 1);
  assert.deepStrictEqual(updates[0].translated.map((row) => row.id), [2]);
  assert.strictEqual(done.translated.length, 2);
  const glossary = worker.calls.map((call) => JSON.parse(call.body || '{}'))
    .find((body) => body.max_tokens === 700);
  assert.ok(glossary.messages[1].content.includes('First part sentence.'));
  assert.ok(!glossary.messages[1].content.includes('Second part sentence.'), 'glossary không được gửi cả video dài');
  assert.ok(received.some((message) => message.note && message.note.includes('batch 1/2')));
  assert.ok(received.some((message) => message.note && message.note.includes('batch 2/2')));
  const progress = received.filter((message) => message.type === 'PROGRESS').map((message) => message.pct);
  assert.ok(progress.every((pct, index) => index === 0 || pct >= progress[index - 1]), 'tiến độ không được nhảy lùi giữa các batch');
});

test('audio TTS gọi trực tiếp model và mang timeline segment', async () => {
  const worker = loadWorker({ jobStates: [] });
  const { received } = await runJob(worker, CUES, 20);
  const done = received.find((message) => message.type === 'DONE');
  assert.ok(done);
  const calls = worker.calls.filter((call) => call.url.endsWith('/audio/speech'));
  assert.strictEqual(calls.length, 3);
  assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer server-secret'));
  assert.strictEqual(JSON.parse(calls[0].body).model, 'test/model');
  assert.strictEqual(done.windows.length, 3);
  assert.strictEqual(done.windows[0].startSec, 0);
});

test('audio và phụ đề cùng dùng khoảng lặng để câu không bị ngắt sớm', async () => {
  const worker = loadWorker({ jobStates: [] });
  const cues = [
    { start: 0, end: 2, text: 'First sentence.' },
    { start: 6, end: 8, text: 'Second sentence.' },
  ];
  const { received } = await runJob(worker, cues, 10);
  const firstWindow = received.find((message) => message.type === 'WINDOW');
  const done = received.find((message) => message.type === 'DONE');

  assert.ok(firstWindow);
  assert.ok(done);
  assert.ok(Math.abs(firstWindow.window.endSec - 5.92) < 0.01);
  assert.ok(Math.abs(firstWindow.subtitles[0].end - firstWindow.window.endSec) < 0.01);
  assert.ok(Math.abs(done.windows[1].endSec - 9.92) < 0.01);
});

test('rút gọn thêm tối đa một lượt khi câu vẫn vượt hạn mức', async () => {
  let compactionCalls = 0;
  const worker = loadWorker({
    jobStates: [],
    llmHandler: ({ body }) => {
      if (!body.messages[0].content.includes('Đây là bước rút gọn cuối')) return null;
      compactionCalls++;
      const vi = compactionCalls === 1 ? 'một hai ba' : 'hai';
      return llmReply({ segments: [{ id: 1, vi }] });
    },
  });
  const plan = {
    calibration: { viSyllablesPerSec: 3.8 },
    segments: [{
      id: 1, start: 0, end: 0.5, slot: 0.5, usableSlot: 0.5,
      en: 'A short line.', budget: { max: 2 },
    }],
  };
  const translated = [{ id: 1, vi: 'một hai ba bốn' }];
  const compacted = await worker.context.compactOverflowTranslations(plan, translated, {
    localBaseUrl: 'http://127.0.0.1:18765/v1', localToken: 'server-key',
    llmMode: 'openai-compatible', llmBaseUrl: 'https://provider.example/v1', llmApiKey: 'provider-key',
    localTranslationModel: 'test/llm',
    timeoutMs: 5000, viSyllablesPerSec: 3.8,
  }, { terms: [] });

  assert.strictEqual(compactionCalls, 2);
  assert.strictEqual(compacted[0].vi, 'hai');
});

test('không tự đổi tốc độ đọc khi API không trả số đo âm tiết', async () => {
  const worker = loadWorker({
    jobStates: [
      { status: 'done', progress: 1, windows: WINDOWS, overflowSegmentIds: [], measuredSyllablesPerSec: 4.4 },
    ],
  });
  await runJob(worker, CUES, 20);
  const saved = worker.context.chrome.storage.local._data.settings.viSyllablesPerSec;
  assert.strictEqual(saved, 3.3);
});

test('đóng tab sau khi TTS hoàn tất không gọi endpoint huỷ server', async () => {
  const worker = loadWorker({
    jobStates: [
      { status: 'running', progress: 0.4, windows: [WINDOWS[0]] },
      { status: 'done', progress: 1, windows: WINDOWS, overflowSegmentIds: [] },
    ],
  });
  const { received, disconnect } = await runJob(worker, CUES, 20);
  assert.ok(received.some((m) => m.type === 'DONE'));
  disconnect();
  await new Promise((r) => setTimeout(r, 10));
  const deletes = worker.calls.filter((c) => c.method === 'DELETE');
  assert.strictEqual(deletes.length, 0, 'không còn server job để huỷ');
});

test('đóng tab trước khi dịch xong thì không gửi request TTS', async () => {
  const worker = loadWorker({
    jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }],
    llmDelayMs: 120,
  });
  const received = [];
  let disconnect = () => {};
  const port = {
    name: 'dub-job',
    postMessage: (msg) => received.push(msg),
    onMessage: { addListener: (fn) => { port.__deliver = fn; } },
    onDisconnect: { addListener: (fn) => { disconnect = fn; } },
  };
  worker.context.__onConnect(port);
  port.__deliver({ type: 'START', protocol: 3, videoId: 'vid-1', durationSec: 20, cues: CUES });
  await new Promise((r) => setTimeout(r, 25));
  disconnect();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(worker.metrics.abortedLlmRequests >= 1, 'in-flight LLM fetch phải bị abort ngay khi port đóng');
  assert.ok(worker.metrics.cancellationRequests.length >= 1, 'gateway phải nhận yêu cầu huỷ inference đang chạy');
  const chatRequest = worker.calls.find((call) => call.url.includes('/chat/completions'));
  assert.ok(worker.metrics.cancellationRequests.includes(chatRequest.headers['X-SynthDub-Request-ID']));
  assert.strictEqual(worker.calls.some((call) => call.url.endsWith('/audio/speech')), false);
});

test('content script bản cũ bị từ chối NGAY, không tiêu tiền dịch', async () => {
  const worker = loadWorker({ jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }] });
  const received = [];
  const port = {
    name: 'dub-job',
    postMessage: (msg) => received.push(msg),
    onMessage: { addListener: (fn) => { port.__deliver = fn; } },
    onDisconnect: { addListener: () => {} },
  };
  worker.context.__onConnect(port);
  port.__deliver({ type: 'START', protocol: 2, videoId: 'vid-1', durationSec: 20, cues: CUES });
  await new Promise((r) => setTimeout(r, 30));

  const error = received.find((m) => m.type === 'ERROR');
  assert.ok(error, 'phải báo ERROR ngay');
  assert.match(error.message, /Tải lại trang/);
  assert.strictEqual(
    worker.calls.filter((c) => c.url.includes('/chat/completions')).length,
    0,
    'không được gọi API dịch khi giao thức lệch',
  );
});

test('LLM disabled không tự fallback tới profile hoặc model mặc định', async () => {
  const worker = loadWorker({ jobStates: [] });
  await assert.rejects(worker.context.chatComplete({
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'server-key',
    llmMode: 'disabled',
    localTranslationModel: 'qwen3-4b-q4_k_m',
  }, 'system', 'user', 32), /LLM đang tắt/);
  assert.equal(worker.calls.some((call) => call.url.endsWith('/chat/completions')), false);
});

test('LLM Base URL chuẩn hóa path và từ chối HTTP ngoài loopback', () => {
  const worker = loadWorker({ jobStates: [] });
  assert.equal(worker.context.normalizeLlmEndpoint('https://provider.example/v1'), 'https://provider.example/v1/chat/completions');
  assert.equal(worker.context.normalizeLlmEndpoint('https://provider.example/v1/chat/completions'), 'https://provider.example/v1/chat/completions');
  assert.throws(() => worker.context.normalizeLlmEndpoint('http://provider.example/v1'), /HTTPS/);
});

test('LLM gửi Base URL/model/key từ extension qua gateway, không gọi provider trực tiếp', async () => {
  const worker = loadWorker({ jobStates: [] });
  await worker.context.chatComplete({
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'server-key',
    llmMode: 'openai-compatible',
    llmBaseUrl: 'https://provider.example/v1',
    llmApiKey: 'provider-key',
    localTranslationModel: 'test/llm',
    timeoutMs: 5000,
  }, 'system prompt', 'user prompt', 64);
  const request = worker.calls.find((call) => call.url.endsWith('/chat/completions'));
  assert.strictEqual(request.url, 'http://127.0.0.1:18765/v1/chat/completions');
  assert.strictEqual(request.headers.Authorization, 'Bearer server-key');
  assert.strictEqual(request.headers['X-SynthDub-LLM-Endpoint'], 'https://provider.example/v1/chat/completions');
  assert.strictEqual(request.headers['X-SynthDub-LLM-Key'], 'provider-key');
  const body = JSON.parse(request.body);
  assert.strictEqual(body.model, 'test/llm');
  assert.deepStrictEqual(body.messages, [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'user prompt' },
  ]);
});

test('local mode route LLM/TTS tới localhost và tắt Qwen3 thinking cho tác vụ dịch', async () => {
  const worker = loadWorker({ jobStates: [] });
  const config = {
    backendMode: 'local',
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'local-secret',
    llmMode: 'openai-compatible',
    llmBaseUrl: 'https://provider.example/v1',
    llmApiKey: 'local-provider-key',
    localTranslationModel: 'qwen3-4b-q4_k_m',
    localTtsModel: 'vieneu-v3-turbo',
    localVoice: 'Mai Anh',
    ttsSpeed: 1,
  };

  await worker.context.chatComplete(config, 'system', 'user', 32);
  await worker.context.requestTtsAudio('Xin chào.', config);

  assert.deepStrictEqual(worker.calls.map((call) => call.url), [
    'http://127.0.0.1:18765/v1/chat/completions',
    'http://127.0.0.1:18765/v1/audio/speech',
  ]);
  assert.ok(worker.calls.every((call) => call.headers.Authorization === 'Bearer local-secret'));
  assert.strictEqual(worker.calls[0].headers['X-SynthDub-LLM-Endpoint'], 'https://provider.example/v1/chat/completions');
  assert.strictEqual(worker.calls[0].headers['X-SynthDub-LLM-Key'], 'local-provider-key');
  assert.strictEqual(worker.calls[1].headers['X-SynthDub-LLM-Key'], undefined);
  assert.strictEqual(JSON.parse(worker.calls[0].body).model, 'qwen3-4b-q4_k_m');
  assert.strictEqual(JSON.parse(worker.calls[0].body).messages[0].content, 'system');
  assert.strictEqual(JSON.parse(worker.calls[1].body).model, 'vieneu-v3-turbo');
  assert.strictEqual(JSON.parse(worker.calls[1].body).voice, 'Mai Anh');
});

test('LLM chunks use gateway policy regardless of downstream server backend', () => {
  const worker = loadWorker({ jobStates: [] });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(
    worker.context.translationChunkPolicy({ backendMode: 'local' }),
  )), { maxSegments: 25, maxInputChars: 12000, maxOutputTokens: 6300 });
  assert.strictEqual(worker.context.translationChunkPolicy({ backendMode: 'api' }).maxSegments, 25);
});

test('local server health test uses the local token and reports model IDs', async () => {
  const worker = loadWorker({ jobStates: [] });
  let response;
  worker.context.__onMessage({
    type: 'TEST_LOCAL_SERVER',
    config: {
      backendMode: 'local',
      localBaseUrl: 'http://127.0.0.1:18765/v1',
      localToken: 'pairing-token',
    },
  }, {}, (value) => { response = value; });
  for (let i = 0; i < 20 && !response; i++) await new Promise((resolve) => setTimeout(resolve, 2));

  assert.strictEqual(response.ok, true);
  assert.deepStrictEqual(Array.from(response.models), [
    'qwen3-4b-q4_k_m', 'korvatts', 'vieneu-v3-turbo', 'test/llm-model', 'test/model', 'test/llm', 'test/tts',
  ]);
  assert.deepStrictEqual(worker.calls.map((call) => call.url), [
    'http://127.0.0.1:18765/health',
    'http://127.0.0.1:18765/v1/models',
  ]);
  assert.ok(worker.calls.every((call) => call.headers.Authorization === 'Bearer pairing-token'));
});

test('local mode rejects non-loopback endpoints before making a request', async () => {
  const worker = loadWorker({ jobStates: [] });
  await assert.rejects(
    worker.context.requestTtsAudio('Xin chào.', {
      backendMode: 'local',
      localBaseUrl: 'http://192.168.1.8:8765/v1',
      localToken: 'local-secret',
      localTtsModel: 'vieneu-v3-turbo',
      localVoice: 'Mai Anh',
      ttsSpeed: 1,
    }),
    /127\.0\.0\.1/,
  );
  assert.strictEqual(worker.calls.length, 0);
});

test('local full job runs without API key and never falls back to cloud', async () => {
  const worker = loadWorker({ jobStates: [], ttsDelayMs: 2 });
  Object.assign(worker.context.chrome.storage.local._data.settings, {
    backendMode: 'local',
    apiKey: '',
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'local-secret',
    localTranslationModel: 'qwen3-4b-q4_k_m',
    localTtsModel: 'vieneu-v3-turbo',
    localVoice: 'Mai Anh',
    localTtsMigrationVersion: 3,
  });
  const { received } = await runJob(worker, CUES, 20);

  assert.ok(received.some((message) => message.type === 'DONE'));
  assert.strictEqual(received.some((message) => message.type === 'ERROR'), false);
  assert.ok(worker.calls.length > 0);
  assert.ok(worker.calls.every((call) => call.url.startsWith('http://127.0.0.1:18765/')));
  const chat = worker.calls.filter((call) => call.url.endsWith('/chat/completions'));
  assert.ok(chat.length >= 1, 'LLM phải gọi qua server gateway');
  const speech = worker.calls.filter((call) => call.url.endsWith('/audio/speech'));
  assert.ok(speech.every((call) => JSON.parse(call.body).voice === 'Mai Anh'));
  assert.strictEqual(worker.metrics.maxConcurrentTtsRequests, 1);
});

test('content settings không để lộ local token và dùng cấu hình local đang chọn', async () => {
  const worker = loadWorker({ jobStates: [] });
  Object.assign(worker.context.chrome.storage.local._data.settings, {
    backendMode: 'local',
    apiKey: 'cloud-secret',
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'local-secret',
    localTranslationModel: 'qwen3-4b-q4_k_m',
    localTtsModel: 'vieneu-v3-turbo',
    localVoice: 'Mai Anh',
    localTtsMigrationVersion: 3,
  });
  let response;
  worker.context.__onMessage({ type: 'GET_CONTENT_SETTINGS' }, {}, (value) => { response = value; });
  for (let i = 0; i < 20 && !response; i++) await new Promise((resolve) => setTimeout(resolve, 2));

  assert.strictEqual(response.ok, true);
  assert.strictEqual(Object.hasOwn(response.settings, 'apiKey'), false);
  assert.strictEqual(Object.hasOwn(response.settings, 'localToken'), false);
  assert.strictEqual(Object.hasOwn(response.settings, 'llmApiKey'), false);
  assert.strictEqual(response.settings.voice, 'Mai Anh');
  assert.strictEqual(response.settings.ttsModel, 'vieneu-v3-turbo');
});

test('TTS request chỉ gửi server pairing key và server model/voice', async () => {
  const worker = loadWorker({ jobStates: [] });
  let response;
  worker.context.__onMessage({
    type: 'TEST_TTS_API',
    config: {
      localBaseUrl: 'http://127.0.0.1:18765/v1',
      localToken: 'server-pair-key',
      localTranslationModel: 'test/llm',
      localTtsModel: 'test/tts',
      localVoice: 'vi-voice',
    },
  }, {}, (value) => { response = value; });
  for (let i = 0; i < 20 && !response; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.strictEqual(response.ok, true);
  const request = worker.calls.find((call) => call.url.endsWith('/audio/speech'));
  assert.strictEqual(request.headers.Authorization, 'Bearer server-pair-key');
  assert.strictEqual(JSON.parse(request.body).model, 'test/tts');
  assert.strictEqual(JSON.parse(request.body).voice, 'vi-voice');
  assert.strictEqual(Object.hasOwn(JSON.parse(request.body), 'speed'), false);
});

test('TTS qua gateway chỉ có một request đang chạy để tránh xếp hàng trong server', async () => {
  const worker = loadWorker({ jobStates: [], ttsDelayMs: 10 });
  const plan = {
    segments: Array.from({ length: 12 }, (_, index) => ({
      id: index + 1, start: index * 2, end: (index + 1) * 2,
    })),
  };
  const translated = plan.segments.map((segment) => ({ id: segment.id, vi: `Câu số ${segment.id}.` }));
  const windows = await worker.context.synthesizeSegments(plan, translated, {
    localBaseUrl: 'http://127.0.0.1:18765/v1', localToken: 'server-key', localTranslationModel: 'llm',
    localTtsModel: 'server-tts', localVoice: 'alloy',
  }, new AbortController().signal);

  assert.strictEqual(windows.length, 12);
  assert.strictEqual(worker.metrics.maxConcurrentTtsRequests, 1);
});

test('TTS provider-specific language options are delegated to the server', async () => {
  const worker = loadWorker({ jobStates: [] });
  await worker.context.requestTtsAudio('Xin chào', {
    localBaseUrl: 'http://127.0.0.1:18765/v1', localToken: 'server-key',
    localTranslationModel: 'llm', localTtsModel: 'server-tts', localVoice: 'vi-voice',
  });
  const body = JSON.parse(worker.calls[0].body);
  assert.strictEqual(body.model, 'server-tts');
  assert.strictEqual(body.voice, 'vi-voice');
  assert.strictEqual(Object.hasOwn(body, 'language'), false);
});

test('TTS gửi yêu cầu chuẩn tới server và dùng tốc độ server mặc định', async () => {
  const worker = loadWorker({ jobStates: [] });
  await worker.context.requestTtsAudio('test', {
    localBaseUrl: 'http://127.0.0.1:18765/v1', localToken: 'server-key',
    localTranslationModel: 'llm', localTtsModel: 'model', localVoice: 'voice',
  });
  assert.strictEqual(Object.hasOwn(JSON.parse(worker.calls[0].body), 'speed'), false);
});

test('Server URL chỉ chấp nhận loopback không có path tùy ý', async () => {
  const worker = loadWorker({ jobStates: [] });
  await assert.rejects(
    worker.context.requestTtsAudio('test', {
      localBaseUrl: 'http://example.com/v1', localToken: 'server-key',
      localTranslationModel: 'llm', localTtsModel: 'model', localVoice: 'voice',
    }),
    /127\.0\.0\.1/,
  );
});
test('nâng timeout API cũ 30 giây đã lưu lên 120 giây', async () => {
  const worker = loadWorker({ jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }] });
  worker.context.chrome.storage.local._data.settings.timeoutMs = 30000;

  const settings = await worker.context.loadSettings();

  assert.strictEqual(settings.timeoutMs, 120000);
  assert.strictEqual(worker.context.chrome.storage.local._data.settings.timeoutMs, 120000);
});

test('LLM API cắt phản hồi thì chia lại chunk lỗi', async () => {
  let returnedTruncation = false;
  const worker = loadWorker({
    jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }],
    llmHandler: ({ prompt, ids }) => {
      if (prompt.startsWith('CÂU CẦN DỊCH') && ids.length > 1 && !returnedTruncation) {
        returnedTruncation = true;
        return llmReply('{', 'length');
      }
      return null;
    },
  });
  const cues = [
    { start: 0, end: 3, text: 'Sentence alpha is ordinary.' },
    { start: 3, end: 6, text: 'Sentence beta is ordinary.' },
    { start: 6, end: 9, text: 'Sentence gamma is ordinary.' },
    { start: 9, end: 12, text: 'Sentence delta is ordinary.' },
  ];
  const { received } = await runJob(worker, cues, 20);

  assert.strictEqual(returnedTruncation, true);
  assert.ok(received.some((message) => message.type === 'DONE'));
  assert.strictEqual(received.some((message) => message.type === 'ERROR'), false);
  const translations = worker.calls
    .filter((call) => call.url.includes('/chat/completions'))
    .map((call) => JSON.parse(call.body).messages[1].content)
    .filter((prompt) => prompt.startsWith('CÂU CẦN DỊCH'));
  assert.ok(translations.length > 1, 'chunk bị cắt phải được chia nhỏ để thử lại');
  assert.strictEqual(received.find((message) => message.type === 'DONE').translated.length, 4);
});

test('LLM API dịch bù chia riêng các câu còn thiếu khi bị cắt', async () => {
  let returnedPartial = false;
  const worker = loadWorker({
    jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }],
    llmHandler: ({ prompt, ids }) => {
      if (!prompt.startsWith('CÂU CẦN DỊCH')) return null;
      if (ids.length === 4 && !returnedPartial) {
        returnedPartial = true;
        return llmReply({ segments: [{ id: ids[0], vi: 'câu số 1' }] });
      }
      if (ids.length === 3 && returnedPartial) return llmReply('{', 'length');
      return null;
    },
  });
  const cues = [
    { start: 0, end: 3, text: 'Sentence alpha is ordinary.' },
    { start: 3, end: 6, text: 'Sentence beta is ordinary.' },
    { start: 6, end: 9, text: 'Sentence gamma is ordinary.' },
    { start: 9, end: 12, text: 'Sentence delta is ordinary.' },
  ];
  const { received } = await runJob(worker, cues, 20);

  assert.ok(received.some((message) => message.type === 'DONE'));
  assert.strictEqual(received.some((message) => message.type === 'ERROR'), false);
  assert.strictEqual(received.find((message) => message.type === 'DONE').translated.length, 4);
});

test('LLM review chỉ gửi các câu có số, phủ định hoặc điều kiện', async () => {
  const worker = loadWorker({ jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }] });
  const cues = [
    { start: 0, end: 5, text: 'The value is 42.' },
    { start: 5, end: 10, text: 'We do not use this method.' },
    { start: 10, end: 15, text: 'It works well.' },
  ];
  const { received } = await runJob(worker, cues, 20);
  assert.ok(received.some((message) => message.type === 'DONE'));
  const reviewPrompts = worker.calls
    .filter((call) => call.url.includes('/chat/completions'))
    .map((call) => JSON.parse(call.body).messages[1].content)
    .filter((prompt) => prompt.startsWith('CÂU CẦN KIỂM ĐỊNH:'));

  assert.strictEqual(reviewPrompts.length, 1);
  assert.deepStrictEqual(
    [...reviewPrompts[0].matchAll(/^(\d+)\t/gm)].map((match) => Number(match[1])),
    [1, 2],
  );
});

test('bản dịch vượt giới hạn TTS bị chặn trước khi gửi request', async () => {
  const worker = loadWorker({ jobStates: [{ status: 'done', progress: 1, windows: WINDOWS }] });
  const plan = {
    videoDuration: 10,
    segments: [{ id: 1, start: 0, end: 10 }],
  };
  const translated = [{ id: 1, vi: 'x'.repeat(2001) }];

  await assert.rejects(
    worker.context.synthesizeSegments(plan, translated, {
      localBaseUrl: 'http://127.0.0.1:18765/v1',
      localToken: 'server-key',
      localTranslationModel: 'test/llm',
      localTtsModel: 'test/model',
      localVoice: 'alloy',
    }, new AbortController().signal),
    /2000/,
  );
  assert.strictEqual(worker.calls.some((call) => call.url.endsWith('/audio/speech')), false);
});

test('prefetch LLM batch sau chạy song song với TTS batch hiện tại và tiến độ không lùi', async () => {
  const timeline = [];
  const worker = loadWorker({
    jobStates: [],
    ttsDelayMs: 60,
    llmHandler: async ({ prompt }) => {
      if (prompt.startsWith('CÂU CẦN DỊCH') && prompt.includes('Second part sentence.')) {
        timeline.push('batch2-llm-start');
      }
      return null;
    },
  });
  const origFetch = worker.context.fetch;
  worker.context.fetch = async (url, options) => {
    if (String(url).endsWith('/audio/speech') && options?.body?.includes('câu số 1')) {
      timeline.push('batch1-tts-start');
      const res = await origFetch(url, options);
      timeline.push('batch1-tts-end');
      return res;
    }
    return origFetch(url, options);
  };
  const cues = [
    { start: 0, end: 4, text: 'First part sentence.' },
    { start: 40, end: 44, text: 'Second part sentence.' },
  ];
  const { received } = await runJob(worker, cues, 60);
  assert.ok(received.some((message) => message.type === 'DONE'));
  const ttsStartIdx = timeline.indexOf('batch1-tts-start');
  const ttsEndIdx = timeline.indexOf('batch1-tts-end');
  const llm2Idx = timeline.indexOf('batch2-llm-start');
  assert.ok(ttsStartIdx >= 0 && ttsEndIdx > ttsStartIdx && llm2Idx >= 0);
  assert.ok(llm2Idx < ttsEndIdx, `batch 2 LLM must prefetch before batch 1 TTS ends: ${timeline.join(' -> ')}`);
  const progress = received.filter((message) => message.type === 'PROGRESS').map((message) => message.pct);
  assert.ok(progress.every((pct, index) => index === 0 || pct >= progress[index - 1]));
});

test('fastTranslation bỏ qua review glossary và review bản dịch nhưng vẫn hoàn tất job', async () => {
  const worker = loadWorker({ jobStates: [] });
  worker.context.chrome.storage.local._data.settings.fastTranslation = true;
  const cues = [
    { start: 0, end: 5, text: 'The value is 42.' },
    { start: 5, end: 10, text: 'We do not use this method.' },
  ];
  const { received } = await runJob(worker, cues, 20);
  assert.ok(received.some((message) => message.type === 'DONE'));
  const llmPrompts = worker.calls
    .filter((call) => call.url.includes('/chat/completions'))
    .map((call) => JSON.parse(call.body).messages[1].content);
  assert.strictEqual(llmPrompts.some((p) => p.startsWith('GLOSSARY CẦN KIỂM ĐỊNH:')), false);
  assert.strictEqual(llmPrompts.some((p) => p.startsWith('CÂU CẦN KIỂM ĐỊNH:')), false);
});

test('WINDOW payload gửi kèm durationSec từ WAV header để fitRate tức thì', async () => {
  const worker = loadWorker({ jobStates: [] });
  const sampleRate = 44100;
  const dataBytes = Math.round(sampleRate * 2 * 1.5);
  const wav = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(wav);
  const putAscii = (offset, str) => { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); };
  putAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  putAscii(8, 'WAVE');
  putAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  putAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  const origFetch = worker.context.fetch;
  worker.context.fetch = async (url, options) => {
    if (String(url).endsWith('/audio/speech')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'audio/wav' : null) },
        arrayBuffer: async () => wav.slice(0),
      };
    }
    return origFetch(url, options);
  };
  const { received } = await runJob(worker, CUES, 20);
  const windows = received.filter((message) => message.type === 'WINDOW');
  assert.ok(windows.length > 0);
  assert.strictEqual(windows[0].window.durationSec, 1.5);
});

test('computeAdaptiveTtsSpeed tăng tốc nhẹ cho câu dài và giữ nguyên cho câu ngắn', async () => {
  const worker = loadWorker({ jobStates: [] });
  const fn = worker.context.computeAdaptiveTtsSpeed;
  assert.strictEqual(fn(10, 4.0, 3.3), 1.05, 'câu vừa/ngắn giữ tốc độ nền 1.05');
  const fast = fn(20, 4.0, 3.3);
  assert.ok(fast > 1.05 && fast <= 1.32, `câu dài phải tăng speed hợp lý, nhận ${fast}`);
  assert.strictEqual(fn(100, 2.0, 3.3), 1.32, 'không vượt trần 1.32');
});

test('job gửi header trace lên server và LOG_CLIENT_EVENTS chuyển tiếp tới /logs/events', async () => {
  const worker = loadWorker({ jobStates: [] });
  const { received } = await runJob(worker, CUES, 20);
  assert.ok(received.some((message) => message.type === 'DONE'));
  const ttsCall = worker.calls.find((c) => c.url.endsWith('/audio/speech'));
  assert.ok(ttsCall);
  assert.ok(ttsCall.headers['X-SynthDub-Job-ID']);
  assert.ok(ttsCall.headers['X-SynthDub-Segment-ID']);
  assert.ok(ttsCall.headers['X-SynthDub-Slot-Sec']);
  const llmCall = worker.calls.find((c) => c.url.endsWith('/chat/completions'));
  assert.ok(llmCall);
  assert.ok(llmCall.headers['X-SynthDub-Job-ID']);
  assert.ok(llmCall.headers['X-SynthDub-Stage']);
  const logCall = worker.calls.find((c) => c.url.endsWith('/logs/events'));
  assert.ok(logCall, 'job phải gửi sự kiện plan/batch/job tới /logs/events');
});

test('hiệu chỉnh tốc độ đọc được chuẩn hoá về tốc độ nền khi TTS dùng speed cao hơn', async () => {
  const worker = loadWorker({ jobStates: [] });
  const sampleRate = 44100;
  const makeWav = (durationSec) => {
    const dataBytes = Math.round(sampleRate * 2 * durationSec);
    const wav = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(wav);
    const putAscii = (offset, str) => { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); };
    putAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    putAscii(8, 'WAVE');
    putAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    putAscii(36, 'data');
    view.setUint32(40, dataBytes, true);
    return wav;
  };
  let seenSpeed = null;
  const origFetch = worker.context.fetch;
  worker.context.fetch = async (url, options) => {
    if (String(url).endsWith('/audio/speech')) {
      const parsed = JSON.parse(options.body);
      seenSpeed = parsed.speed || 1.05;
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'audio/wav' : null) },
        arrayBuffer: async () => makeWav(6.0),
      };
    }
    return origFetch(url, options);
  };
  const measured = [];
  const plan = {
    segments: [{
      id: 1, start: 0, end: 4, windowEnd: 4, usableSlot: 4, slot: 4,
      en: 'Long sentence.',
    }],
  };
  const translated = [{ id: 1, vi: Array(20).fill('từ').join(' ') }];
  await worker.context.synthesizeSegments(
    plan,
    translated,
    {
      localBaseUrl: 'http://127.0.0.1:18765/v1',
      localToken: 'server-key',
      localTranslationModel: 'test/llm',
      localTtsModel: 'korvatts',
      localVoice: 'khanh_vy',
      viSyllablesPerSec: 3.3,
    },
    new AbortController().signal,
    null,
    null,
    (syls, normDur) => measured.push({ syls, normDur }),
  );
  assert.ok(seenSpeed > 1.05, `câu dài phải gửi speed > 1.05, nhận ${seenSpeed}`);
  assert.ok(Math.abs(measured[0].normDur - (6.0 * (seenSpeed / 1.05))) < 0.01);
});

test('compactOverflowTranslations và enforceKeptTerms không ghi đè câu dịch bằng chuỗi rỗng hoặc dấu câu', async () => {
  const worker = loadWorker({
    jobStates: [],
    llmHandler: ({ body }) => {
      const sys = body.messages[0].content;
      const usr = body.messages[1].content;
      if (sys.includes('Đây là bước rút gọn cuối')) {
        return llmReply({ segments: [{ id: 1, vi: '...' }, { id: 2, vi: '   ' }] });
      }
      if (usr.includes('KHÔI PHỤC CANONICAL TERM')) {
        return llmReply({ segments: [{ id: 1, vi: '---' }] });
      }
      return null;
    },
  });
  const plan = {
    calibration: { viSyllablesPerSec: 3.3 },
    segments: [
      { id: 1, start: 0, end: 1, slot: 1, usableSlot: 1, en: 'Use gradient descent here.', budget: { max: 2 } },
      { id: 2, start: 1, end: 2, slot: 1, usableSlot: 1, en: 'A second line.', budget: { max: 2 } },
    ],
  };
  const translated = [
    { id: 1, vi: 'Dùng thuật toán hạ dốc tại đây.' },
    { id: 2, vi: 'Một câu dài cần rút gọn.' },
  ];
  const cfg = {
    localBaseUrl: 'http://127.0.0.1:18765/v1', localToken: 'server-key',
    llmMode: 'openai-compatible', llmBaseUrl: 'https://provider.example/v1', llmApiKey: 'provider-key',
    localTranslationModel: 'test/llm',
    timeoutMs: 5000, viSyllablesPerSec: 3.3,
  };
  const compacted = await worker.context.compactOverflowTranslations(plan, translated, cfg, { terms: [] });
  assert.strictEqual(compacted[0].vi, translated[0].vi);
  assert.strictEqual(compacted[1].vi, translated[1].vi);

  const enforced = await worker.context.enforceKeptTerms(
    plan,
    translated,
    cfg,
    { terms: [{ source: 'gradient descent', target: 'gradient descent', action: 'keep' }] },
  );
  assert.strictEqual(enforced[0].vi, translated[0].vi);
});
