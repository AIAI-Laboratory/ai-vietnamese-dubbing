/** Popup icon extension — chỉnh playback, captions và voice; API settings nằm ở Options. */

const DEFAULTS = {
  dubVolume: 1.0,
  bedVolume: 1.0,
  subtitlesOn: false,
  subtitlesEnOn: true,
  subtitlePosition: 'bottom',
  subtitleSize: 'medium',
  subtitleColor: 'white-black',
  subtitleOffsetX: 0,
  subtitleOffsetY: 0,
  voice: 'alloy',
};

const $ = (id) => document.getElementById(id);

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(stored.settings || {}) };
}

/** Đọc bản hiện có, ghi đè đúng field trong `patch`, lưu lại nguyên object — giữ API key/giọng của options.js an toàn. */
async function saveFields(patch) {
  const stored = await chrome.storage.local.get('settings');
  const settings = { ...(stored.settings || {}), ...patch };
  await chrome.storage.local.set({ settings });
}

let dirty = false;

function markDirty() {
  dirty = true;
  $('btnSavePopup').textContent = 'Lưu thay đổi *';
  $('popupSaveStatus').textContent = 'Có thay đổi chưa lưu.';
  $('popupSaveStatus').className = 'status-sm';
}

function fillSlider(el) {
  const min = +el.min || 0, max = +el.max || 1;
  const pct = ((+el.value - min) / (max - min)) * 100;
  el.style.background = `linear-gradient(90deg, var(--accent) ${pct}%, var(--line) ${pct}%)`;
}

function setStatus(el, text, ok) {
  el.textContent = text;
  el.className = el.className.replace(/\bok\b|\berr\b/g, '').trim() + ' ' + (ok ? 'ok' : 'err');
}

async function loadControls() {
  const s = await getSettings();

  $('dubVolume').value = s.dubVolume;
  $('dubVolumeVal').textContent = (+s.dubVolume).toFixed(2);
  fillSlider($('dubVolume'));
  $('bedVolume').value = s.bedVolume;
  $('bedVolumeVal').textContent = (+s.bedVolume).toFixed(2);
  fillSlider($('bedVolume'));

  $('subtitlesOn').checked = s.subtitlesOn === true;
  $('subtitlesEnOn').checked = s.subtitlesEnOn !== false;
  $('subtitlePosition').value = s.subtitlePosition;
  $('subtitleSize').value = s.subtitleSize;
  $('subtitleColor').value = s.subtitleColor;
  $('popupVoice').value = s.voice;
  $('popupVoiceStatus').textContent = 'Nhập voice ID trong Cài đặt để đổi nhà cung cấp/giọng.';
  $('popupVoiceStatus').className = 'status-sm';
}

async function savePopup() {
  const button = $('btnSavePopup');
  button.disabled = true;
  try {
    await saveFields({
      dubVolume: +$('dubVolume').value,
      bedVolume: +$('bedVolume').value,
      subtitlesOn: $('subtitlesOn').checked,
      subtitlesEnOn: $('subtitlesEnOn').checked,
      subtitlePosition: $('subtitlePosition').value,
      subtitleSize: $('subtitleSize').value,
      subtitleColor: $('subtitleColor').value,
      voice: $('popupVoice').value,
    });
    dirty = false;
    button.textContent = 'Đã lưu thay đổi';
    $('popupSaveStatus').textContent = 'Đã lưu. Tải lại tab video để áp dụng cỡ chữ hoặc giọng mới.';
    $('popupSaveStatus').className = 'status-sm ok';
    setTimeout(() => { button.textContent = 'Lưu thay đổi'; }, 2200);
  } finally {
    button.disabled = false;
  }
}

$('bedVolume').addEventListener('input', (e) => {
  $('bedVolumeVal').textContent = (+e.target.value).toFixed(2);
  fillSlider(e.target);
  markDirty();
});

$('dubVolume').addEventListener('input', (e) => {
  $('dubVolumeVal').textContent = (+e.target.value).toFixed(2);
  fillSlider(e.target);
  markDirty();
});
$('subtitlesOn').addEventListener('change', markDirty);
$('subtitlesEnOn').addEventListener('change', markDirty);
$('subtitlePosition').addEventListener('change', markDirty);
$('subtitleSize').addEventListener('change', markDirty);
$('subtitleColor').addEventListener('change', markDirty);
$('popupVoice').addEventListener('change', markDirty);

$('btnResetSubPos').addEventListener('click', async () => {
  await saveFields({ subtitleOffsetX: 0, subtitleOffsetY: 0 });
  const btn = $('btnResetSubPos');
  const original = btn.textContent;
  btn.textContent = 'Đã đặt lại — tải lại tab video để thấy';
  $('popupSaveStatus').textContent = 'Đã đặt lại vị trí phụ đề.';
  $('popupSaveStatus').className = 'status-sm ok';
  setTimeout(() => { btn.textContent = original; }, 2500);
});
$('btnSavePopup').addEventListener('click', savePopup);

const SUPPORTED_TAB_URLS = ['https://www.coursera.org/*', 'https://www.youtube.com/*'];
const SUPPORTED_PAGE_RE = /^https:\/\/(www\.coursera\.org\/learn\/|www\.youtube\.com\/watch)/;

async function onClearCache() {
  const status = $('cacheStatus');
  const glossary = await chrome.runtime.sendMessage({ type: 'CLEAR_GLOSSARY_CACHE' })
    .catch(() => ({ ok: false }));
  const tabs = await chrome.tabs.query({ url: SUPPORTED_TAB_URLS });
  if (!tabs.length) {
    setStatus(status, glossary.ok ? 'Đã xoá glossary; mở tab video để xoá audio cache.' : 'Không xoá được cache.', glossary.ok);
    return;
  }
  let cleared = 0;
  for (const tab of tabs) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => new Promise((resolve) => {
          const req = indexedDB.deleteDatabase('local-ai-vi-dub');
          req.onsuccess = () => resolve(true);
          req.onerror = () => resolve(false);
          req.onblocked = () => resolve(false);
        }),
      });
      cleared++;
    } catch (e) { /* tab có thể không cho inject (chrome://, extension page...) — bỏ qua */ }
  }
  setStatus(status, `Đã xoá cache trên ${cleared}/${tabs.length} tab và glossary.`, cleared > 0 && glossary.ok);
}
$('btnClearCache').addEventListener('click', onClearCache);

$('btnOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());

async function main() {
  await loadControls();

  const statusEl = $('status');
  const stored = await chrome.storage.local.get('settings');
  const s = stored.settings || {};

  const missing = [];
  if (!s.apiKey && !s.ttsApiKey) missing.push('Gateway API key');

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const onSupportedPage = tab && SUPPORTED_PAGE_RE.test(tab.url || '');

  if (missing.length) {
    statusEl.textContent = 'Chưa cấu hình: ' + missing.join(', ') + '. Mở Cài đặt để thiết lập.';
    statusEl.className = 'status err';
  } else if (!onSupportedPage) {
    statusEl.textContent = 'Đã cấu hình. Mở một bài giảng Coursera hoặc video YouTube để dùng.';
    statusEl.className = 'status ok';
  } else {
    statusEl.textContent = 'Sẵn sàng — bấm nút Thuyết minh tiếng Việt nổi trên video.';
    statusEl.className = 'status ok';
  }


}

main();
