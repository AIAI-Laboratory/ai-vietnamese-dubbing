/** Popup extension — chỉnh âm thanh, voice và phụ đề; model/provider nằm trong Cài đặt. */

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
  backendMode: 'server',
  localBaseUrl: 'http://127.0.0.1:18765/v1',
  localToken: '',
  llmMode: 'disabled',
  llmBaseUrl: '',
  localTranslationModel: '',
  localVoice: 'khanh_vy',
};

const $ = (id) => document.getElementById(id);

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  const settings = { ...DEFAULTS, ...(stored.settings || {}) };
  if (settings.localBaseUrl === 'http://127.0.0.1:8765/v1') {
    settings.localBaseUrl = DEFAULTS.localBaseUrl;
    await chrome.storage.local.set({ settings });
  }
  return settings;
}

/** Chỉ cập nhật field cần thiết, giữ nguyên cấu hình provider và secrets. */
async function saveFields(patch) {
  const stored = await chrome.storage.local.get('settings');
  const settings = { ...(stored.settings || {}), ...patch };
  await chrome.storage.local.set({ settings });
}

let dirty = false;

function markDirty() {
  dirty = true;
  $('btnSavePopup').textContent = 'Lưu *';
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
  $('backendBadge').textContent = 'SERVER';
  $('backendBadge').className = 'mode-chip server';
  $('popupVoice').value = s.localVoice || DEFAULTS.localVoice;
  $('popupVoice').setAttribute('placeholder', 'Voice ID trên server');
  $('popupVoiceStatus').textContent = '10 giọng KorvaTTS (khanh_vy, quang_huy, bao_kim...).';
  $('popupVoiceStatus').className = 'status-sm';
}

async function savePopup() {
  const voice = $('popupVoice').value.trim();
  if (!voice) {
    setStatus($('popupSaveStatus'), 'Nhập Voice ID trước khi lưu.', false);
    return;
  }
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
      localVoice: voice,
    });
    dirty = false;
    button.textContent = 'Đã lưu';
    $('popupSaveStatus').textContent = 'Đã lưu. Âm lượng & phụ đề áp dụng ngay cho tab đang mở.';
    $('popupSaveStatus').className = 'status-sm ok';
    setTimeout(() => { button.textContent = 'Lưu'; }, 2200);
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
$('popupVoice').addEventListener('input', markDirty);

$('btnResetSubPos').addEventListener('click', async () => {
  await saveFields({ subtitleOffsetX: 0, subtitleOffsetY: 0 });
  const btn = $('btnResetSubPos');
  const original = btn.textContent;
  btn.textContent = 'Đã đặt lại';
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
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => new Promise((resolve) => {
          const req = indexedDB.deleteDatabase('local-ai-vi-dub');
          let settled = false;
          let blockedTimer = null;
          const finish = (result) => {
            if (settled) return;
            settled = true;
            if (blockedTimer) clearTimeout(blockedTimer);
            resolve(result);
          };
          req.onsuccess = () => finish(true);
          req.onerror = () => finish(false);
          req.onblocked = () => {
            blockedTimer = setTimeout(() => finish(false), 1500);
          };
        }),
      });
      if (results?.some((item) => item.result === true)) cleared++;
    } catch (e) { /* tab có thể không cho inject (chrome://, extension page...) — bỏ qua */ }
  }
  const glossaryStatus = glossary.ok ? 'glossary đã xoá' : 'không xoá được glossary';
  const allAudioCleared = cleared === tabs.length;
  setStatus(status, `Audio cache đã xoá trên ${cleared}/${tabs.length} tab; ${glossaryStatus}.`, allAudioCleared && glossary.ok);
}
$('btnClearCache').addEventListener('click', onClearCache);

$('btnOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());

async function checkServerHealth(settings) {
  const token = String(settings.localToken || '').trim();
  if (!token) return { ok: false, message: 'Cần pairing token của server. Mở Cài đặt.' };

  let base;
  try {
    const parsed = new URL(settings.localBaseUrl || DEFAULTS.localBaseUrl);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port
      || !['/v1', '/v1/'].includes(parsed.pathname) || parsed.username || parsed.password
      || parsed.search || parsed.hash) {
      return { ok: false, message: 'Server URL không hợp lệ. Sửa trong Cài đặt.' };
    }
    base = parsed.origin;
  } catch {
    return { ok: false, message: 'Server URL không hợp lệ. Sửa trong Cài đặt.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch(`${base}/health`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, message: 'Pairing token không khớp server. Kiểm tra trong Cài đặt.' };
    }
    if (response.status === 404) {
      return { ok: false, message: 'Không tìm thấy /health trên cổng này; kiểm tra Server URL và Docker trong Cài đặt.' };
    }
    if (!response.ok) return { ok: false, message: `Server trả HTTP ${response.status}. Mở Cài đặt để kiểm tra.` };
    const payload = await response.json();
    if (payload?.ok !== true) return { ok: false, message: 'Server chưa báo trạng thái sẵn sàng.' };
    const llmConfigured = settings.llmMode === 'openai-compatible'
      && Boolean(String(settings.llmBaseUrl || '').trim())
      && /^[A-Za-z0-9._:/+-]{1,120}$/.test(String(settings.localTranslationModel || '').trim());
    if (payload.services?.llm === false && !llmConfigured) {
      return { ok: false, message: 'Server/TTS đang chạy; hãy cấu hình LLM trong Cài đặt để bật dịch.' };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: error?.name === 'AbortError'
        ? 'Server phản hồi quá thời gian. Mở Cài đặt để kiểm tra.'
        : 'Chưa kết nối được server. Kiểm tra Docker/server và mở Cài đặt.',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  await loadControls();

  const statusEl = $('status');
  const stored = await chrome.storage.local.get('settings');
  const settings = { ...DEFAULTS, ...(stored.settings || {}) };
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const onSupportedPage = tab && SUPPORTED_PAGE_RE.test(tab.url || '');

  if (!String(settings.localToken || '').trim()) {
    statusEl.textContent = 'Cần pairing token của server. Mở Cài đặt.';
    statusEl.className = 'status err';
  } else if (!onSupportedPage) {
    statusEl.textContent = 'Mở video Coursera hoặc YouTube để dùng.';
    statusEl.className = 'status ok';
  } else {
    statusEl.textContent = 'Đang kiểm tra server…';
    statusEl.className = 'status';
    const result = await checkServerHealth(settings);
    statusEl.textContent = result.ok
      ? 'Server sẵn sàng · bật thuyết minh trong video.'
      : result.message;
    statusEl.className = result.ok ? 'status ok' : 'status err';
  }
}

main().catch((error) => {
  const statusEl = $('status');
  statusEl.textContent = `Không tải được trạng thái: ${error?.message || String(error)}`;
  statusEl.className = 'status err';
});
