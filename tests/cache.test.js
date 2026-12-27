const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const cacheSource = fs.readFileSync(path.join(__dirname, '../extension/lib/cache.js'), 'utf8');

function loadCache() {
  const records = new Map();
  const database = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const transaction = {};
      transaction.objectStore = () => ({
        put(record) {
          queueMicrotask(() => {
            records.set(record.key, record);
            transaction.oncomplete?.();
          });
        },
        get(key) {
          const request = {};
          queueMicrotask(() => {
            request.result = records.get(key);
            request.onsuccess?.();
          });
          return request;
        },
        getAll() {
          const request = {};
          queueMicrotask(() => {
            request.result = [...records.values()];
            request.onsuccess?.();
            queueMicrotask(() => transaction.oncomplete?.());
          });
          return request;
        },
        delete(key) { records.delete(key); },
      });
      return transaction;
    },
  };
  const context = {
    indexedDB: {
      open() {
        const request = {};
        queueMicrotask(() => {
          request.result = database;
          request.onupgradeneeded?.();
          request.onsuccess?.();
        });
        return request;
      },
    },
    Date,
    JSON,
    Promise,
    Map,
    Array,
    Math,
    queueMicrotask,
  };
  context.globalThis = context;
  vm.runInNewContext(cacheSource, context, { filename: 'cache.js' });
  return context.DUB.cache;
}

test('custom LLM endpoint is part of the audio cache identity', async () => {
  const cache = loadCache();
  const original = {
    videoId: 'video-1',
    voice: 'Mai Anh',
    apiBaseUrl: 'http://127.0.0.1:18765/v1',
    llmBaseUrl: 'https://provider-a.example/v1',
    translationModel: 'shared-model-id',
    ttsModel: 'vieneu-v3-turbo',
    viSyllablesPerSec: 3.8,
  };
  await cache.put(original, { audioBase64: 'YXVkaW8=' });

  assert.ok(await cache.get(original));
  assert.equal(await cache.get({ ...original, llmBaseUrl: 'https://provider-b.example/v1' }), null);
  assert.equal(await cache.get({ ...original, viSyllablesPerSec: 4.1 }), null);
});
