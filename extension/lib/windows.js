/** Quyết định audio nào đang phải phát và âm nền video phải ở mức nào. */
var DUB = globalThis.DUB || (globalThis.DUB = {});

(function () {
  /** Cửa sổ phủ mốc thời gian này, hoặc null nếu chưa tổng hợp tới. */
  function pick(windows, seconds) {
    for (const win of windows) {
      if (seconds >= win.startSec && seconds < win.endSec) return win;
    }
    return null;
  }

  /** Chèn giữ thứ tự theo mốc bắt đầu — cửa sổ về không nhất thiết đúng thứ tự. */
  function insert(windows, entry) {
    windows.push(entry);
    windows.sort((a, b) => a.startSec - b.startSec);
    return windows;
  }

  /** base64 -> {bytes, fps}; null nếu thiếu, hỏng, hoặc rỗng. */
  function decodeEnvelope(envelope) {
    if (!envelope || !envelope.data || !envelope.fps) return null;
    try {
      const binary = atob(envelope.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes.length ? { bytes, fps: envelope.fps } : null;
    } catch (e) {
      return null;
    }
  }

  /** Âm lượng track gốc tại một mốc thời gian của video, theo đường bao của chính cửa sổ đó. */
  function gainAt(win, seconds) {
    if (!win || !win.duck) return 0;
    const index = Math.round((seconds - win.startSec) * win.duck.fps);
    if (index < 0 || index >= win.duck.bytes.length) return 0;
    return win.duck.bytes[index] / 255;
  }

  /** Tăng tốc vừa đủ để audio TTS lọt vào cửa sổ, không làm chậm câu ngắn. */
  function fitRate(audioDuration, availableDuration, maxRate = 1.15) {
    if (!Number.isFinite(audioDuration) || audioDuration <= 0
      || !Number.isFinite(availableDuration) || availableDuration <= 0) return 1;
    const cap = Number.isFinite(maxRate) && maxRate >= 1 ? maxRate : 1.15;
    return Math.max(1, Math.min(cap, audioDuration / availableDuration));
  }

  /** Vị trí phát trong cửa sổ ứng với một mốc thời gian của video. */
  function offsetIn(win, seconds) {
    return Math.max(0, seconds - win.startSec);
  }

  DUB.windows = { pick, insert, decodeEnvelope, gainAt, fitRate, offsetIn };
})();
