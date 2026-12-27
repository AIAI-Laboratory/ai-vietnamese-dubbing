const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const optionsSource = fs.readFileSync(path.join(__dirname, '../extension/options/options.js'), 'utf8');

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.attributes = {};
    this.classList = {
      add: (name) => { if (!this.className.split(/\s+/).includes(name)) this.className += ` ${name}`; },
      remove: (name) => { this.className = this.className.split(/\s+/).filter((item) => item !== name).join(' '); },
      toggle: () => {},
    };
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  replaceChildren(...children) {
    this.children = [...children];
  }

  append(...children) {
    this.children.push(...children);
  }

  insertAdjacentElement(_position, child) {
    this.children.push(child);
  }

  querySelector(selector) {
    const match = selector.match(/^\[data-order-action="(up|down)"\]$/);
    if (!match) return null;
    const wanted = match[1];
    const visit = (node) => {
      if (node.dataset.orderAction === wanted) return node;
      for (const child of node.children) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this);
  }

  focus() {
    this.focused = true;
  }

  async dispatch(type, event = {}) {
    for (const listener of this.listeners.get(type) || []) {
      await listener({ preventDefault() {}, ...event, target: this });
    }
  }
}

function optionsHarness(initialProfiles, initialSettings = {}, { onSecondSettingsGet } = {}) {
  const elements = new Map();
  let serverProfiles = [...initialProfiles];
  let settingsGetCount = 0;
  let writeCount = 0;
  const storage = { settings: { ...initialSettings } };
  const requests = [];
  const document = {
    documentElement: { dataset: {} },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new FakeElement());
      return elements.get(id);
    },
    querySelectorAll() { return []; },
    createElement(tagName) { return new FakeElement(tagName); },
  };
  const chrome = {
    storage: {
      local: {
        async get(key) {
          if (key !== 'settings') return {};
          settingsGetCount++;
          if (settingsGetCount === 2) onSecondSettingsGet?.(storage.settings);
          return { settings: { ...storage.settings } };
        },
        async set(patch) { writeCount++; Object.assign(storage, patch); },
      },
    },
    permissions: { async contains() { return true; }, async request() { return true; } },
    runtime: { async sendMessage() { return { ok: true }; } },
  };
  const context = {
    document,
    chrome,
    DUB: { config: { planVersion: 'test-plan' } },
    window: { location: { hash: '' }, addEventListener() {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    URL,
    AbortController,
    HTMLButtonElement: FakeElement,
    fetch: async (url, options = {}) => {
      const pathname = new URL(url).pathname;
      requests.push({ url, options });
      let payload;
      if (pathname.endsWith('/config/endpoints/order')) {
        const { ids } = JSON.parse(options.body);
        serverProfiles = ids.map((id) => serverProfiles.find((profile) => profile.id === id));
        payload = { endpoints: serverProfiles };
      } else if (pathname.endsWith('/config/endpoints')) {
        payload = { endpoints: serverProfiles };
      } else if (pathname.endsWith('/health')) {
        payload = { ok: true, services: { llm: false, tts: true } };
      } else if (pathname.endsWith('/v1/models')) {
        payload = { data: [{ id: 'vieneu-v3-turbo' }] };
      } else if (pathname.endsWith('/config/llm/models')) {
        payload = { data: [{ id: 'gpt-4.1-mini' }, { id: 'ollama:latest' }] };
      } else {
        payload = {};
      }
      return { ok: true, status: 200, async text() { return JSON.stringify(payload); } };
    },
    console,
    setTimeout: () => 1,
    clearTimeout() {},
  };
  vm.runInNewContext(optionsSource, context, { filename: 'options.js' });
  return { context, elements, storage, requests, get writeCount() { return writeCount; }, get serverProfiles() { return serverProfiles; } };
}

const profile = (id, label) => ({
  id,
  label,
  service: 'llm',
  endpoint: `https://${id}.example/v1/chat/completions`,
  model: `${id}-model`,
  has_token: false,
  voices: '',
});

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('Options page did not reach the expected state');
}

test('Options migrates the previous default server port for existing settings', async () => {
  const harness = optionsHarness([], { localBaseUrl: 'http://127.0.0.1:8765/v1', localToken: 'pairing-token' });
  await waitFor(() => harness.context.document.getElementById('localBaseUrl').value === 'http://127.0.0.1:18765/v1');
  assert.equal(harness.storage.settings.localBaseUrl, 'http://127.0.0.1:18765/v1');
});

test('Options migration merges against the latest storage and preserves concurrent popup edits', async () => {
  const harness = optionsHarness([], {
    localBaseUrl: 'http://127.0.0.1:8765/v1',
    localToken: 'pairing-token',
    dubVolume: 0.8,
  }, {
    onSecondSettingsGet(settings) { settings.dubVolume = 0.35; },
  });
  await waitFor(() => harness.context.document.getElementById('localBaseUrl').value === 'http://127.0.0.1:18765/v1');

  assert.equal(harness.storage.settings.localBaseUrl, 'http://127.0.0.1:18765/v1');
  assert.equal(harness.storage.settings.dubVolume, 0.35);
});

test('changing the initial speech rate resets per-voice calibration', async () => {
  const harness = optionsHarness([{
    id: 'tts-main', label: 'VieNeu', service: 'tts', endpoint: 'local://vieneu-v3-turbo',
    model: 'vieneu-v3-turbo', voices: 'Mai Anh', has_token: false,
  }], {
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'pairing-token',
    localTtsModel: 'vieneu-v3-turbo',
    localVoice: 'Mai Anh',
    localTtsMigrationVersion: 3,
    planVersion: 'test-plan',
    viSyllablesPerSec: 3.8,
    voiceSpeechRates: { 'saved-rate': 4.4 },
  });
  await waitFor(() => harness.context.document.getElementById('viSyllablesPerSec').value === 3.8);
  harness.context.document.getElementById('viSyllablesPerSec').value = '4.1';

  await harness.context.save();

  assert.equal(Object.keys(harness.storage.settings.voiceSpeechRates).length, 0);
  assert.equal(harness.storage.settings.viSyllablesPerSec, 4.1);
});

test('Options does not rewrite settings on every normal page load', async () => {
  const harness = optionsHarness([]);
  await waitFor(() => harness.elements.get('llmMode')?.value === 'disabled');
  const writesAfterMigration = harness.writeCount;

  await harness.context.load();

  assert.equal(harness.writeCount, writesAfterMigration);
});

test('settings tabs show one focused panel and keep tab selection accessible', async () => {
  const harness = optionsHarness([]);
  harness.context.activateSettingsTab('llm');
  assert.equal(harness.elements.get('llm').hidden, false);
  assert.equal(harness.elements.get('api').hidden, true);
  assert.equal(harness.elements.get('tabLlm').attributes['aria-selected'], 'true');
  assert.equal(harness.elements.get('tabServer').attributes['aria-selected'], 'false');
  harness.context.activateSettingsTab('tts');
  assert.equal(harness.elements.get('tts').hidden, false);
  assert.equal(harness.elements.get('llm').hidden, true);
});

test('stale background API-key error tells user to reload the extension worker', async () => {
  const harness = optionsHarness([], { localToken: 'pairing-token' });
  await waitFor(() => harness.elements.get('llmMode')?.value === 'disabled');
  harness.elements.get('llmMode').value = 'openai-compatible';
  harness.elements.get('llmBaseUrl').value = 'https://provider.example/v1';
  harness.elements.get('localTranslationModel').value = 'example-model';
  harness.elements.get('llmApiKey').value = 'extension-key';
  harness.context.chrome.runtime.sendMessage = async () => ({
    ok: false,
    error: 'Chưa nhập API key trong Cài đặt extension',
  });

  await harness.context.onTestLlmApi();

  assert.match(harness.elements.get('apiStatus').textContent, /Reload SynthDub/);
});

test('server check explains that setup mode is healthy but still needs an LLM profile', async () => {
  const harness = optionsHarness([{
    ...profile('tts-vieneu', 'VieNeu'),
    service: 'tts',
    model: 'vieneu-v3-turbo',
    voices: 'Mai Anh,Quỳnh Anh',
  }], {
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'pairing-token',
    localTtsModel: 'vieneu-v3-turbo',
    localVoice: 'Mai Anh',
    localTtsMigrationVersion: 3,
  });
  await waitFor(() => harness.context.document.getElementById('localToken').value === 'pairing-token');

  await harness.context.onCheckLocalServer();

  assert.match(harness.context.document.getElementById('localServerStatus').textContent, /cấu hình LLM ở mục LLM/);
  assert.deepEqual(harness.elements.get('localVoice').children.map((option) => option.value), ['', 'Mai Anh', 'Quỳnh Anh']);
});

test('custom LLM settings save locally in extension storage without creating a server profile', async () => {
  const harness = optionsHarness([], { localToken: 'pairing-token' });
  await waitFor(() => harness.context.document.getElementById('llmMode').value === 'disabled');
  harness.elements.get('llmMode').value = 'openai-compatible';
  harness.elements.get('llmBaseUrl').value = 'https://api.openai.com/v1';
  harness.elements.get('localTranslationModel').value = 'gpt-4.1-mini';
  harness.elements.get('llmApiKey').value = 'extension-local-key';

  await harness.context.saveLlmConfig();

  assert.equal(harness.storage.settings.llmMode, 'openai-compatible');
  assert.equal(harness.storage.settings.llmBaseUrl, 'https://api.openai.com/v1');
  assert.equal(harness.storage.settings.localTranslationModel, 'gpt-4.1-mini');
  assert.equal(harness.storage.settings.llmApiKey, 'extension-local-key');
  assert.equal(harness.serverProfiles.length, 0);
  assert.match(harness.elements.get('llmConfigStatus').textContent, /không được mã hóa/);
});

test('extension loads compatible provider model IDs through the local gateway', async () => {
  const harness = optionsHarness([], {
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: 'pairing-token',
  });
  await waitFor(() => harness.elements.get('llmMode')?.value === 'disabled');
  harness.elements.get('llmMode').value = 'openai-compatible';
  harness.elements.get('llmBaseUrl').value = 'https://provider.example/v1';
  harness.elements.get('llmApiKey').value = 'extension-key';

  await harness.context.onLoadLlmModels();

  assert.equal(harness.elements.get('localTranslationModel').value, 'gpt-4.1-mini');
  assert.equal(harness.elements.get('llmModelOptions').children.length, 2);
  const request = harness.requests.find((item) => new URL(item.url).pathname === '/config/llm/models');
  assert.equal(request.options.headers.Authorization, 'Bearer pairing-token');
  assert.equal(request.options.headers['X-SynthDub-LLM-Endpoint'], 'https://provider.example/v1/chat/completions');
  assert.equal(request.options.headers['X-SynthDub-LLM-Key'], 'extension-key');
});

test('custom LLM settings reject plaintext remote providers', async () => {
  const harness = optionsHarness([]);
  await waitFor(() => harness.context.document.getElementById('llmMode').value === 'disabled');
  harness.elements.get('llmMode').value = 'openai-compatible';
  harness.elements.get('llmBaseUrl').value = 'http://provider.example/v1';
  harness.elements.get('localTranslationModel').value = 'example-model';
  await harness.context.saveLlmConfig();
  assert.match(harness.elements.get('llmConfigStatus').textContent, /HTTPS/);
  assert.equal(harness.storage.settings.llmApiKey, '');
});

test('TTS voice selector loads server-supported IDs and flags a stale voice instead of sending it', async () => {
  const ttsProfile = {
    ...profile('vieneu', 'VieNeu'),
    service: 'tts',
    model: 'vieneu-v3-turbo',
    voices: 'Mai Anh,Quỳnh Anh',
  };
  const harness = optionsHarness([ttsProfile], {
    localToken: 'pairing-token',
    localTtsModel: 'vieneu-v3-turbo',
    localVoice: 'giahuy',
    localTtsMigrationVersion: 3,
  });
  await waitFor(() => harness.elements.get('localVoice')?.value === 'giahuy');

  await harness.context.refreshEndpointProfiles();

  const voice = harness.elements.get('localVoice');
  assert.deepEqual(voice.children.map((option) => option.value), ['', 'Mai Anh', 'Quỳnh Anh', 'giahuy']);
  assert.match(harness.elements.get('localVoiceStatus').textContent, /không nằm trong danh sách của server/);
  assert.equal(await harness.context.ensureTtsVoiceSupported(), false);

  voice.value = 'Mai Anh';
  await voice.dispatch('change');
  assert.equal(await harness.context.ensureTtsVoiceSupported(), true);
  assert.match(harness.elements.get('localVoiceStatus').textContent, /được profile TTS.*hỗ trợ/);
});

test('Advanced endpoint-management tab is not exposed in the options interface', () => {
  const html = fs.readFileSync(path.join(__dirname, '../extension/options/options.html'), 'utf8');
  assert.doesNotMatch(html, /tabAdvanced|id="advanced"|endpointManagerTitle/);
  assert.match(html, /id="tabPreferences"/);
  assert.match(html, /id="toggleLocalToken"/);
});

test('KorvaTTS voice dropdown pre-populates all 10 voices before server check', async () => {
  const harness = optionsHarness([], {
    localBaseUrl: 'http://127.0.0.1:18765/v1',
    localToken: '',
  });
  await waitFor(() => harness.elements.get('localTtsModel')?.value === 'korvatts');
  const voiceOptions = harness.elements.get('localVoice').children.map((option) => option.value).filter(Boolean);
  assert.equal(voiceOptions.length, 10);
  assert.ok(voiceOptions.includes('khanh_vy'));
  assert.ok(voiceOptions.includes('quang_huy'));
});
