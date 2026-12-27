/** Trang cài đặt LLM/TTS API dùng chung. */

const DEFAULTS = {
  backendMode: "server",
  localBaseUrl: "http://127.0.0.1:18765/v1",
  localToken: "",
  llmMode: "disabled",
  llmBaseUrl: "",
  llmApiKey: "",
  localTranslationModel: "",
  localTtsModel: "korvatts",
  localVoice: "khanh_vy",
  timeoutMs: 120000,
  supportedSites: { coursera: true, youtube: true },

  viSyllablesPerSec: 3.3,
  fastTranslation: false,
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

function isAllowedLocalBaseUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && Boolean(url.port)
      && (url.pathname === "/v1" || url.pathname === "/v1/")
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

function normalizeLlmEndpoint(value) {
  const url = new URL(String(value || "").trim());
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("LLM Base URL phải dùng HTTPS; HTTP chỉ cho phép loopback.");
  }
  let pathname = url.pathname.replace(/\/+$/, "");
  if (!pathname.endsWith("/chat/completions")) {
    if (!pathname || pathname === "/") pathname = "/v1";
    pathname += "/chat/completions";
  }
  return `${url.origin}${pathname}`;
}

function validateLlmForm() {
  const mode = $("llmMode").value;
  const baseUrl = $("llmBaseUrl").value.trim();
  const model = $("localTranslationModel").value.trim();
  const apiKey = $("llmApiKey").value.trim();
  if (mode === "disabled") return { mode, baseUrl, model, apiKey };
  if (mode !== "openai-compatible") throw new Error("Chọn chế độ LLM hợp lệ.");
  if (!baseUrl) throw new Error("Nhập API Base URL của provider.");
  normalizeLlmEndpoint(baseUrl);
  if (!/^[A-Za-z0-9._:/+-]{1,120}$/.test(model)) throw new Error("Model ID gồm 1–120 ký tự: chữ, số, ., _, :, /, + hoặc -.");
  if (/[\r\n]/.test(apiKey)) throw new Error("API key không được chứa xuống dòng.");
  return { mode, baseUrl, model, apiKey };
}

function updateLlmModeFields() {
  const disabled = $("llmMode").value === "disabled";
  for (const id of ["llmBaseUrl", "localTranslationModel", "llmApiKey", "btnLoadLlmModels"]) $(id).disabled = disabled;
}

let loadedSyllableRate = "";
function currentProviderVoice() {
  return $("localVoice").value.trim();
}

const KORVA_DEFAULT_VOICES = [
  "khanh_vy", "bao_kim", "ngoc_huyen", "phuong_linh", "quynh_nhu",
  "gia_bao", "hoang_nam", "huu_dat", "quang_huy", "thanh_phong",
];

function populateTtsVoiceOptions(preferredVoice = currentProviderVoice()) {
  const select = $("localVoice");
  const model = $("localTtsModel").value.trim() || DEFAULTS.localTtsModel;
  const ttsProfiles = endpointProfiles.filter((profile) => profile.service === "tts");
  const matchingProfile = ttsProfiles.find((profile) => profile.model === model);
  const allVoices = [...new Set(ttsProfiles.flatMap((profile) => String(profile.voices || "").split(",").map((voice) => voice.trim()).filter(Boolean)))];
  const availableVoices = matchingProfile
    ? String(matchingProfile.voices || "").split(",").map((voice) => voice.trim()).filter(Boolean)
    : allVoices;
  const selected = String(preferredVoice || "").trim();
  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = matchingProfile ? "Chọn voice…" : (model === "korvatts" ? "Chọn giọng KorvaTTS…" : "Kiểm tra server để tải voice…");
  select.append(placeholder);

  const choices = endpointProfilesLoaded && ttsProfiles.length
    ? availableVoices
    : (model === "korvatts"
      ? [...new Set([...KORVA_DEFAULT_VOICES, selected].filter(Boolean))]
      : [...new Set([selected, DEFAULTS.localVoice].filter(Boolean))]);
  for (const voice of choices) {
    const option = document.createElement("option");
    option.value = voice;
    option.textContent = voice;
    select.append(option);
  }
  if (selected && !choices.includes(selected)) {
    const invalidOption = document.createElement("option");
    invalidOption.value = selected;
    invalidOption.textContent = endpointProfilesLoaded
      ? `${selected} — không được server hỗ trợ`
      : `${selected} — chưa xác minh`;
    select.append(invalidOption);
  }
  const autoSelect = preferredVoice === "" && endpointProfilesLoaded && matchingProfile && availableVoices.length
    ? availableVoices[0]
    : (selected || (choices.includes(DEFAULTS.localVoice) ? DEFAULTS.localVoice : (matchingProfile && availableVoices.length ? availableVoices[0] : "")));
  select.value = autoSelect;

  const status = $("localVoiceStatus");
  if (endpointProfilesLoaded && !matchingProfile) {
    setStatus(status, `Server chưa có TTS profile cho model “${model}”.`, false);
  } else if (endpointProfilesLoaded && autoSelect && !availableVoices.includes(autoSelect)) {
    setStatus(status, `Voice “${autoSelect}” không nằm trong danh sách của server. Chọn voice từ danh sách để tiếp tục.`, false);
  } else if (endpointProfilesLoaded && autoSelect) {
    setStatus(status, "Voice được profile TTS trên server hỗ trợ.", true);
  } else if (endpointProfilesLoaded) {
    setStatus(status, "Chọn một voice do server cung cấp.", null);
  } else {
    setStatus(status, "Kiểm tra kết nối để tải danh sách voice hợp lệ từ server.", null);
  }
}

async function load() {
  const stored = await chrome.storage.local.get("settings");
  const originalSettings = stored.settings || {};
  const s = { ...DEFAULTS, ...originalSettings };
  if (s.localBaseUrl === "http://127.0.0.1:8765/v1") s.localBaseUrl = DEFAULTS.localBaseUrl;
  s.supportedSites = { ...DEFAULTS.supportedSites, ...(s.supportedSites || {}) };
  if (!s.llmBaseUrl && s.localTranslationModel === "qwen3-4b-q4_k_m") s.localTranslationModel = "";
  if (!s.llmMode) s.llmMode = s.llmBaseUrl ? "openai-compatible" : "disabled";
  if (s.llmMode !== "disabled" && s.llmBaseUrl) s.llmMode = "openai-compatible";
  if (s.localTtsMigrationVersion !== 3) {
    if (!stored.settings?.localTtsModel
      || ["zerotts-onnx", "vieneu-v3-turbo", "vieneu-v3-nano"].includes(stored.settings.localTtsModel)) {
      s.localTtsModel = DEFAULTS.localTtsModel;
    }
    if (!stored.settings?.localVoice
      || ["huuduc", "maichi", "minh", "Mai Anh", "Adam", "Minh Quân"].includes(stored.settings.localVoice)) {
      s.localVoice = DEFAULTS.localVoice;
    }
    s.localTtsMigrationVersion = 3;
  }
  if (s.planVersion !== DEFAULTS.planVersion) {
    s.planVersion = DEFAULTS.planVersion;
    s.viSyllablesPerSec = DEFAULTS.viSyllablesPerSec;
  }
  s.backendMode = "server";
  const obsoleteKeys = ["apiKey", "apiBaseUrl", "translationModel", "ttsModel", "voice", "ttsSpeed",
    "geminiApiKey", "ttsApiKey", "ttsApiUrl", "ttsModelMigrationVersion", "serverUrl",
    "serverApiKey", "model", "reviewModel", "sendSystemRole"];
  for (const key of obsoleteKeys) delete s[key];
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const changedKeys = Object.keys(s).filter((key) => !hasOwn(originalSettings, key)
    || JSON.stringify(originalSettings[key]) !== JSON.stringify(s[key]));
  const removedKeys = obsoleteKeys.filter((key) => hasOwn(originalSettings, key));
  if (changedKeys.length || removedKeys.length) {
    const latestStored = await chrome.storage.local.get("settings");
    const latest = { ...(latestStored.settings || {}) };
    for (const key of changedKeys) {
      const unchangedSinceRead = hasOwn(originalSettings, key) === hasOwn(latest, key)
        && JSON.stringify(originalSettings[key]) === JSON.stringify(latest[key]);
      if (unchangedSinceRead) latest[key] = s[key];
    }
    for (const key of obsoleteKeys) delete latest[key];
    await chrome.storage.local.set({ settings: latest });
    Object.assign(s, latest);
    for (const key of obsoleteKeys) delete s[key];
  }
  $("backendMode").value = "server";
  $("backendMode").disabled = true;
  $("localBaseUrl").value = s.localBaseUrl;
  $("localToken").value = s.localToken;
  $("llmMode").value = s.llmMode;
  $("llmBaseUrl").value = s.llmBaseUrl;
  $("llmApiKey").value = s.llmApiKey;
  $("localTranslationModel").value = s.localTranslationModel;
  updateLlmModeFields();
  $("localTtsModel").value = s.localTtsModel;
  populateTtsVoiceOptions(s.localVoice);
  updateBackendPanels();
  if (s.localToken) {
    void (async () => {
      try {
        const granted = await chrome.permissions.contains({ origins: ["http://127.0.0.1/*"] });
        if (granted) await refreshEndpointProfiles();
      } catch (error) {
        setStatus($("localVoiceStatus"), `Không tải được danh sách voice: ${error.message || String(error)}`, false);
      }
    })();
  }

  $("siteCoursera").checked = s.supportedSites.coursera !== false;
  $("siteYoutube").checked = s.supportedSites.youtube !== false;

  $("viSyllablesPerSec").value = s.viSyllablesPerSec;
  loadedSyllableRate = String(s.viSyllablesPerSec);
  const fastToggle = /** @type {HTMLInputElement|null} */ ($("fastTranslation"));
  if (fastToggle) fastToggle.checked = s.fastTranslation === true;

}

/** Đọc bản settings hiện có rồi chỉ ghi đè các trường trang này quản — không tự bịa nguyên object mới, sẽ xoá mất phần popup.js đang giữ (âm lượng, phụ đề, cache...). */
async function save() {
  const backendMode = "server";
  const localBaseUrl = $("localBaseUrl").value.trim() || DEFAULTS.localBaseUrl;
  if (!isAllowedLocalBaseUrl(localBaseUrl)) {
    setStatus($("localServerStatus"), "Server URL chỉ được dùng http://127.0.0.1:<port>/v1.", false);
    return;
  }
  if (!$("localToken").value.trim()) {
    setStatus($("localServerStatus"), "Nhập pairing token của server.", false);
    return;
  }
  if (!currentProviderVoice()) {
    setStatus($("ttsApiStatus"), "Nhập hoặc chọn Voice ID.", false);
    return;
  }
  let llmSettings;
  try { llmSettings = validateLlmForm(); } catch (error) {
    setStatus($("llmConfigStatus"), error.message, false);
    return;
  }
  const granted = await chrome.permissions.request({ origins: ["http://127.0.0.1/*"] });
  if (!granted) {
    setStatus($("localServerStatus"), "Chưa cấp quyền kết nối server.", false);
    return;
  }
  const stored = await chrome.storage.local.get("settings");
  const settings = {
    ...(stored.settings || {}),
    backendMode,
    localBaseUrl,
    localToken: $("localToken").value.trim(),
    llmMode: llmSettings.mode,
    llmBaseUrl: llmSettings.baseUrl,
    llmApiKey: llmSettings.apiKey,
    localTranslationModel: llmSettings.model,
    localTtsModel: $("localTtsModel").value.trim() || DEFAULTS.localTtsModel,
    localVoice: $("localVoice").value.trim() || DEFAULTS.localVoice,
    timeoutMs: DEFAULTS.timeoutMs,
    supportedSites: {
      coursera: $("siteCoursera").checked,
      youtube: $("siteYoutube").checked,
    },
    fastTranslation: Boolean(/** @type {HTMLInputElement|null} */ ($("fastTranslation"))?.checked),

    planVersion: DEFAULTS.planVersion,
  };
  const typedRate = $("viSyllablesPerSec").value;
  if (typedRate !== loadedSyllableRate) {
    settings.viSyllablesPerSec = +typedRate || DEFAULTS.viSyllablesPerSec;
    settings.voiceSpeechRates = {};
    loadedSyllableRate = typedRate;
  }
  delete settings.apiKey;
  delete settings.apiBaseUrl;
  delete settings.translationModel;
  delete settings.ttsModel;
  delete settings.voice;
  delete settings.ttsSpeed;
  delete settings.geminiApiKey;
  delete settings.ttsApiKey;
  delete settings.ttsApiUrl;
  delete settings.serverUrl;
  delete settings.serverApiKey;
  delete settings.model;
  delete settings.reviewModel;
  delete settings.sendSystemRole;
  await chrome.storage.local.set({ settings });
  $("llmConfigStatus").textContent = llmSettings.mode === "disabled"
    ? "LLM đang tắt; cấu hình đã lưu trong extension."
    : "Đã lưu LLM trong extension. API key không được mã hóa.";
  $("llmConfigStatus").className = "inline-status ok";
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

async function saveLlmConfig() {
  const status = $("llmConfigStatus");
  let llm;
  try { llm = validateLlmForm(); } catch (error) {
    setStatus(status, error.message, false);
    return;
  }
  const stored = await chrome.storage.local.get("settings");
  const settings = {
    ...(stored.settings || {}),
    llmMode: llm.mode,
    llmBaseUrl: llm.baseUrl,
    localTranslationModel: llm.model,
    llmApiKey: llm.apiKey,
  };
  await chrome.storage.local.set({ settings });
  setStatus(status, llm.mode === "disabled"
    ? "Đã lưu; LLM đang tắt."
    : "Đã lưu trong extension. API key không được mã hóa.", true);
}

async function ensureLocalHostPermission() {
  const permission = { origins: ["http://127.0.0.1/*"] };
  if (await chrome.permissions.contains(permission)) return true;
  return chrome.permissions.request(permission);
}

async function fetchLocalJson(url, token, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error("Pairing token không khớp server đang chạy. Kiểm tra token trong Cài đặt.");
      }
      if (response.status === 404 && label === "Health check") {
        throw new Error("Không tìm thấy /health trên cổng này; URL có thể trỏ tới dịch vụ khác. Kiểm tra Docker và Server URL (mặc định port 18765).");
      }
      throw new Error(`${label}: HTTP ${response.status} ${raw.slice(0, 180)}`);
    }
    try { return JSON.parse(raw); } catch { throw new Error(`${label}: phản hồi không phải JSON.`); }
  } catch (error) {
    if (error && error.name === "AbortError") throw new Error(`${label}: quá thời gian 3,5 giây.`);
    if (error instanceof TypeError) throw new Error(`${label}: không kết nối được. Kiểm tra local runtime và quyền loopback.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function currentProviderConfig() {
  return {
    backendMode: "server",
    localBaseUrl: $("localBaseUrl").value.trim() || DEFAULTS.localBaseUrl,
    localToken: $("localToken").value.trim(),
    llmMode: $("llmMode").value,
    llmBaseUrl: $("llmBaseUrl").value.trim(),
    llmApiKey: $("llmApiKey").value.trim(),
    localTranslationModel: $("localTranslationModel").value.trim(),
    localTtsModel: $("localTtsModel").value.trim() || DEFAULTS.localTtsModel,
    localVoice: $("localVoice").value.trim() || DEFAULTS.localVoice,
    timeoutMs: DEFAULTS.timeoutMs,
  };
}

async function onLoadLlmModels() {
  const status = $("llmModelsStatus");
  const config = currentProviderConfig();
  if (config.llmMode !== "openai-compatible") {
    setStatus(status, "Chọn chế độ API tương thích OpenAI trước.", false);
    return;
  }
  if (!config.localToken) {
    setStatus(status, "Nhập pairing token của server trước.", false);
    return;
  }
  if (!isAllowedLocalBaseUrl(config.localBaseUrl)) {
    setStatus(status, "Server URL không hợp lệ.", false);
    return;
  }
  let providerEndpoint;
  try { providerEndpoint = normalizeLlmEndpoint(config.llmBaseUrl); } catch (error) {
    setStatus(status, error.message, false);
    return;
  }
  if (!(await ensureLocalHostPermission())) {
    setStatus(status, "Chưa cấp quyền kết nối server.", false);
    return;
  }
  const button = $("btnLoadLlmModels");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  button.disabled = true;
  setStatus(status, "Đang hỏi provider qua gateway…", null);
  try {
    const response = await fetch(`${new URL(config.localBaseUrl).origin}/config/llm/models`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.localToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-SynthDub-LLM-Endpoint": providerEndpoint,
        ...(config.llmApiKey ? { "X-SynthDub-LLM-Key": config.llmApiKey } : {}),
      },
      body: "{}",
      cache: "no-store",
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = {};
    try { payload = text ? JSON.parse(text) : {}; } catch { throw new Error("Gateway trả JSON không hợp lệ."); }
    if (!response.ok) throw new Error(payload.error?.message || `HTTP ${response.status}`);
    providerModels = Array.isArray(payload.data)
      ? [...new Set(payload.data.map((item) => String(item?.id || "")).filter((id) => /^[A-Za-z0-9._:/+-]{1,120}$/.test(id)))]
      : [];
    if (!providerModels.length) throw new Error("Provider không trả model ID; nhập model thủ công.");
    if (!$("localTranslationModel").value.trim()) $("localTranslationModel").value = providerModels[0];
    renderProviderSuggestions();
    setStatus(status, `Đã tải ${providerModels.length} model. Chọn hoặc nhập Model ID rồi lưu.`, true);
  } catch (error) {
    setStatus(status, error?.name === "AbortError" ? "Provider quá thời gian khi tải model." : `Không tải được model: ${error.message || String(error)}`, false);
  } finally {
    clearTimeout(timer);
    button.disabled = false;
  }
}

async function onTestLlmApi() {
  const status = $("apiStatus");
  const config = currentProviderConfig();
  if (!config.localToken) {
    setStatus(status, "Nhập pairing token của server.", false);
    return;
  }
  if (!isAllowedLocalBaseUrl(config.localBaseUrl)) {
    setStatus(status, "Server URL không hợp lệ.", false);
    return;
  }
  try { validateLlmForm(); } catch (error) {
    setStatus(status, error.message, false);
    return;
  }
  if (config.llmMode === "disabled") {
    setStatus(status, "Chọn chế độ API tương thích OpenAI để kiểm tra LLM.", false);
    return;
  }
  if (!(await ensureLocalHostPermission())) {
    setStatus(status, "Chưa cấp quyền kết nối server.", false);
    return;
  }
  setStatus(status, "Đang kiểm tra provider LLM qua gateway…", null);
  const res = await chrome.runtime.sendMessage({ type: "TEST_LLM_API", config })
    .catch((error) => ({ ok: false, error: error.message || String(error) }));
  if (!res.ok && /chưa nhập api key trong cài đặt extension/i.test(String(res.error || ""))) {
    setStatus(status, "Background worker đang dùng cấu hình cũ. Vào chrome://extensions, bấm Reload SynthDub, rồi mở lại Options và kiểm tra lần nữa.", false);
    return;
  }
  setStatus(status, res.ok ? `LLM server sẵn sàng — ${res.model}` : `Lỗi: ${res.error}`, res.ok);
}

/** @param {string} path @param {{method?: string, body?: any}} [options] */
async function serverConfigRequest(path, { method = "GET", body } = {}) {
  const config = currentProviderConfig();
  const root = new URL(config.localBaseUrl).origin;
  const response = await fetch(`${root}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.localToken}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    cache: "no-store",
  });
  const text = await response.text();
  let payload = {};
  try { payload = text ? JSON.parse(text) : {}; } catch { throw new Error("Server trả JSON không hợp lệ."); }
  if (!response.ok) throw new Error(payload.error?.message || `HTTP ${response.status}`);
  return payload;
}

let endpointProfiles = [];
let providerModels = [];
let endpointProfilesLoaded = false;

function renderProviderSuggestions() {
  /** @type {Array<[string, string[]]>} */
  const suggestionSets = [
    ["llmModelOptions", [...endpointProfiles.filter((p) => p.service === "llm").map((p) => p.model), ...providerModels]],
    ["ttsModelOptions", endpointProfiles.filter((p) => p.service === "tts").map((p) => p.model)],
  ];
  for (const [id, values] of suggestionSets) {
    const datalist = $(id);
    datalist.replaceChildren();
    [...new Set(values.map((value) => value.trim()).filter(Boolean))].forEach((value) => {
      const option = document.createElement("option");
      option.value = value;
      datalist.insertAdjacentElement("beforeend", /** @type {Element} */ (/** @type {unknown} */ (option)));
    });
  }
  populateTtsVoiceOptions();
}

async function refreshEndpointProfiles() {
  const result = await serverConfigRequest("/config/endpoints");
  endpointProfiles = Array.isArray(result.endpoints) ? result.endpoints : [];
  endpointProfilesLoaded = true;
  renderProviderSuggestions();
}

async function onCheckLocalServer() {
  const status = $("localServerStatus");
  const config = currentProviderConfig();
  if (!config.localToken) {
    setStatus(status, "Nhập pairing token của server.", false);
    return;
  }
  if (!isAllowedLocalBaseUrl(config.localBaseUrl)) {
    setStatus(status, "Server URL chỉ được dùng http://127.0.0.1:<port>/v1.", false);
    return;
  }
  if (!(await ensureLocalHostPermission())) {
    setStatus(status, "Chưa cấp quyền kết nối local server.", false);
    return;
  }
  const button = $("btnCheckLocalServer");
  button.disabled = true;
  setStatus(status, "Đang kiểm tra health và danh sách model…", null);
  try {
    const root = new URL(config.localBaseUrl).origin;
    const base = `${root}/v1`;
    const [health, payload] = await Promise.all([
      fetchLocalJson(`${root}/health`, config.localToken, "Health check"),
      fetchLocalJson(`${base}/models`, config.localToken, "Model check"),
    ]);
    const models = Array.isArray(payload.data)
      ? payload.data.map((model) => String(model && model.id || "")).filter(Boolean)
      : [];
    if (health.ok !== true) throw new Error("Runtime chưa báo trạng thái sẵn sàng.");
    if (!models.length) throw new Error("Runtime chưa trả danh sách model.");
    await refreshEndpointProfiles();
    const llmConfigured = config.llmMode === "openai-compatible" && Boolean(config.llmBaseUrl)
      && /^[A-Za-z0-9._:/+-]{1,120}$/.test(config.localTranslationModel);
    if (health.services?.llm === false && !llmConfigured) {
      setStatus(status, "Server và TTS sẵn sàng; cấu hình LLM ở mục LLM phía trên để bật dịch.", null);
    } else if (health.services?.llm === false) {
      setStatus(status, `Server/TTS sẵn sàng; LLM đã cấu hình trong extension (${config.localTranslationModel}). Dùng “Kiểm tra LLM” để xác nhận provider.`, true);
    } else {
      setStatus(status, `Server sẵn sàng — ${models.join(", ")}`, true);
    }
  } catch (error) {
    setStatus(status, `Lỗi: ${error.message || String(error)}`, false);
  } finally {
    button.disabled = false;
  }
}

async function ensureTtsVoiceSupported() {
  if (!endpointProfilesLoaded) await refreshEndpointProfiles();
  const model = $("localTtsModel").value.trim() || DEFAULTS.localTtsModel;
  const profile = endpointProfiles.find((row) => row.service === "tts" && row.model === model);
  const voice = currentProviderVoice();
  if (!profile) {
    setStatus($("localVoiceStatus"), `Server chưa có TTS profile cho model “${model}”.`, false);
    return false;
  }
  const allowedVoices = String(profile.voices || "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!allowedVoices.includes(voice)) {
    populateTtsVoiceOptions(voice);
    return false;
  }
  return true;
}

async function onTestTtsApi() {
  const status = $("ttsApiStatus");
  const config = currentProviderConfig();
  if (!currentProviderVoice()) {
    setStatus(status, "Chọn hoặc nhập Voice ID trước khi kiểm tra.", false);
    return;
  }
  if (!config.localToken) {
    setStatus(status, "Nhập pairing token của server.", false);
    return;
  }
  if (!(await ensureLocalHostPermission())) {
    setStatus(status, "Chưa cấp quyền kết nối local server.", false);
    return;
  }
  try {
    if (!(await ensureTtsVoiceSupported())) {
      setStatus(status, "Voice ID không được server hỗ trợ. Chọn một voice trong danh sách.", false);
      return;
    }
  } catch (error) {
    setStatus(status, `Không tải được danh sách voice: ${error.message || String(error)}`, false);
    return;
  }
  setStatus(status, "Đang kiểm tra TTS qua server…", null);
  const res = await chrome.runtime.sendMessage({ type: "TEST_TTS_API", config })
    .catch((error) => ({ ok: false, error: error.message || String(error) }));
  setStatus(status, res.ok ? `TTS server sẵn sàng — ${res.model}` : `Lỗi: ${res.error}`, res.ok);
}

const previewCache = new Map();

async function playPreviewBase64(base64, mime) {
  const bytes = atob(base64);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  const blob = new Blob([arr], { type: mime || "audio/wav" });
  const audio = /** @type {HTMLAudioElement} */ ($("previewAudio"));
  audio.hidden = false;
  if (audio.dataset.blobUrl) URL.revokeObjectURL(audio.dataset.blobUrl);
  const url = URL.createObjectURL(blob);
  audio.dataset.blobUrl = url;
  audio.src = url;
  audio.load();
  try {
    await audio.play();
    return true;
  } catch (error) {
    return false;
  }
}

async function onPreviewVoice() {
  const status = $("previewStatus");
  const config = currentProviderConfig();
  const voice = currentProviderVoice();
  if (!voice) {
    setStatus(status, "Chọn hoặc nhập Voice ID trước khi nghe thử.", false);
    return;
  }
  if (!(await ensureLocalHostPermission())) {
    setStatus(status, "Chưa cấp quyền kết nối server.", false);
    return;
  }
  try {
    if (!(await ensureTtsVoiceSupported())) {
      setStatus(status, "Voice ID không được server hỗ trợ. Chọn một voice trong danh sách.", false);
      return;
    }
  } catch (error) {
    setStatus(status, `Không tải được danh sách voice: ${error.message || String(error)}`, false);
    return;
  }
  const cacheKey = `${config.localBaseUrl}|${config.localTtsModel}|${voice}`;
  const cached = previewCache.get(cacheKey);
  if (cached) {
    const started = await playPreviewBase64(cached.base64, cached.mime);
    setStatus(
      status,
      started
        ? "Đang phát (đã nhớ từ lần trước, không tổng hợp lại)."
        : "Audio đã tạo; nhấn ▶ trên thanh nghe thử nếu chưa tự phát.",
      true,
    );
    return;
  }

  setStatus(status, "Đang gọi TTS qua server…", null);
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
  const started = await playPreviewBase64(res.base64, res.mime);
  setStatus(
    status,
    started ? "Xong — đang phát." : "Đã tạo audio; nhấn ▶ trên thanh nghe thử nếu chưa tự phát.",
    true,
  );
}

const SETTINGS_TABS = [
  ["tabServer", "api"],
  ["tabLlm", "llm"],
  ["tabTts", "tts"],
  ["tabPreferences", "preferences"],
];

function activateSettingsTab(panelId, focusTab = false, updateHash = true) {
  const selected = SETTINGS_TABS.find(([, id]) => id === panelId) || SETTINGS_TABS[0];
  for (const [tabId, id] of SETTINGS_TABS) {
    const tab = $(tabId);
    const panel = $(id);
    const active = id === selected[1];
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    tab.classList.toggle("active", active);
    panel.hidden = !active;
    panel.classList.toggle("active", active);
    if (active && focusTab) tab.focus();
  }
  if (updateHash && window.history?.replaceState && window.location.hash !== `#${selected[1]}`) {
    window.history.replaceState(null, "", `#${selected[1]}`);
  }
}

function updateSettingsNavigation() {
  activateSettingsTab(String(window.location.hash || "#api").slice(1), false, false);
}

for (const [tabId, panelId] of SETTINGS_TABS) {
  const tab = $(tabId);
  tab.addEventListener("click", () => activateSettingsTab(panelId));
  tab.addEventListener("keydown", (event) => {
    const currentIndex = SETTINGS_TABS.findIndex(([id]) => id === tabId);
    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % SETTINGS_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex + SETTINGS_TABS.length - 1) % SETTINGS_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = SETTINGS_TABS.length - 1;
    else return;
    event.preventDefault();
    activateSettingsTab(SETTINGS_TABS[nextIndex][1], true);
  });
}
window.addEventListener("hashchange", updateSettingsNavigation);
updateSettingsNavigation();

function resetProviderStatuses() {
  ["apiStatus", "localServerStatus", "ttsApiStatus", "previewStatus"].forEach((id) => {
    setStatus($(id), "", null);
  });
}

function updateBackendPanels() {
  const local = true;
  $("backendMode").value = "server";
  $("backendMode").disabled = true;
  $("localConfigPanel").hidden = !local;
  $("localVoicePanel").hidden = !local;
  $("btnTestApi").textContent = "Kiểm tra LLM provider";
  $("btnCheckTtsApi").textContent = "Kiểm tra TTS qua server";
}

$("backendMode").addEventListener("change", () => {
  updateBackendPanels();
  resetProviderStatuses();
});
$("btnSave").addEventListener("click", save);
$("btnSaveLlmConfig").addEventListener("click", saveLlmConfig);
function bindSecretToggle(inputId, buttonId, label) {
  const button = $(buttonId);
  if (!button) return;
  button.addEventListener("click", () => {
    const input = /** @type {HTMLInputElement} */ ($(inputId));
    const reveal = input.type === "password";
    input.type = reveal ? "text" : "password";
    button.textContent = reveal ? "Ẩn" : "Hiện";
    button.setAttribute("aria-label", `${reveal ? "Ẩn" : "Hiện"} ${label}`);
    button.setAttribute("aria-pressed", String(reveal));
  });
}

bindSecretToggle("localToken", "toggleLocalToken", "Pairing token");
bindSecretToggle("llmApiKey", "toggleLlmApiKey", "API key");
$("llmMode").addEventListener("change", () => {
  updateLlmModeFields();
  setStatus($("llmConfigStatus"), "", null);
});
$("btnTestApi").addEventListener("click", onTestLlmApi);
$("btnLoadLlmModels").addEventListener("click", onLoadLlmModels);
$("btnCheckLocalServer").addEventListener("click", onCheckLocalServer);
$("btnCheckTtsApi").addEventListener("click", onTestTtsApi);
$("btnPreviewLocalVoice").addEventListener("click", onPreviewVoice);
$("localVoice").addEventListener("change", () => populateTtsVoiceOptions(currentProviderVoice()));
$("localTtsModel").addEventListener("change", () => {
  const model = $("localTtsModel").value.trim() || DEFAULTS.localTtsModel;
  const profile = endpointProfiles.find((row) => row.service === "tts" && row.model === model);
  const allowedVoices = profile
    ? String(profile.voices || "").split(",").map((voice) => voice.trim()).filter(Boolean)
    : [];
  const currentVoice = currentProviderVoice();
  const nextVoice = allowedVoices.length && !allowedVoices.includes(currentVoice) ? "" : currentVoice;
  populateTtsVoiceOptions(nextVoice);
});

load();
