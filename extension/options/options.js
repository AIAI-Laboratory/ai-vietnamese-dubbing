/** Trang cài đặt LLM/TTS API dùng chung. */

const DEFAULTS = {
  apiBaseUrl: "https://api.xah.io/v1",
  apiKey: "",
  translationModel: "deepseek-v4.1-flash",
  timeoutMs: 120000,

  ttsModel: "namth/grok-voice-latest",
  voice: "alloy",
  ttsSpeed: 1.2,
  supportedSites: { coursera: true, youtube: true },

  viSyllablesPerSec: 3.8,
  planVersion: DUB.config.planVersion,
};

const $ = (id) => document.getElementById(id);

const THEME_KEY = "ldub-theme";

function currentThemeChoice() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch (e) {
    return "system";
  }
}

function applyTheme(choice) {
  if (choice === "system") {
    delete document.documentElement.dataset.theme;
    try {
      localStorage.removeItem(THEME_KEY);
    } catch (e) {
    }
  } else {
    document.documentElement.dataset.theme = choice;
    try {
      localStorage.setItem(THEME_KEY, choice);
    } catch (e) {
    }
  }
  document.querySelectorAll("#themeSwitch button").forEach((b) => {
    b.classList.toggle("active", b.dataset.themeChoice === choice);
  });
}

document.querySelectorAll("#themeSwitch button").forEach((b) => {
  b.addEventListener("click", () => applyTheme(b.dataset.themeChoice));
});
applyTheme(currentThemeChoice());

function isAllowedApiBaseUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

let loadedSyllableRate = "";
const VOICE_PRESETS = new Set(["alloy", "Ara", "Eve", "Leo", "Rex", "Sal"]);

function selectVoiceId(value) {
  const isPreset = VOICE_PRESETS.has(value);
  $("voice").value = isPreset ? value : "__custom__";
  $("customVoice").value = isPreset ? "" : value;
  $("customVoiceWrap").hidden = isPreset;
}

function currentVoiceId() {
  return $("voice").value === "__custom__" ? $("customVoice").value.trim() : $("voice").value;
}

async function load() {
  const stored = await chrome.storage.local.get("settings");
  const s = { ...DEFAULTS, ...(stored.settings || {}) };
  s.supportedSites = { ...DEFAULTS.supportedSites, ...(s.supportedSites || {}) };
  if (!s.apiKey && s.ttsApiKey) s.apiKey = s.ttsApiKey;
  if (s.translationModel === "gpt-4o-mini") s.translationModel = DEFAULTS.translationModel;
  if (stored.settings?.ttsModelMigrationVersion !== 2) {
    if (s.ttsModel === "dungcsnd113/grok-tts-4k" || s.ttsModel === "Speakvela/ElevenLabs-TTS") {
      s.ttsModel = DEFAULTS.ttsModel;
    }
    s.ttsModelMigrationVersion = 2;
  }
  if (s.ttsSpeed === undefined) s.ttsSpeed = DEFAULTS.ttsSpeed;
  if (s.planVersion !== DEFAULTS.planVersion) {
    s.planVersion = DEFAULTS.planVersion;
    s.viSyllablesPerSec = DEFAULTS.viSyllablesPerSec;
    if (s.voice === "vi") s.voice = DEFAULTS.voice;
  }
  if (!s.apiKey) s.apiKey = "";
  delete s.geminiApiKey;
  delete s.ttsApiKey;
  delete s.ttsApiUrl;
  delete s.serverUrl;
  delete s.serverApiKey;
  delete s.model;
  delete s.reviewModel;
  delete s.sendSystemRole;
  await chrome.storage.local.set({ settings: s });
  $("apiBaseUrl").value = s.apiBaseUrl;
  $("apiKey").value = s.apiKey;
  $("translationModel").value = s.translationModel;
  $("ttsModel").value = s.ttsModel;
  selectVoiceId(s.voice);
  $("ttsSpeed").value = s.ttsSpeed;
  updateTtsSpeedLabel();

  $("siteCoursera").checked = s.supportedSites.coursera !== false;
  $("siteYoutube").checked = s.supportedSites.youtube !== false;

  $("viSyllablesPerSec").value = s.viSyllablesPerSec;
  loadedSyllableRate = String(s.viSyllablesPerSec);

}

/** Đọc bản settings hiện có rồi chỉ ghi đè các trường trang này quản — không tự bịa nguyên object mới, sẽ xoá mất phần popup.js đang giữ (âm lượng, phụ đề, cache...). */
async function save() {
  const apiBaseUrl = $("apiBaseUrl").value.trim() || DEFAULTS.apiBaseUrl;
  if (!isAllowedApiBaseUrl(apiBaseUrl)) {
    setStatus($("apiStatus"), "API Base URL phải dùng HTTPS và không chứa query/credential.", false);
    return;
  }
  if (!currentVoiceId()) {
    setStatus($("ttsApiStatus"), "Nhập Voice ID tùy chỉnh hoặc chọn preset.", false);
    return;
  }
  const apiOrigin = new URL(apiBaseUrl).origin;
  if (apiOrigin !== "https://api.xah.io") {
    const granted = await chrome.permissions.request({ origins: [`${apiOrigin}/*`] });
    if (!granted) {
      setStatus($("apiStatus"), "Chưa cấp quyền gọi host API này.", false);
      return;
    }
  }
  const stored = await chrome.storage.local.get("settings");
  const settings = {
    ...(stored.settings || {}),
    apiBaseUrl,
    apiKey: $("apiKey").value.trim(),
    translationModel: $("translationModel").value.trim(),
    timeoutMs: DEFAULTS.timeoutMs,

    ttsModel: $("ttsModel").value.trim(),
    voice: currentVoiceId(),
    ttsSpeed: Number($("ttsSpeed").value),
    supportedSites: {
      coursera: $("siteCoursera").checked,
      youtube: $("siteYoutube").checked,
    },

    planVersion: DEFAULTS.planVersion,
  };
  const typedRate = $("viSyllablesPerSec").value;
  if (typedRate !== loadedSyllableRate) {
    settings.viSyllablesPerSec = +typedRate || DEFAULTS.viSyllablesPerSec;
    loadedSyllableRate = typedRate;
  }
  delete settings.geminiApiKey;
  delete settings.ttsApiKey;
  delete settings.ttsApiUrl;
  delete settings.serverUrl;
  delete settings.serverApiKey;
  delete settings.model;
  delete settings.reviewModel;
  delete settings.sendSystemRole;
  await chrome.storage.local.set({ settings });
  $("saveStatus").textContent = "Đã lưu.";
  $("saveStatus").className = "save-status ok";
  setTimeout(() => {
    $("saveStatus").textContent = "";
    $("saveStatus").className = "save-status";
  }, 2500);
}

function setStatus(el, text, ok) {
  el.textContent = text;
  el.className =
    el.className.replace(/\bok\b|\berr\b/g, "").trim() +
    (ok === true ? " ok" : ok === false ? " err" : "");
}

function currentApiConfig() {
  return {
    apiBaseUrl: $("apiBaseUrl").value.trim() || DEFAULTS.apiBaseUrl,
    apiKey: $("apiKey").value.trim(),
    translationModel: $("translationModel").value.trim(),
    ttsModel: $("ttsModel").value.trim(),
    voice: currentVoiceId(),
    ttsSpeed: Number($("ttsSpeed").value),
    timeoutMs: DEFAULTS.timeoutMs,
  };
}

async function onTestLlmApi() {
  const status = $("apiStatus");
  const config = currentApiConfig();
  if (!config.apiKey) {
    setStatus(status, "Chưa nhập API key.", false);
    return;
  }
  if (!isAllowedApiBaseUrl(config.apiBaseUrl)) {
    setStatus(status, "API Base URL phải dùng HTTPS.", false);
    return;
  }
  setStatus(status, "Đang kiểm tra LLM API (có thể tính phí)...", null);
  const res = await chrome.runtime.sendMessage({ type: "TEST_LLM_API", config })
    .catch((error) => ({ ok: false, error: error.message || String(error) }));
  setStatus(status, res.ok ? `LLM API sẵn sàng — ${res.model}` : `Lỗi: ${res.error}`, res.ok);
}

async function onTestTtsApi() {
  const status = $("ttsApiStatus");
  const config = currentApiConfig();
  if (!config.voice) {
    setStatus(status, "Chọn hoặc nhập Voice ID trước khi kiểm tra.", false);
    return;
  }
  if (!config.apiKey) {
    setStatus(status, "Chưa nhập API key.", false);
    return;
  }
  setStatus(status, "Đang gửi câu kiểm tra TTS (có thể tính phí)...", null);
  const res = await chrome.runtime.sendMessage({ type: "TEST_TTS_API", config })
    .catch((error) => ({ ok: false, error: error.message || String(error) }));
  setStatus(status, res.ok ? `TTS API sẵn sàng — ${res.model}` : `Lỗi: ${res.error}`, res.ok);
}

const previewCache = new Map();

function playPreviewBase64(base64, mime) {
  const bytes = atob(base64);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  const blob = new Blob([arr], { type: mime || "audio/wav" });
  const audio = $("previewAudio");
  audio.hidden = false;
  if (audio.dataset.blobUrl) URL.revokeObjectURL(audio.dataset.blobUrl);
  const url = URL.createObjectURL(blob);
  audio.dataset.blobUrl = url;
  audio.src = url;
  audio.play();
}

async function onPreviewVoice() {
  const status = $("previewStatus");
  const config = currentApiConfig();
  const voice = config.voice;
  if (!voice) {
    setStatus(status, "Chọn hoặc nhập Voice ID trước khi nghe thử.", false);
    return;
  }
  const cacheKey = `${config.apiBaseUrl}|${config.ttsModel}|${voice}|${config.ttsSpeed}`;
  const cached = previewCache.get(cacheKey);
  if (cached) {
    playPreviewBase64(cached.base64, cached.mime);
    setStatus(
      status,
      "Đang phát (đã nhớ từ lần trước, không tổng hợp lại).",
      true,
    );
    return;
  }

  setStatus(status, "Đang gọi TTS API (có thể tính phí)...", true);
  const res = await chrome.runtime.sendMessage({
    type: "TTS_PREVIEW_API",
    voice,
    timeoutMs: 30000,
    text: "Hành vi của user hôm nay hơi... khó đoán: vừa mở dashboard, vừa bấm retry liên tục, rồi bảo “it works” — nhưng log vẫn đỏ.",
    config,
  }).catch((error) => ({ ok: false, error: error.message || String(error) }));
  if (!res.ok) {
    setStatus(status, "Lỗi: " + res.error, false);
    return;
  }

  previewCache.set(cacheKey, { base64: res.base64, mime: res.mime });
  playPreviewBase64(res.base64, res.mime);
  setStatus(status, "Xong — đang phát.", true);
}

function updateSettingsNavigation() {
  const currentSection = window.location.hash || "#api";
  document.querySelectorAll(".settings-nav a").forEach((link) => {
    const active = link.getAttribute("href") === currentSection;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  });
}

window.addEventListener("hashchange", updateSettingsNavigation);
updateSettingsNavigation();

function updateTtsSpeedLabel() {
  $("ttsSpeedValue").value = `${Number($("ttsSpeed").value).toFixed(2).replace(".", ",")}×`;
}

$("ttsSpeed").addEventListener("input", updateTtsSpeedLabel);
$("voice").addEventListener("change", () => {
  $("customVoiceWrap").hidden = $("voice").value !== "__custom__";
});

$("btnSave").addEventListener("click", save);
$("btnTestApi").addEventListener("click", onTestLlmApi);
$("btnCheckTtsApi").addEventListener("click", onTestTtsApi);
$("btnPreviewVoice").addEventListener("click", onPreviewVoice);

load();
