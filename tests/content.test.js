/** Chạy content.js thật trong Node với DOM và chrome giả lập. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT = path.join(__dirname, '..', 'extension');

/** Phần tử DOM giả — chỉ những gì content.js thực sự đụng tới. */
function makeElement(tag = 'div') {
  const children = [];
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(),
    children,
    listeners,
    style: {},
    dataset: {},
    className: '',
    id: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    value: '',
    src: '',
    options: [],
    currentTime: 0,
    duration: 600,
    paused: true,
    volume: 1,
    muted: false,
    playbackRate: 1,
    preservesPitch: true,
    classList: {
      _set: new Set(),
      add(...names) { names.forEach((n) => this._set.add(n)); },
      remove(...names) { names.forEach((n) => this._set.delete(n)); },
      contains(name) { return this._set.has(name); },
    },
    appendChild(child) {
      if (child.parentElement) {
        const at = child.parentElement.children.indexOf(child);
        if (at >= 0) child.parentElement.children.splice(at, 1);
      }
      children.push(child);
      child.parentElement = el;
      return child;
    },
    remove() {
      el.removed = true;
      if (el.parentElement) {
        const at = el.parentElement.children.indexOf(el);
        if (at >= 0) el.parentElement.children.splice(at, 1);
      }
      el.parentElement = null;
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((item) => item !== fn);
    },
    getBoundingClientRect() { return { top: 0, left: 0, right: 800, bottom: 450, width: 800, height: 450 }; },
    closest() { return null; },
    querySelector(selector) {
      el.__found = el.__found || new Map();
      if (!el.__found.has(selector)) el.__found.set(selector, makeElement());
      return el.__found.get(selector);
    },
    querySelectorAll() { return []; },
    play() { el.paused = false; return Promise.resolve(); },
    pause() { el.paused = true; },
    setAttribute() {},
    getAttribute() { return null; },
    focus() {},
  };
  return el;
}

function loadContentScript({ supportedSites, llmBaseUrl = '', availableVoices = [] } = {}) {
  const created = [];
  const payloadMaps = new Set();
  class TrackingMap extends Map {
    set(key, value) {
      if (value && typeof value === 'object' && typeof value.base64 === 'string') payloadMaps.add(this);
      return super.set(key, value);
    }
  }
  const video = makeElement('video');
  video.duration = 600;
  video.paused = false;
  video.textTracks = [{
    kind: 'captions',
    language: 'en',
    mode: 'showing',
    cues: [
      { startTime: 0, endTime: 4, text: 'First sentence here.' },
      { startTime: 4, endTime: 9, text: 'Second sentence here.' },
    ],
  }];

  const body = makeElement('body');
  const context = {
    console: { log() {}, warn(...a) { context.__warnings.push(a.map(String).join(' ')); }, error(...a) { context.__warnings.push(a.map(String).join(' ')); } },
    __warnings: [],
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout,
    setInterval: (fn) => { context.__intervals.push(fn); return context.__intervals.length; },
    clearInterval: () => {},
    __intervals: [],
    atob,
    btoa,
    Uint8Array,
    Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
    URL: {
      _live: new Set(),
      createObjectURL(blob) { const u = `blob:${Math.random()}`; this._live.add(u); return u; },
      revokeObjectURL(url) { this._live.delete(url); },
    },
    AbortController,
    Audio: class { constructor(src) { this.src = src; } play() { return Promise.resolve(); } addEventListener() {} },
    Math, Date, JSON, Promise, Error, Number, Object, Array, Set, Map: TrackingMap, RegExp, String, Boolean,
    isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    indexedDB: { open() { const req = {}; setTimeout(() => req.onerror?.({}), 0); return req; } },
    location: {
      href: 'https://www.coursera.org/learn/abc/lecture/XYZ/name',
      pathname: '/learn/abc/lecture/XYZ/name',
      search: '',
    },
  };
  context.globalThis = context;
  context.window = context;
  context.addEventListener = () => {};
  context.removeEventListener = () => {};
  const documentListeners = {};
  context.document = {
    body,
    documentElement: makeElement('html'),
    fullscreenElement: null,
    createElement(tag) { const el = makeElement(tag); created.push(el); return el; },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === 'video' ? [video] : []; },
    addEventListener(type, fn) { (documentListeners[type] = documentListeners[type] || []).push(fn); },
    __fire(type) { (documentListeners[type] || []).forEach((fn) => fn({})); },
  };

  const ports = [];
  context.chrome = {
    runtime: {
      id: 'test-extension',
      async sendMessage(msg) {
        if (msg.type === 'GET_CONTENT_SETTINGS') {
          return { ok: true, settings: { voice: 'alloy', dubVolume: 1, bedVolume: 1, viSyllablesPerSec: 3.3, planVersion: 'shared-api-gateway-v4', subtitlesOn: false, subtitlesEnOn: true, supportedSites, llmBaseUrl, availableVoices } };
        }
        return { ok: true };
      },
      connect() {
        const port = {
          postMessage(msg) { port.sent.push(msg); },
          disconnect() {
            if (port.disconnected) return;
            port.disconnected = true;
            port.__disconnect?.();
          },
          disconnected: false,
          sent: [],
          onMessage: { addListener(fn) { port.__deliver = fn; } },
          onDisconnect: { addListener(fn) { port.__disconnect = fn; } },
        };
        ports.push(port);
        return port;
      },
    },
  };

  vm.createContext(context);
  for (const file of ['lib/config.js', 'lib/vtt.js', 'lib/sites.js', 'lib/windows.js', 'lib/cache.js', 'content/content.js']) {
    vm.runInContext(fs.readFileSync(path.join(EXT, file), 'utf8'), context, { filename: file });
  }
  return { context, video, ports, created, body, payloadMaps };
}

test('site bị tắt thì không gắn nút dubbing', async () => {
  const harness = loadContentScript({ supportedSites: { coursera: false, youtube: true } });
  tick(harness.context);
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(
    harness.created.some((el) => el.tagName === 'BUTTON' && /ldub-btn/.test(el.className)),
    false,
  );
});

/** Màu chấm trạng thái đang gắn trên nút Dub */
function statusOf(harness) {
  const button = harness.created.find(
    (el) => el.tagName === 'BUTTON' && /ldub-btn/.test(el.className) && el.listeners.click,
  );
  const found = [...(button?.classList?._set || [])].find((c) => c.startsWith('ldub-status-'));
  return found ? found.replace('ldub-status-', '') : null;
}

/** Bảng tiến độ có đang hiện không. */
function panelVisible(harness) {
  const overlay = harness.created.find((el) => el.className === 'ldub-overlay');
  return overlay?.__found?.get('.ldub-panel')?.hidden === false;
}

/** Chữ đang hiện trong panel nổi. */
function panelText(harness) {
  const overlay = harness.created.find((el) => el.className === 'ldub-overlay');
  return overlay?.__found?.get('.ldub-note')?.textContent || '';
}

/** Chạy toàn bộ interval đang đăng ký một lượt (mô phỏng thời gian trôi). */
function tick(context, times = 1) {
  for (let i = 0; i < times; i++) {
    for (const fn of [...context.__intervals]) fn();
  }
}

/** Đưa content script tới trạng thái đã gắn nút và mở port job. */
async function startJob(harness) {
  tick(harness.context);
  await new Promise((r) => setTimeout(r, 5));

  const dubButton = harness.created.find(
    (el) => el.tagName === 'BUTTON' && /ldub-btn/.test(el.className) && el.listeners.click,
  );
  assert.ok(dubButton, 'phải gắn được nút Dub');
  dubButton.listeners.click[0]({ preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 20));

  const port = harness.ports[0];
  assert.ok(port, 'phải mở port tới service worker');
  return port;
}

function windowMessage(index, startSec, endSec, extra = {}) {
  return {
    type: 'WINDOW',
    window: {
      index,
      startSec,
      endSec,
      base64: btoa('audio-gia'),
      mime: 'audio/opus',
      duckEnvelope: { fps: 20, data: Buffer.from([25, 25, 90, 90]).toString('base64') },
    },
    ...extra,
  };
}

const PLAN = { segments: [{ id: 1, start: 0, end: 5, en: 'Hello.' }] };
const SUBTITLES = [{ id: 1, start: 0, end: 5, vi: 'Xin chào.', en: 'Hello.' }];

test('cửa sổ đầu về là dựng được audio và chuyển sang trạng thái phát', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);

  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES, translated: [] }));
  await new Promise((r) => setTimeout(r, 10));

  const failures = harness.context.__warnings.filter((w) => /không dựng được cửa sổ/.test(w));
  assert.deepStrictEqual(failures, [], 'không được có lỗi khi dựng cửa sổ');

  const audios = harness.created.filter((el) => el.tagName === 'AUDIO');
  assert.strictEqual(audios.length, 1, 'phải tạo đúng một thẻ audio cho cửa sổ đầu');
  assert.match(audios[0].src, /^blob:/, 'audio phải trỏ vào blob đã tạo');
});

test('video dừng ở câu chưa có audio TTS rồi tự chạy khi cửa sổ đó sẵn sàng', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  const plan = { segments: [
    { id: 1, start: 0, end: 2, windowEnd: 1.8, en: 'First.' },
    { id: 2, start: 2, end: 4, windowEnd: 4, en: 'Second.' },
  ] };
  port.__deliver(windowMessage(0, 0, 1.8, { plan, subtitles: [] }));
  await new Promise((r) => setTimeout(r, 10));

  harness.video.currentTime = 2.1;
  tick(harness.context);
  assert.strictEqual(harness.video.paused, true, 'không được chạy im qua câu đang tổng hợp');

  port.__deliver(windowMessage(1, 2, 4));
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(harness.video.paused, false, 'video phải tiếp tục khi audio câu đó về');
  const audios = harness.created.filter((el) => el.tagName === 'AUDIO');
  assert.strictEqual(audios.length, 2);
  assert.strictEqual(audios[1].paused, false, 'audio mới phải được đồng bộ khi video chạy lại');
});

test('audio dài tự tăng tốc vừa phải để khớp cửa sổ phát', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 4, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));

  const audio = harness.created.find((el) => el.tagName === 'AUDIO');
  assert.ok(audio);
  audio.duration = 4.2;
  audio.listeners.loadedmetadata[0]();
  assert.strictEqual(audio.playbackRate, 1.05);

  harness.video.currentTime = 2;
  harness.video.listeners.seeked[0]();
  assert.strictEqual(audio.currentTime, 2.1, 'seek drift phải tính theo tốc độ fit của audio');
});

test('cửa sổ sau về thì thêm thẻ audio, không dựng lại từ đầu', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);

  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));
  port.__deliver(windowMessage(1, 36, 72));
  port.__deliver(windowMessage(2, 72, 120));
  await new Promise((r) => setTimeout(r, 10));

  assert.deepStrictEqual(
    harness.context.__warnings.filter((w) => /không dựng được|ReferenceError/.test(w)),
    [],
  );
  assert.strictEqual(harness.created.filter((el) => el.tagName === 'AUDIO').length, 3);
});

test('vòng đồng bộ chạy được sau khi có cửa sổ, không ném lỗi', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  port.__deliver(windowMessage(1, 36, 72));
  await new Promise((r) => setTimeout(r, 10));

  harness.video.currentTime = 40;
  harness.video.paused = false;
  tick(harness.context, 3);

  const errors = harness.context.__warnings.filter((w) => /Error|error/.test(w));
  assert.deepStrictEqual(errors, [], `vòng sync không được ném lỗi: ${errors.join(' | ')}`);
});

test('DONE không kèm audio nói rõ là lệch phiên bản, không đứng im', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);

  port.__deliver({ type: 'DONE', plan: PLAN, subtitles: SUBTITLES, windows: [] });
  await new Promise((r) => setTimeout(r, 10));

  assert.match(panelText(harness), /TTS không trả audio/);
});

test('job lỗi hiện thông báo thay vì im lặng', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver({ type: 'ERROR', message: 'server tắt' });
  await new Promise((r) => setTimeout(r, 10));

  assert.match(panelText(harness), /server tắt/);
});

test('worker mất kết nối thì content thoát loading và trả video về', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  assert.strictEqual(harness.video.paused, true);
  port.__disconnect();
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(statusOf(harness), 'error');
  assert.strictEqual(harness.video.paused, false);
});

test('rời sang video khác thì content ngắt job cũ ngay', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  harness.context.location.href = 'https://www.coursera.org/learn/abc/lecture/NEW/name';
  harness.context.location.pathname = '/learn/abc/lecture/NEW/name';
  tick(harness.context);
  assert.strictEqual(port.disconnected, true, 'port của video cũ phải đóng khi route đổi');
});

test('video kết thúc thì dừng job đang chạy và đóng port', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  harness.video.listeners.ended[0]();
  assert.strictEqual(port.disconnected, true, 'không tiếp tục dịch/TTS sau khi video kết thúc');
  assert.match(panelText(harness), /video kết thúc/);
});

test('tiến độ của phần còn lại không mở lại bảng khi đã phát được', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);

  port.__deliver({ type: 'PROGRESS', pct: 60, note: 'Đang tổng hợp giọng đọc — 10/50 câu' });
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(panelVisible(harness), true, 'lúc chưa phát được thì bảng phải hiện');

  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(panelVisible(harness), false, 'phát được rồi thì bảng phải đóng');

  for (const pct of [70, 80, 95]) {
    port.__deliver({ type: 'PROGRESS', pct, note: `Đang tổng hợp giọng đọc — ${pct}%` });
  }
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(panelVisible(harness), false, 'tiến độ phần còn lại không được che video');
});

test('chấm trạng thái đổi màu theo từng bước', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);

  assert.strictEqual(statusOf(harness), 'working');

  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(statusOf(harness), 'partial');

  port.__deliver({ type: 'PROGRESS', pct: 80, note: '40/50 câu' });
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(statusOf(harness), 'partial');

  port.__deliver({ type: 'DONE', plan: PLAN, subtitles: SUBTITLES, windows: [], overflowSegmentIds: [] });
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(statusOf(harness), 'ready');
});

test('job lỗi thì chấm chuyển đỏ', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver({ type: 'ERROR', message: 'server tắt' });
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(statusOf(harness), 'error');
});

test('đèn không được xanh lá khi job còn đang chạy', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);

  for (const pct of [12, 50, 95, 97, 99, 100]) {
    port.__deliver({ type: 'PROGRESS', pct, note: `bước ${pct}%` });
    await new Promise((r) => setTimeout(r, 2));
    assert.strictEqual(statusOf(harness), 'working', `pct=${pct} vẫn đang chạy, chưa có audio`);
  }

  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  port.__deliver({ type: 'PROGRESS', pct: 100, note: 'gần xong' });
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(statusOf(harness), 'partial');

  port.__deliver({ type: 'DONE', plan: PLAN, subtitles: SUBTITLES, windows: [], overflowSegmentIds: [] });
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(statusOf(harness), 'ready');
});

test('payload audio trong memory được giải phóng khi job hoàn tất', async () => {
  const harness = loadContentScript();
  harness.context.DUB.cache.get = async () => null;
  harness.context.DUB.cache.put = async () => {};
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal([...harness.payloadMaps][0]?.size, 1);
  port.__deliver({ type: 'DONE', plan: PLAN, translated: [], subtitles: SUBTITLES, windows: [] });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal([...harness.payloadMaps][0]?.size, 0);
});

test('cache key nhận endpoint LLM để provider khác không dùng lại audio cũ', async () => {
  const harness = loadContentScript({ llmBaseUrl: 'https://provider.example/v1' });
  let keyParts;
  harness.context.DUB.cache.get = async (parts) => { keyParts = parts; return null; };
  await startJob(harness);

  assert.equal(keyParts?.llmBaseUrl, 'https://provider.example/v1');
});

test('bản ghi cache rỗng audio không được coi là đã xong', async () => {
  const harness = loadContentScript();
  harness.context.DUB.cache.get = async () => ({ windows: [], plan: PLAN, subtitles: SUBTITLES });
  const port = await startJob(harness);

  assert.strictEqual(statusOf(harness), 'working', 'phải chạy job thật chứ không dùng cache rỗng');
  assert.ok(port.sent.some((m) => m.type === 'START'), 'phải gửi START để dịch lại');
});

/** Một phần tử rời để đóng vai "phần tử đang fullscreen". */
function makeElementForTest() {
  return makeElement('div');
}

/** Phần tử phụ đề nổi (gắn thẳng vào body, không nằm trong overlay). */
function subtitleBox(harness) {
  return harness.created.find((el) => /ldub-subtitle/.test(el.className));
}

test('rời trang video thì phụ đề biến mất cùng', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));

  const subtitle = subtitleBox(harness);
  assert.ok(subtitle, 'phải có hộp phụ đề');
  assert.strictEqual(subtitle.parentElement, harness.body, 'phụ đề gắn thẳng vào body');

  harness.context.location.pathname = '/learn/abc/quiz/KHAC';
  tick(harness.context);
  await new Promise((r) => setTimeout(r, 5));

  assert.strictEqual(subtitle.parentElement, null, 'phụ đề phải bị gỡ khỏi trang');
  assert.ok(subtitle.removed, 'và bị remove() thật sự');
});

test('vào toàn màn hình thì phụ đề chuyển vào trong phần tử fullscreen', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));

  const subtitle = subtitleBox(harness);
  assert.strictEqual(subtitle.parentElement, harness.body);

  const player = makeElementForTest();
  harness.context.document.fullscreenElement = player;
  harness.context.document.__fire('fullscreenchange');

  assert.strictEqual(subtitle.parentElement, player, 'phụ đề phải nằm trong phần tử fullscreen');

  harness.context.document.fullscreenElement = null;
  harness.context.document.__fire('fullscreenchange');
  assert.strictEqual(subtitle.parentElement, harness.body);
});

test('đang tổng hợp thì video dừng, có audio thì tự chạy lại', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  assert.strictEqual(harness.video.paused, true, 'phải dừng video trong lúc chờ audio');

  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(harness.video.paused, false, 'cửa sổ đầu về thì phải chạy tiếp');
});

test('video vốn đang dừng thì không tự chạy khi audio về', async () => {
  const harness = loadContentScript();
  harness.video.paused = true;
  const port = await startJob(harness);

  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(harness.video.paused, true, 'người xem đang dừng thì để yên');
});

test('người xem tự bấm play trong lúc chờ thì mình thôi điều khiển', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  (harness.video.listeners.play || []).forEach((fn) => fn({}));
  harness.video.paused = true;

  port.__deliver(windowMessage(0, 0, 36, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(harness.video.paused, true, 'người xem đã giành lại quyền điều khiển');
});

test('job lỗi thì trả video chạy tiếp, không để treo ở trạng thái dừng', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  assert.strictEqual(harness.video.paused, true);

  port.__deliver({ type: 'ERROR', message: 'server sập' });
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(harness.video.paused, false, 'lỗi thì phải cho xem tiếp bản gốc');
  assert.strictEqual(statusOf(harness), 'error');
});

test('video dài giới hạn số thẻ audio live trong DOM và tự hydrate lại khi tua', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  const segments = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1, start: i * 5, end: (i + 1) * 5, windowEnd: (i + 1) * 5, en: `Sentence ${i + 1}.`,
  }));
  for (let i = 0; i < 10; i++) {
    port.__deliver(windowMessage(i, i * 5, (i + 1) * 5, i === 0 ? { plan: { segments }, subtitles: [] } : {}));
  }
  await new Promise((r) => setTimeout(r, 15));

  const liveCount = () => harness.body.children.filter((el) => el.tagName === 'AUDIO').length;
  assert.ok(liveCount() <= 4, `chỉ giữ tối đa 4 thẻ audio live, thực tế=${liveCount()}`);

  harness.video.currentTime = 41;
  harness.video.listeners.seeked[0]();
  assert.ok(liveCount() <= 4, `sau khi tua vẫn phải giữ tối đa 4 thẻ audio live, thực tế=${liveCount()}`);
});

test('câu ngắn không bị kéo chậm dưới 0.90x để tránh giọng lờ đờ', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 10, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));

  const audio = harness.created.find((el) => el.tagName === 'AUDIO');
  audio.duration = 2.0;
  audio.listeners.loadedmetadata[0]();
  assert.strictEqual(audio.playbackRate, 0.9);
});

test('populateVoiceSelect mở dropdown khi server trả nhiều giọng', async () => {
  const harness = loadContentScript({ availableVoices: ['khanh_vy', 'quang_huy', 'bao_kim'] });
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 5, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));

  const controls = harness.created.find((el) => el.className === 'ldub-controls');
  const sel = controls.__found.get('.ldub-voice');
  assert.strictEqual(sel.disabled, false);
  assert.ok(sel.children.length >= 3);
});

test('tryLoadFromCache nhận diện được cache theo mảng windows', async () => {
  const harness = loadContentScript();
  harness.context.DUB.cache.get = async () => ({
    windows: [{ index: 0, startSec: 0, endSec: 4, base64: btoa('audio-gia') }],
  });
  tick(harness.context);
  await new Promise((r) => setTimeout(r, 20));
  const dubButton = harness.created.find(
    (el) => el.tagName === 'BUTTON' && /ldub-btn/.test(el.className) && el.listeners.click,
  );
  assert.match(dubButton.title, /Xem lại/);
});

test('popover có công tắc phụ đề tiếng Anh và nút đóng thông báo', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 5, { plan: PLAN, subtitles: SUBTITLES }));
  await new Promise((r) => setTimeout(r, 10));

  const overlay = harness.created.find((el) => el.className === 'ldub-overlay');
  const closeBtn = overlay.__found.get('.ldub-panel-close');
  const panel = overlay.__found.get('.ldub-panel');
  panel.hidden = false;
  closeBtn.listeners.click[0]();
  assert.strictEqual(panel.hidden, true);

  const controls = harness.created.find((el) => el.className === 'ldub-controls');
  const ccEn = controls.__found.get('.ldub-cc-en');
  assert.ok(ccEn && Array.isArray(ccEn.listeners.change));
});

test('câu dài đang đọc dở trong khoảng lặng không bị cắt ngang ở endSec', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  const plan = {
    segments: [
      { id: 1, start: 0, end: 3, windowEnd: 3, en: 'First long.' },
      { id: 2, start: 6, end: 9, windowEnd: 9, en: 'Second.' },
    ],
  };
  port.__deliver(windowMessage(0, 0, 3, { plan, subtitles: [], durationSec: 4.0 }));
  port.__deliver(windowMessage(1, 6, 9, { durationSec: 2.5 }));
  await new Promise((r) => setTimeout(r, 10));

  const audios = harness.created.filter((el) => el.tagName === 'AUDIO');
  const first = audios[0];
  first.duration = 4.0;
  first.paused = false;
  first.ended = false;
  first.currentTime = 3.2;
  harness.video.paused = false;
  harness.video.currentTime = 3.5;

  const runSync = () => tick(harness.context);
  runSync();
  assert.strictEqual(first.paused, false, 'đang đọc nốt đuôi câu trong khoảng lặng thì không được pause');
});

test('câu dài tràn <= 0.65s sang câu sau đọc nốt đuôi rồi câu sau phát từ 0', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  const plan = {
    segments: [
      { id: 1, start: 0, end: 4, windowEnd: 4, en: 'First long.' },
      { id: 2, start: 4, end: 8, windowEnd: 8, en: 'Second.' },
    ],
  };
  port.__deliver(windowMessage(0, 0, 4, { plan, subtitles: [], durationSec: 4.5 }));
  port.__deliver(windowMessage(1, 4, 8, { durationSec: 3.0 }));
  await new Promise((r) => setTimeout(r, 10));

  const audios = harness.created.filter((el) => el.tagName === 'AUDIO');
  const first = audios[0];
  const second = audios[1];
  first.duration = 4.5;
  first.playbackRate = 1.125;
  first.paused = false;
  first.ended = false;
  first.currentTime = 4.0;
  second.duration = 3.0;
  second.paused = true;
  second.ended = false;
  harness.video.paused = false;
  harness.video.currentTime = 4.1;

  const runSync = () => tick(harness.context);
  runSync();
  assert.strictEqual(first.paused, false, 'phải cho đọc nốt vài chữ cuối <= 0.65s');

  first.ended = true;
  first.paused = true;
  harness.video.currentTime = 4.5;
  runSync();
  assert.strictEqual(second.paused, false, 'câu sau phải bắt đầu phát ngay khi câu trước hết');
  assert.strictEqual(second.currentTime, 0, 'câu sau phải bắt đầu từ 0 thay vì mất đầu câu');
});

test('releaseHold gỡ listener play và không tắt vĩnh viễn synthesis hold', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  assert.strictEqual(harness.video.paused, true);
  assert.strictEqual((harness.video.listeners.play || []).length, 1);

  harness.video.listeners.play[0]({});
  assert.strictEqual((harness.video.listeners.play || []).length, 0, 'listener play phải được gỡ sau khi người dùng release');

  const plan = {
    segments: [
      { id: 1, start: 0, end: 4, windowEnd: 4, en: 'One.' },
      { id: 2, start: 4, end: 8, windowEnd: 8, en: 'Two.' },
    ],
  };
  port.__deliver(windowMessage(0, 0, 4, { plan, subtitles: [] }));
  await new Promise((r) => setTimeout(r, 10));

  harness.video.paused = false;
  harness.video.currentTime = 4.5;
  tick(harness.context);
  assert.strictEqual(harness.video.paused, true, 'gặp câu 2 chưa tổng hợp vẫn phải hold lại được');
});

test('loadedmetadata tự phát lại cửa sổ đang active và drift sync chờ readyState >= 2', async () => {
  const harness = loadContentScript();
  const port = await startJob(harness);
  port.__deliver(windowMessage(0, 0, 6, { plan: PLAN, subtitles: SUBTITLES, durationSec: 4.0 }));
  await new Promise((r) => setTimeout(r, 10));

  const audio = harness.created.find((el) => el.tagName === 'AUDIO');
  audio.paused = true;
  audio.ended = false;
  audio.readyState = 0;
  harness.video.paused = false;
  harness.video.currentTime = 2.0;

  audio.listeners.loadedmetadata[0]();
  assert.strictEqual(audio.paused, false, 'loadedmetadata phải resume audio nếu video đang chạy');

  audio.currentTime = 0.2;
  audio.readyState = 0;
  tick(harness.context);
  assert.strictEqual(audio.currentTime, 0.2, 'không seek cưỡng bức khi readyState < 2');
});
