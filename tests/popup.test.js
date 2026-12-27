const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const popupSource = fs.readFileSync(path.join(__dirname, '../extension/popup/popup.js'), 'utf8');

class FakeElement {
  constructor(id) {
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.checked = false;
    this.disabled = false;
    this.min = '0';
    this.max = '1';
    this.style = {};
    this.attributes = {};
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  async dispatch(type, event = {}) {
    for (const listener of this.listeners.get(type) || []) {
      await listener({ ...event, target: this });
    }
  }
}

function popupHarness(settings, { tabUrl = 'https://www.youtube.com/watch?v=123', fetchImpl, deleteResult = true } = {}) {
  const elements = new Map();
  const saved = { settings: { ...settings } };
  const requests = [];
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new FakeElement(id));
      return elements.get(id);
    },
  };
  const chrome = {
    storage: {
      local: {
        async get(key) {
          return key === 'settings' ? { settings: { ...saved.settings } } : {};
        },
        async set(patch) {
          Object.assign(saved, patch);
        },
      },
    },
    tabs: { async query() { return [{ id: 1, url: tabUrl }]; } },
    scripting: { async executeScript() { return [{ result: deleteResult }]; } },
    runtime: { async sendMessage() { return { ok: true }; }, openOptionsPage() {} },
  };
  const context = {
    document,
    chrome,
    URL,
    AbortController,
    setTimeout: () => 1,
    clearTimeout: () => {},
    console,
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (fetchImpl) return fetchImpl(url, options);
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    },
  };
  vm.runInNewContext(popupSource, context, { filename: 'popup.js' });
  return { elements, saved, requests };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('Popup did not reach the expected state');
}

test('server-mode popup checks the pairing token and uses the server voice setting', async () => {
  const { elements, saved, requests } = popupHarness({
    backendMode: 'server',
    localBaseUrl: 'http://127.0.0.1:8765/v1',
    localToken: 'pairing-secret',
    localVoice: 'Mai Anh',
    apiKey: '',
    ttsApiKey: '',
  });

  await waitFor(() => elements.get('status')?.textContent.startsWith('Server sẵn sàng'));
  assert.equal(elements.get('backendBadge').textContent, 'SERVER');
  assert.equal(elements.get('popupVoice').value, 'Mai Anh');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:18765/health');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer pairing-secret');
  assert.equal(saved.settings.localBaseUrl, 'http://127.0.0.1:18765/v1');

  elements.get('popupVoice').value = 'Linh';
  await elements.get('btnSavePopup').dispatch('click');
  assert.equal(saved.settings.localVoice, 'Linh');
  assert.equal(saved.settings.voice, undefined);
});

test('server-mode popup asks for pairing token instead of an obsolete provider API key', async () => {
  const { elements, requests } = popupHarness({ backendMode: 'server', localToken: '', apiKey: '', ttsApiKey: '' });

  await waitFor(() => elements.get('status')?.textContent.includes('pairing token'));
  assert.match(elements.get('status').textContent, /pairing token của server/);
  assert.doesNotMatch(elements.get('status').textContent, /API key/);
  assert.equal(requests.length, 0);
});

test('popup distinguishes a running setup-only server from a ready translation service', async () => {
  const { elements } = popupHarness({
    backendMode: 'server',
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'pairing-secret',
  }, { fetchImpl: async () => ({
    ok: true,
    status: 200,
    async json() { return { ok: true, services: { llm: false, tts: true } }; },
  }) });

  await waitFor(() => elements.get('status')?.textContent.includes('cấu hình LLM trong Cài đặt'));
  assert.match(elements.get('status').className, /err/);
});

test('popup accepts LLM config saved in the extension when server has only local TTS', async () => {
  const { elements } = popupHarness({
    backendMode: 'server',
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'pairing-secret',
    llmMode: 'openai-compatible',
    llmBaseUrl: 'https://provider.example/v1',
    localTranslationModel: 'provider/model',
  }, { fetchImpl: async () => ({
    ok: true,
    status: 200,
    async json() { return { ok: true, services: { llm: false, tts: true } }; },
  }) });
  await waitFor(() => elements.get('status')?.textContent.startsWith('Server sẵn sàng'));
  assert.match(elements.get('status').className, /ok/);
});

test('popup does not count an IndexedDB deletion blocked by an open connection as cleared', async () => {
  const { elements } = popupHarness({
    localToken: 'pairing-secret',
  }, { deleteResult: false });

  await waitFor(() => elements.get('status')?.textContent.startsWith('Server sẵn sàng'));
  await elements.get('btnClearCache').dispatch('click');

  assert.match(elements.get('cacheStatus').textContent, /0\/1 tab/);
  assert.match(elements.get('cacheStatus').className, /err/);
});

test('popup explains when the configured port belongs to another service', async () => {
  const { elements } = popupHarness({
    backendMode: 'server',
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'pairing-secret',
  }, { fetchImpl: async () => ({ ok: false, status: 404 }) });

  await waitFor(() => elements.get('status')?.textContent.includes('Không tìm thấy /health'));
  assert.match(elements.get('status').textContent, /kiểm tra Server URL và Docker/);
});

test('popup reports an unreachable server instead of claiming the extension is ready', async () => {
  const { elements } = popupHarness({
    backendMode: 'server',
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'pairing-secret',
    localVoice: 'Mai Anh',
  }, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });

  await waitFor(() => elements.get('status')?.textContent.includes('Chưa kết nối được server'));
  assert.match(elements.get('status').className, /err/);
});
