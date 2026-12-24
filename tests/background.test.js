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
  const metrics = { activeLlmRequests: 0, maxConcurrentLlmRequests: 0, activeTtsRequests: 0, maxConcurrentTtsRequests: 0 };
  const context = {
    console,
    setTimeout: (fn) => setTimeout(fn, 0),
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
    if (url.includes('/chat/completions') || url.endsWith('/audio/speech')) call.body = options.body;
    calls.push(call);
    if (url.includes('/chat/completions')) {
      metrics.activeLlmRequests++;
      metrics.maxConcurrentLlmRequests = Math.max(metrics.maxConcurrentLlmRequests, metrics.activeLlmRequests);
      try {
        if (llmDelayMs) await new Promise((resolve) => setTimeout(resolve, llmDelayMs));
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
            apiBaseUrl: 'https://api.xah.io/v1',
            apiKey: 'tts-secret',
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
  port.__deliver({ type: 'START', protocol: 2, videoId: 'vid-1', durationSec, cues });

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
  assert.strictEqual(response.settings.planVersion, 'shared-api-gateway-v3');
});

test('di trú API key TTS cũ sang API key dùng chung', async () => {
  const worker = loadWorker({ jobStates: [] });
  worker.context.chrome.storage.local._data.settings.apiKey = '';
  worker.context.chrome.storage.local._data.settings.ttsApiKey = 'existing-key';
  worker.context.chrome.storage.local._data.settings.geminiApiKey = 'obsolete-key';
  worker.context.chrome.storage.local._data.settings.ttsApiUrl = 'https://api.xah.io/v1/audio/speech';
  worker.context.chrome.storage.local._data.settings.translationModel = 'gpt-4o-mini';

  const settings = await worker.context.loadSettings();

  assert.strictEqual(settings.apiKey, 'existing-key');
  assert.strictEqual(settings.translationModel, 'deepseek-v4.1-flash');
  assert.strictEqual(Object.hasOwn(settings, 'ttsApiKey'), false);
  assert.strictEqual(Object.hasOwn(settings, 'geminiApiKey'), false);
  assert.strictEqual(Object.hasOwn(settings, 'ttsApiUrl'), false);
});

test('chuyển model TTS mặc định sang route tiếng Việt nhanh hơn một lần', async () => {
  const worker = loadWorker({ jobStates: [] });
  worker.context.chrome.storage.local._data.settings.ttsModel = 'dungcsnd113/grok-tts-4k';
  delete worker.context.chrome.storage.local._data.settings.ttsModelMigrationVersion;
  delete worker.context.chrome.storage.local._data.settings.ttsSpeed;

  const settings = await worker.context.loadSettings();
  assert.strictEqual(settings.ttsModel, 'namth/grok-voice-latest');
  assert.strictEqual(settings.ttsSpeed, 1.2);
  assert.strictEqual(settings.ttsModelMigrationVersion, 2);

  worker.context.chrome.storage.local._data.settings.ttsModel = 'dungcsnd113/grok-tts-4k';
  const manuallySelected = await worker.context.loadSettings();
  assert.strictEqual(manuallySelected.ttsModel, 'dungcsnd113/grok-tts-4k');
});

test('dịch các chunk độc lập song song tối đa ba request', async () => {
  const worker = loadWorker({ jobStates: [], llmDelayMs: 10 });
  const plan = {
    segments: Array.from({ length: 75 }, (_, index) => ({
      id: index + 1, en: `Sentence ${index + 1}.`, slot: 3, budget: { target: 8, max: 10 },
    })),
  };
  const translated = await worker.context.translatePlan(plan, {
    apiBaseUrl: 'https://api.xah.io/v1', apiKey: 'key', translationModel: 'llm',
    timeoutMs: 10000, viSyllablesPerSec: 3.8,
  }, { terms: [] });

  assert.strictEqual(translated.length, 75);
  assert.strictEqual(worker.metrics.maxConcurrentLlmRequests, 3);
});

test('audio TTS gọi trực tiếp model và mang timeline segment', async () => {
  const worker = loadWorker({ jobStates: [] });
  const { received } = await runJob(worker, CUES, 20);
  const done = received.find((message) => message.type === 'DONE');
  assert.ok(done);
  const calls = worker.calls.filter((call) => call.url.endsWith('/audio/speech'));
  assert.strictEqual(calls.length, 3);
  assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer tts-secret'));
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
    apiBaseUrl: 'https://api.xah.io/v1', apiKey: 'test-key', translationModel: 'test/llm',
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
  assert.strictEqual(saved, 3.8);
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
    llmDelayMs: 40,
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
  port.__deliver({ type: 'START', protocol: 2, videoId: 'vid-1', durationSec: 20, cues: CUES });
  await new Promise((r) => setTimeout(r, 5));
  disconnect();
  await new Promise((r) => setTimeout(r, 120));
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
  port.__deliver({ type: 'START', videoId: 'vid-1', durationSec: 20, cues: CUES });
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

test('LLM chat dùng chung gateway, Bearer key và model đã cấu hình', async () => {
  const worker = loadWorker({ jobStates: [] });
  await worker.context.chatComplete({
    apiBaseUrl: 'https://custom.example/v1/',
    apiKey: 'shared-key',
    translationModel: 'test/llm',
    timeoutMs: 5000,
  }, 'system prompt', 'user prompt', 64);
  const request = worker.calls.find((call) => call.url.endsWith('/chat/completions'));
  assert.strictEqual(request.url, 'https://custom.example/v1/chat/completions');
  assert.strictEqual(request.headers.Authorization, 'Bearer shared-key');
  const body = JSON.parse(request.body);
  assert.strictEqual(body.model, 'test/llm');
  assert.deepStrictEqual(body.messages, [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'user prompt' },
  ]);
});

test('TTS request dùng Bearer key và cấu hình endpoint/model trực tiếp', async () => {
  const worker = loadWorker({ jobStates: [] });
  let response;
  worker.context.__onMessage({
    type: 'TEST_TTS_API',
    config: {
      apiBaseUrl: 'https://api.xah.io/v1',
      apiKey: 'new-provider-key',
      translationModel: 'test/llm',
      ttsModel: 'test/tts',
      voice: 'vi-voice',
    },
  }, {}, (value) => { response = value; });
  for (let i = 0; i < 20 && !response; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.strictEqual(response.ok, true);
  const request = worker.calls.find((call) => call.url.endsWith('/audio/speech'));
  assert.strictEqual(request.headers.Authorization, 'Bearer new-provider-key');
  assert.strictEqual(JSON.parse(request.body).model, 'test/tts');
  assert.strictEqual(JSON.parse(request.body).voice, 'vi-voice');
  assert.strictEqual(JSON.parse(request.body).speed, 1.2);
});

test('TTS chạy song song tối đa sáu request', async () => {
  const worker = loadWorker({ jobStates: [], ttsDelayMs: 10 });
  const plan = {
    segments: Array.from({ length: 12 }, (_, index) => ({
      id: index + 1, start: index * 2, end: (index + 1) * 2,
    })),
  };
  const translated = plan.segments.map((segment) => ({ id: segment.id, vi: `Câu số ${segment.id}.` }));
  const windows = await worker.context.synthesizeSegments(plan, translated, {
    apiBaseUrl: 'https://api.xah.io/v1', apiKey: 'key', translationModel: 'llm',
    ttsModel: 'namth/grok-voice-latest', voice: 'alloy', ttsSpeed: 1.2,
  }, new AbortController().signal);

  assert.strictEqual(windows.length, 12);
  assert.strictEqual(worker.metrics.maxConcurrentTtsRequests, 6);
});

test('TTS đánh dấu ngôn ngữ Việt cho model CKEY có tài liệu hỗ trợ', async () => {
  const worker = loadWorker({ jobStates: [] });
  const base = {
    apiBaseUrl: 'https://api.xah.io/v1', apiKey: 'key', translationModel: 'llm',
    voice: 'Ara', ttsSpeed: 1.2,
  };
  for (const ttsModel of ['namth/grok-voice-latest', 'Speakvela/ElevenLabs-TTS']) {
    await worker.context.requestTtsAudio('Xin chào', { ...base, ttsModel });
  }
  await worker.context.requestTtsAudio('Xin chào', { ...base, ttsModel: 'dungcsnd113/grok-tts-4k' });

  const bodies = worker.calls.map((call) => JSON.parse(call.body));
  assert.strictEqual(bodies[0].language, 'vi');
  assert.strictEqual(bodies[1].language, 'vi');
  assert.strictEqual(Object.hasOwn(bodies[2], 'language'), false);
});

test('TTS speed ngoài giới hạn bị từ chối', async () => {
  const worker = loadWorker({ jobStates: [] });
  await assert.rejects(
    worker.context.requestTtsAudio('test', {
      apiBaseUrl: 'https://api.xah.io/v1', apiKey: 'key', translationModel: 'llm',
      ttsModel: 'model', voice: 'voice', ttsSpeed: 1.6,
    }),
    /0,7–1,5/,
  );
});

test('API Base URL bắt buộc HTTPS', async () => {
  const worker = loadWorker({ jobStates: [] });
  await assert.rejects(
    worker.context.requestTtsAudio('test', {
      apiBaseUrl: 'http://example.com/v1', apiKey: 'key',
      translationModel: 'llm', ttsModel: 'model', voice: 'voice',
    }),
    /HTTPS/,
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
      apiBaseUrl: 'https://api.xah.io/v1',
      apiKey: 'test-key',
      translationModel: 'test/llm',
      ttsModel: 'test/model',
      voice: 'alloy',
    }, new AbortController().signal),
    /2000/,
  );
  assert.strictEqual(worker.calls.some((call) => call.url.endsWith('/audio/speech')), false);
});
