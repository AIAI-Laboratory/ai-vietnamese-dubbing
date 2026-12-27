/** Quyết định audio nào đang phải phát và âm nền video phải ở mức nào. */
var DUB = globalThis.DUB || (globalThis.DUB = {});

(function () {
  /** Cửa sổ phủ mốc thời gian này (tìm kiếm nhị phân trên mảng đã sắp xếp), hoặc null nếu chưa tổng hợp tới. */
  function pick(windows, seconds) {
    if (!Array.isArray(windows) || !windows.length || !Number.isFinite(seconds)) return null;
    let lo = 0;
    let hi = windows.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (windows[mid].startSec <= seconds) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (candidate >= 0) {
      const win = windows[candidate];
      if (seconds >= win.startSec && seconds < win.endSec) return win;
      for (let i = candidate - 1; i >= 0; i--) {
        const w = windows[i];
        if (seconds >= w.startSec && seconds < w.endSec) return w;
      }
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

  /** Fit audio dài/ngắn vào khe thời gian; giới hạn 0.5× để không kéo giọng quá mức. */
  function fitRate(audioDuration, availableDuration, maxRate = 1.15, minRate = 0.5) {
    if (!Number.isFinite(audioDuration) || audioDuration <= 0
      || !Number.isFinite(availableDuration) || availableDuration <= 0) return 1;
    const high = Number.isFinite(maxRate) && maxRate >= 1 ? maxRate : 1.15;
    const low = Number.isFinite(minRate) && minRate > 0 && minRate <= 1 ? minRate : 0.5;
    return Math.max(low, Math.min(high, audioDuration / availableDuration));
  }

  /** Vị trí phát trong cửa sổ ứng với một mốc thời gian của video. */
  function offsetIn(win, seconds) {
    return Math.max(0, seconds - win.startSec);
  }

  DUB.windows = { pick, insert, decodeEnvelope, gainAt, fitRate, offsetIn };
})();
