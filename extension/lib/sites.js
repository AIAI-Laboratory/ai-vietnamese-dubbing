/** Adapter cho từng trang video. */
var DUB = globalThis.DUB || (globalThis.DUB = {});

(function () {
  const coursera = {
    id: 'coursera',
    label: 'Coursera',
    matches: (url) => /^https:\/\/www\.coursera\.org\/learn\//.test(url),

    videoId() {
      const m = location.pathname.match(/\/learn\/([^/]+)\/lecture\/([^/]+)/);
      return m ? `${m[1]}::${m[2]}` : location.pathname;
    },

    dockSelectors: ['button[aria-label="Video playback rate switcher"]'],

    getCues: (video, signal) => DUB.vtt.getEnglishCues(video, signal),

    noCuesHint:
      'Không tìm thấy phụ đề tiếng Anh cho bài này. Bật CC trên player Coursera rồi thử lại.',
  };

  const youtube = {
    id: 'youtube',
    label: 'YouTube',
    matches: (url) => /^https:\/\/(www|m)\.youtube\.com\/watch/.test(url),

    videoId() {
      return new URLSearchParams(location.search).get('v') || location.pathname;
    },

    dockSelectors: ['.ytp-settings-button', '.ytp-subtitles-button'],

    /** Phụ đề lấy từ <track> VTT đầy đủ hoặc bảng "Show transcript" của YouTube. */
    async getCues(video, signal) {
      const fromTrack = await DUB.vtt.fetchTrackCues(video, signal);
      if (signal?.aborted) return null;
      if (fromTrack && fromTrack.length) return fromTrack;
      const fromPanel = await readTranscriptPanel(video, 20000, signal);
      if (signal?.aborted) return null;
      if (fromPanel && fromPanel.length) return fromPanel;
      return DUB.vtt.readLiveTextTrackCues(video, 3000, signal);
    },

    noCuesHint:
      'Không đọc được phụ đề. Mở "Show transcript" dưới phần mô tả video, '
      + 'chọn ngôn ngữ English, rồi bấm lại. Video không có phụ đề tiếng Anh thì không lồng tiếng được.',
  };

  const TRANSCRIPT_SEGMENT = 'transcript-segment-view-model, ytd-transcript-segment-renderer';
  const TRANSCRIPT_PANEL = [
    'ytd-engagement-panel-section-list-renderer[target-id*="transcript"]',
    'ytd-transcript-renderer',
    'yt-transcript-renderer',
    'transcript-panel-view-model',
    'yt-transcript-panel-view-model',
  ].join(', ');
  const TRANSCRIPT_ROOT_CANDIDATES = [
    'ytd-engagement-panel-section-list-renderer',
    'ytd-transcript-renderer',
    'yt-transcript-renderer',
    'transcript-panel-view-model',
    'yt-transcript-panel-view-model',
    'transcript-segment-list-renderer',
    '[aria-label*="transcript" i]',
    '[class*="transcript" i]',
    '[id*="transcript" i]',
    '[role="dialog"]',
    '[role="complementary"]',
  ].join(', ');
  const TRANSCRIPT_BUTTON = [
    'ytd-video-description-transcript-section-renderer button',
    'button[aria-label*="transcript" i]',
    'button[aria-label*="lời thoại" i]',
    'button[aria-label*="bản chép" i]',
  ];
  const VI_MARKS = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const warn = (...args) => console.warn("[LDUB]", ...args);

  /** "1 */
  function parseClockTime(text) {
    const parts = String(text).trim().split(':');
    if (parts.length < 2 || parts.length > 3) return null;
    if (!parts.every((part) => /^\d+$/.test(part.trim()))) return null;
    return parts.reduce((total, part) => total * 60 + Number(part), 0);
  }

  /** Dòng transcript -> cue; chia đều các dòng trùng cùng giây để tránh cửa sổ rộng 0s. */
  function segmentsToCues(rows, durationSec) {
    const clean = rows
      .map((row) => ({ start: parseClockTime(row.time), text: String(row.text || '').trim() }))
      .filter((row) => row.start !== null && row.text)
      .sort((a, b) => a.start - b.start);
    const cues = [];
    for (let i = 0; i < clean.length; ) {
      const runStart = clean[i].start;
      let j = i + 1;
      while (j < clean.length && clean[j].start === runStart) j++;
      const runLen = j - i;
      const nextDistinct = j < clean.length ? clean[j].start : durationSec;
      if (runLen === 1) {
        cues.push({
          start: runStart,
          end: Math.max(runStart + 0.5, Number(nextDistinct) || runStart + 2),
          text: clean[i].text,
        });
      } else {
        const available = Number.isFinite(nextDistinct) && nextDistinct > runStart
          ? nextDistinct - runStart
          : 2 * runLen;
        const span = Math.max(0.5 * runLen, available);
        for (let k = 0; k < runLen; k++) {
          cues.push({
            start: +(runStart + (span * k) / runLen).toFixed(3),
            end: +(runStart + (span * (k + 1)) / runLen).toFixed(3),
            text: clean[i + k].text,
          });
        }
      }
      i = j;
    }
    return cues;
  }

  /** Bảng đang mở tiếng Việt thì dịch tiếp sang tiếng Việt là vô nghĩa. */
  function looksVietnamese(cues) {
    if (!cues.length) return false;
    const marked = cues.filter((cue) => VI_MARKS.test(cue.text)).length;
    return marked / cues.length > 0.3;
  }

  function transcriptRowFromText(rawText) {
    const match = String(rawText || '').trim().match(/^((?:\d{1,2}:)?\d{1,2}:\d{2})(?:\s+|$)([\s\S]*)$/);
    if (!match || parseClockTime(match[1]) === null) return null;
    return { time: match[1], text: match[2].trim() };
  }

  function extractTranscriptRow(node) {
    const timeNode = node.querySelector('.ytwTranscriptSegmentViewModelTimestamp, .ytTranscriptSegmentViewModelTimestamp, .segment-timestamp, [class*="Timestamp"]');
    const textNode = node.querySelector('span[role="text"], .ytAttributedStringHost, .segment-text, [class*="SegmentText"]');
    let time = String(timeNode?.textContent || '').trim();
    let text = String(textNode?.textContent || '').trim();
    if (time && text) return { time, text };
    const fallback = transcriptRowFromText(node.innerText || node.textContent || '');
    if (!time && fallback) time = fallback.time;
    if (!text && fallback) text = fallback.text;
    return { time, text };
  }

  /** @param {Document|Element} [root] */
  function readTranscriptRows(root = document) {
    return [...root.querySelectorAll(TRANSCRIPT_SEGMENT)]
      .map(extractTranscriptRow)
      .filter((row) => parseClockTime(row.time) !== null && row.text);
  }

  function transcriptRowsFromText(rawText) {
    const rows = [];
    let current = null;
    for (const rawLine of String(rawText || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^((?:\d{1,2}:)?\d{1,2}:\d{2})(?:\s+|$)(.*)$/);
      if (match && parseClockTime(match[1]) !== null) {
        if (current && current.text) rows.push(current);
        current = { time: match[1], text: match[2].trim() };
      } else if (current && !/^(transcript|search transcript)$/i.test(line)) {
        current.text = `${current.text} ${line}`.trim();
      }
    }
    if (current && current.text) rows.push(current);
    return rows;
  }

  function isVisible(element) {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function transcriptTimestampCount(text) {
    return (String(text || '').match(/^\s*\d{1,2}:\d{2}(?::\d{2})?(?=\s|$)/gm) || []).length;
  }

  /** @returns {Document|Element} */
  function findTranscriptRoot() {
    const panel = document.querySelector(TRANSCRIPT_PANEL);
    if (panel && isVisible(panel)) return panel;
    const firstSegment = document.querySelector(TRANSCRIPT_SEGMENT);
    if (firstSegment?.closest) {
      const ancestor = firstSegment.closest('ytd-engagement-panel-section-list-renderer, ytd-transcript-renderer, yt-transcript-renderer, transcript-panel-view-model, yt-transcript-panel-view-model');
      if (ancestor) return ancestor;
    }

    const candidates = [...document.querySelectorAll(TRANSCRIPT_ROOT_CANDIDATES)]
      .filter((element) => isVisible(element))
      .map((element) => ({
        element,
        text: (element instanceof HTMLElement ? element.innerText : '') || element.textContent || '',
      }))
      .filter(({ text }) => /transcript|bản chép|lời thoại/i.test(text) && transcriptTimestampCount(text) >= 2)
      .sort((a, b) => a.text.length - b.text.length);
    return candidates[0]?.element || document;
  }

  /** @param {Document|Element} root @returns {Element|null} */
  function findTranscriptScroller(root) {
    const explicit = root.querySelector('#segments-container, [class*="transcript-segment-list"], [class*="TranscriptSegmentList"]');
    if (explicit && explicit.scrollHeight > explicit.clientHeight + 2) return explicit;
    const segment = root.querySelector(TRANSCRIPT_SEGMENT);
    let node = segment?.parentElement;
    while (node && node !== document.body && node !== root) {
      if (node.scrollHeight > node.clientHeight + 2) return node;
      node = node.parentElement;
    }
    return root instanceof HTMLElement && root.scrollHeight > root.clientHeight + 2 ? root : null;
  }

  /** Bấm nút mở bảng transcript nếu nó chưa mở. */
  function openTranscriptPanel() {
    if (document.querySelector(TRANSCRIPT_SEGMENT) || findTranscriptRoot() !== document) return true;
    const expand = document.querySelector('#description-inline-expander #expand');
    if (expand) expand.click();
    for (const selector of TRANSCRIPT_BUTTON) {
      const button = document.querySelector(selector);
      if (button) {
        button.click();
        return true;
      }
    }
    return false;
  }

  async function readTranscriptPanel(video, timeoutMs = 20000, signal) {
    if (signal?.aborted) return null;
    if (!openTranscriptPanel()) {
      warn('không tìm thấy nút mở bảng transcript của YouTube');
      return null;
    }
    const deadline = Date.now() + timeoutMs;
    let root = findTranscriptRoot();
    let rows = readTranscriptRows(root);
    while (!rows.length && Date.now() < deadline) {
      if (signal?.aborted) return null;
      await sleep(200);
      root = findTranscriptRoot();
      rows = readTranscriptRows(root);
    }

    const collected = new Map();
    const addRows = (items) => {
      for (const row of items) collected.set(`${row.time}\u0000${row.text}`, row);
    };
    addRows(rows);
    const scroller = findTranscriptScroller(root);
    if (scroller) {
      const originalScrollTop = scroller.scrollTop;
      let stableBottomPasses = 0;
      let stagnantPasses = 0;
      try {
        if (scroller.scrollTop > 0) {
          scroller.scrollTop = 0;
          await sleep(150);
          addRows(readTranscriptRows(root));
        }
        for (let pass = 0; pass < 200 && Date.now() < deadline; pass++) {
          if (signal?.aborted) return null;
          const beforeCount = collected.size;
          const beforeTop = scroller.scrollTop;
          const step = Math.max(240, Math.floor((scroller.clientHeight || 400) * 0.75));
          scroller.scrollTop = Math.min(scroller.scrollHeight, beforeTop + step);
          await sleep(150);
          addRows(readTranscriptRows(root));
          const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 3;
          if (atBottom && collected.size === beforeCount) stableBottomPasses++;
          else stableBottomPasses = 0;
          if (scroller.scrollTop === beforeTop && collected.size === beforeCount) stagnantPasses++;
          else stagnantPasses = 0;
          if (stableBottomPasses >= 2 || stagnantPasses >= 3) break;
        }
      } finally {
        scroller.scrollTop = originalScrollTop;
      }
    }

    if (!collected.size && root instanceof HTMLElement) {
      addRows(transcriptRowsFromText(root.innerText || root.textContent || ''));
    }
    const finalRows = [...collected.values()];
    if (!finalRows.length) {
      warn('bảng transcript mở nhưng không đọc được các dòng — kiểm tra ngôn ngữ English và thử lại');
      return null;
    }
    const cues = segmentsToCues(finalRows, video && video.duration);
    if (!cues.length) return null;
    if (looksVietnamese(cues)) {
      warn('bảng transcript đang ở tiếng Việt — mở menu ngôn ngữ trong bảng, chọn English rồi bấm lại');
      return null;
    }
    return cues;
  }

  const ADAPTERS = [coursera, youtube];

  /** Adapter cho trang đang mở, hoặc null nếu extension không hỗ trợ trang này. */
  function current(url = location.href) {
    return ADAPTERS.find((site) => site.matches(url)) || null;
  }

  DUB.sites = {
    ADAPTERS, current, parseClockTime, segmentsToCues, looksVietnamese,
    extractTranscriptRow, readTranscriptRows, transcriptRowsFromText,
  };
})();
