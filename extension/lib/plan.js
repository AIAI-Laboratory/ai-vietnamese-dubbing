/** Timeline planner — gộp cue phụ đề thành câu, gắn timestamp tuyệt đối, tính hạn mức âm tiết và tạo prompt dịch học thuật theo chuyên ngành. */
var DUB = globalThis.DUB || (globalThis.DUB = {});

(function () {
  const STRETCH_MIN = 0.90;
  const STRETCH_MAX = 1.15;
  const BORROW_GAP_SEC = 0.08;
  const ROOMY_RATIO = 0.75;
  const DEFAULT_RATE = 3.3;
  const MAX_SENTENCE_CHARS = 300;
  const RATE_MIN = 2.0;
  const RATE_MAX = 6.0;
  const RATE_ALPHA = 0.45;

  const VI_MARKS = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;

  /** Ước lượng âm tiết tiếng Việt; thuật ngữ Anh, số liệu, phần trăm và từ viết tắt tính sát thời lượng đọc thật. */
  function countViSyllables(text) {
    let n = 0;
    for (const tok of String(text).split(/\s+/)) {
      const raw = tok.trim();
      if (!raw) continue;
      if (/\d/.test(raw)) {
        const digits = (raw.match(/\d/g) || []).length;
        const hasDecimal = /\d[.,]\d/.test(raw);
        const hasPct = /%/.test(raw);
        const hasUnit = /\d[a-zA-Z]{1,4}\b/.test(raw);
        n += Math.max(1, Math.ceil(digits * 1.3))
          + (hasDecimal ? 1 : 0)
          + (hasPct ? 2 : 0)
          + (hasUnit ? 2 : 0);
        continue;
      }
      const w = raw.replace(/[^\p{L}\p{N}]/gu, '');
      if (!w) continue;
      if (!VI_MARKS.test(w) && /^[A-Z]{2,6}$/.test(w)) {
        n += Math.min(w.length, 4);
      } else if (!VI_MARKS.test(w) && /^[a-zA-Z]+$/.test(w) && w.length > 4) {
        n += Math.ceil(w.length / 3);
      } else {
        n += 1;
      }
    }
    return n;
  }

  const countEnWords = (s) => (String(s).match(/[A-Za-z][A-Za-z'-]*/g) || []).length;
  /** Tách transcript dài tại ranh giới cụm từ; ký tự dấu câu luôn ở lại cùng câu trước. */
  function splitTextRange(flat, start, end) {
    const ranges = [];
    let cursor = start;
    while (end - cursor > MAX_SENTENCE_CHARS) {
      const limit = cursor + MAX_SENTENCE_CHARS;
      let boundary = -1;
      for (const mark of [',', ';', ':', '—', '–']) {
        boundary = Math.max(boundary, flat.lastIndexOf(mark, limit - 1) + 1);
      }
      if (boundary < cursor + MAX_SENTENCE_CHARS * 0.65) {
        boundary = flat.lastIndexOf(' ', limit);
      }
      if (boundary <= cursor) boundary = limit;
      while (boundary > cursor && /\s/.test(flat[boundary - 1])) boundary--;
      ranges.push([cursor, boundary]);
      cursor = boundary;
      while (cursor < end && /\s/.test(flat[cursor])) cursor++;
    }
    if (cursor < end) ranges.push([cursor, end]);
    return ranges;
  }

  function estimateChunkOutputTokens(segment) {
    return Math.ceil((String(segment.en || '').length + String(segment.vi || '').length) / 2) + 25;
  }


  /** Gộp cue (cắt theo dòng hiển thị) thành câu hoàn chỉnh, giữ ánh xạ vị trí ký tự -> mốc thời gian để câu bắt đầu giữa cue vẫn có timestamp hợp lý. */
  function cuesToSentences(cues) {
    let flat = '';
    const charStart = [];
    const charEnd = [];
    const exactStartAt = new Map();
    const exactEndAt = new Map();

    for (const c of cues) {
      const offset = flat.length;
      const t = c.text;
      if (!t.length) continue;
      exactStartAt.set(offset, c.start);
      for (let i = 0; i < t.length; i++) {
        charStart.push(c.start + (c.end - c.start) * (i / t.length));
        charEnd.push(c.start + (c.end - c.start) * ((i + 1) / t.length));
      }
      exactEndAt.set(offset + t.length - 1, c.end);
      flat += t + ' ';
      charStart.push(c.end);
      charEnd.push(c.end);
    }

    const sentences = [];
    function appendRange(start, end) {
      while (start < end && /\s/.test(flat[start])) start++;
      while (end > start && /\s/.test(flat[end - 1])) end--;
      for (const [partStart, partEnd] of splitTextRange(flat, start, end)) {
        const text = flat.slice(partStart, partEnd).trim();
        if (!text) continue;
        const actualStart = partStart + (flat.slice(partStart, partEnd).length - flat.slice(partStart, partEnd).trimStart().length);
        const actualEnd = actualStart + text.length - 1;
        sentences.push({
          text,
          start: exactStartAt.has(actualStart) ? exactStartAt.get(actualStart) : charStart[actualStart],
          end: exactEndAt.has(actualEnd) ? exactEndAt.get(actualEnd) : charEnd[actualEnd],
          anchorExact: exactStartAt.has(actualStart),
        });
      }
    }

    const ABBREV_RE = /(?:^|[\s([."'])(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|Ph\.D|etc|e\.g|i\.e|vs|Fig|No|Inc|Ltd|Co|Corp|St|Ave|Blvd|[A-Z])\.$/i;
    const boundaryRe = /[.!?]+["')\]]*(?=\s+|$)/g;
    let m;
    let lastEnd = 0;
    while ((m = boundaryRe.exec(flat)) !== null) {
      const endIdx = m.index + m[0].length;
      const candidate = flat.slice(lastEnd, endIdx);
      if (m[0].startsWith('.') && !m[0].startsWith('..') && ABBREV_RE.test(candidate.trimEnd())) {
        continue;
      }
      appendRange(lastEnd, endIdx);
      lastEnd = endIdx;
      while (lastEnd < flat.length && /\s/.test(flat[lastEnd])) lastEnd++;
    }

    appendRange(lastEnd, flat.length);
    return sentences;
  }

  function buildPlan(cues, duration, opts) {
    opts = opts || {};
    const rate = opts.viSyllablesPerSec || DEFAULT_RATE;
    const stretchMax = opts.stretchMax || STRETCH_MAX;

    const boundedCues = cues
      .filter((cue) => (
        Number.isFinite(cue.start)
        && Number.isFinite(cue.end)
        && cue.end > cue.start
        && cue.start < duration
        && cue.end > 0
        && typeof cue.text === 'string'
        && cue.text.length > 0
      ))
      .map((cue) => ({
        ...cue,
        start: Math.max(0, cue.start),
        end: Math.min(duration, cue.end),
      }))
      .sort((a, b) => (a.start - b.start) || (a.end - b.end));
    const sentences = cuesToSentences(boundedCues);
    let adjustedOverlaps = 0;
    for (let i = 0; i < sentences.length; ) {
      let j = i + 1;
      while (j < sentences.length && sentences[j].start <= sentences[i].start) j++;
      if (j - i > 1) {
        const runStart = sentences[i].start;
        let maxEnd = sentences[i].end;
        for (let k = i + 1; k < j; k++) {
          if (sentences[k].end > maxEnd) maxEnd = sentences[k].end;
        }
        const nextDistinct = j < sentences.length ? sentences[j].start : duration;
        const runLimit = nextDistinct > runStart ? nextDistinct : Math.min(duration, Math.max(maxEnd, runStart + 0.5 * (j - i)));
        const span = Math.max(0, runLimit - runStart);
        if (span > 0) {
          const step = span / (j - i);
          for (let k = i; k < j; k++) {
            const idx = k - i;
            sentences[k].start = Math.min(duration, +(runStart + step * idx).toFixed(3));
            const nextBound = +(runStart + step * (idx + 1)).toFixed(3);
            if (sentences[k].end <= sentences[k].start) {
              sentences[k].end = Math.min(duration, Math.max(sentences[k].start + 0.1, nextBound));
            }
          }
          adjustedOverlaps += (j - i) - 1;
        }
      }
      i = j;
    }
    const segments = sentences
      .map((s, i) => {
        const slot = +(s.end - s.start).toFixed(3);
        const nextStart = i + 1 < sentences.length ? sentences[i + 1].start : duration;
        const windowEnd = nextStart > s.end
          ? Math.max(s.end, nextStart - BORROW_GAP_SEC)
          : Math.max(s.start, nextStart);
        const usable = Math.max(0, windowEnd - s.start);
        const max = Math.max(1, Math.floor(usable * rate * stretchMax));
        const target = Math.round(slot * rate);
        return {
          id: i + 1,
          start: Math.min(duration, +s.start.toFixed(3)),
          end: Math.min(duration, +s.end.toFixed(3)),
          windowEnd: Math.min(duration, +windowEnd.toFixed(3)),
          slot,
          usableSlot: +usable.toFixed(3),
          anchorExact: s.anchorExact,
          en: s.text,
          enWords: countEnWords(s.text),
          budget: { target, max },
        };
      })
      .filter((segment) => segment.end > segment.start && segment.windowEnd > segment.start)
      .map((segment, i) => ({ ...segment, id: i + 1 }));

    const totalSlot = +segments.reduce((a, g) => a + g.slot, 0).toFixed(2);
    return {
      videoDuration: duration,
      calibration: {
        viSyllablesPerSec: rate,
        stretchMin: STRETCH_MIN,
        stretchMax,
        note: rate === DEFAULT_RATE
          ? 'baseline TTS API — hiệu chỉnh lại trong Cài đặt sau khi chạy thử'
          : 'đã hiệu chỉnh theo Cài đặt',
      },
      stats: {
        cues: cues.length,
        sentences: segments.length,
        adjustedOverlaps,
        totalSlotSec: totalSlot,
        anchorsExact: segments.filter((g) => g.anchorExact).length,
        totalTargetSyllables: segments.reduce((a, g) => a + g.budget.target, 0),
      },
      segments,
    };
  }

  /** Group subtitle segments by their timeline duration for progressive long-video jobs. */
  function chunkByDuration(segments, durationSeconds = 120, options = {}) {
    const limit = Math.max(30, Number(durationSeconds) || 120);
    const hasFirstLimit = options && Number.isFinite(Number(options.firstBatchSeconds)) && Number(options.firstBatchSeconds) > 0;
    const firstLimit = hasFirstLimit ? Math.max(15, Number(options.firstBatchSeconds)) : limit;
    const batches = [];
    let batch = [];
    let batchStart = null;
    for (const segment of segments || []) {
      const start = Number(segment.start) || 0;
      const activeLimit = batches.length === 0 ? firstLimit : limit;
      if (batch.length && start - batchStart >= activeLimit) {
        batches.push(batch);
        batch = [];
      }
      if (!batch.length) batchStart = start;
      batch.push(segment);
    }
    if (batch.length) batches.push(batch);
    return batches;
  }

  /** Pack segments within independent input, output and row-count budgets. */
  function chunkSegments(segments, limits) {
    limits = limits || {};
    const maxSegments = limits.maxSegments || 80;
    const maxInputChars = limits.maxInputChars || Infinity;
    const maxOutputTokens = limits.maxOutputTokens || Infinity;
    const chunks = [];
    let current = [];
    let inputChars = 0;
    let outputTokens = 0;

    for (const segment of segments) {
      const chars = String(segment.en || '').length + String(segment.vi || '').length;
      const tokens = estimateChunkOutputTokens(segment);
      if (current.length && (
        current.length >= maxSegments
        || inputChars + chars > maxInputChars
        || outputTokens + tokens > maxOutputTokens
      )) {
        chunks.push(current);
        current = [];
        inputChars = 0;
        outputTokens = 0;
      }
      current.push(segment);
      inputChars += chars;
      outputTokens += tokens;
    }
    if (current.length) chunks.push(current);
    return chunks;
  }

  function buildTerminologySystemPrompt() {
    return [
      'Bạn là biên tập viên thuật ngữ học thuật Anh-Việt cho bài giảng trực tuyến.',
      'Đọc mẫu transcript, xác định đúng lĩnh vực và lập glossary dùng thống nhất khi lồng tiếng.',
      '',
      'QUY TẮC:',
      '- Chỉ lấy tối đa 8 thuật ngữ có rủi ro dịch sai cao nhất.',
      '- Không liệt kê từ phổ thông, từ chỉ xuất hiện một lần mà nghĩa đã rõ, hoặc biến thể trùng nhau.',
      '- Chỉ dịch sang tiếng Việt khi đó là cách gọi chuẩn, tự nhiên mà giới chuyên môn Việt Nam thực sự dùng.',
      '- Giữ nguyên tên riêng, tên sản phẩm và thuật ngữ mà người Việt trong ngành thường dùng bằng tiếng Anh.',
      '- Không dịch từng chữ nếu nghĩa chuyên ngành khác nghĩa thông thường.',
      '- Chỉ đưa vào glossary khi đủ chắc chắn; nếu còn phụ thuộc ngữ cảnh từng câu thì bỏ qua.',
      '- Không thêm diễn giải, định nghĩa hoặc kiến thức ngoài transcript.',
      '',
      'Mỗi mục có action="keep" khi phải giữ nguyên canonical English, hoặc action="translate" khi có thuật ngữ Việt tự nhiên.',
      'Mặc định là action="translate". Bản lồng tiếng để nghe: câu lẫn quá nhiều từ tiếng Anh thì rất khó nghe.',
      'Chỉ dùng action="keep" cho tên riêng, tên sản phẩm, định danh trong code, viết tắt,',
      'và những thuật ngữ lõi mà giảng viên Việt gần như luôn nói bằng tiếng Anh',
      '(ví dụ machine learning, gradient descent, overfitting, framework).',
      'Không được dịch đen nhãn kỹ thuật mang tính ẩn dụ hay tên pattern — thà giữ tiếng Anh còn hơn dịch sai nghĩa.',
      'Còn lại, nếu tiếng Việt có cách gọi thông dụng thì dùng: loss function -> hàm mất mát, layer -> lớp, training -> huấn luyện.',
      '',
      'CHỈ trả JSON đúng dạng:',
      '{"subject":"lĩnh vực cụ thể","terms":[{"source":"English term","target":"cách dùng thống nhất","action":"keep|translate"}]}',
    ].join('\n');
  }

  function buildTerminologyUserPrompt(segments) {
    const transcript = segments.map((segment) => segment.en).join(' ').slice(0, 10000);
    return 'MẪU TRANSCRIPT BÀI GIẢNG:\n' + transcript;
  }

  function buildTerminologyRetryUserPrompt(segments) {
    const transcript = segments.map((segment) => segment.en).join(' ').slice(0, 6000);
    return [
      'Chỉ chọn tối đa 5 thuật ngữ chuyên ngành dễ dịch sai từ transcript sau.',
      'Với mỗi thuật ngữ, dùng action="translate" nếu tiếng Việt có cách gọi thông dụng; chỉ keep khi ngành luôn nói bằng tiếng Anh.',
      'Trả JSON object ngắn, không giải thích.',
      '',
      transcript,
    ].join('\n');
  }

  function parseTerminologyResponse(text) {
    const data = extractJson(text);
    const subject = data && typeof data.subject === 'string'
      ? data.subject.trim().slice(0, 120)
      : '';
    const sourceTerms = data && Array.isArray(data.terms) ? data.terms : [];
    const seen = new Set();
    const terms = [];
    for (const term of sourceTerms) {
      if (!term || typeof term.source !== 'string' || typeof term.target !== 'string') continue;
      const source = term.source.trim().slice(0, 120);
      const rawTarget = term.target.trim().slice(0, 120);
      const key = source.toLocaleLowerCase('en');
      if (!source || !rawTarget || seen.has(key)) continue;
      seen.add(key);
      const action = term.action === 'translate' ? 'translate' : 'keep';
      const target = action === 'keep' ? source : rawTarget;
      terms.push({ source, target, action });
      if (terms.length >= 8) break;
    }
    return { subject, terms };
  }

  function buildTranslateSystemPrompt(rate, terminology, options) {
    terminology = terminology || {};
    const compaction = Boolean(options && options.compaction);
    const durationGuidance = compaction
      ? [
        'Đây là bước rút gọn cuối cho các câu đang dài hơn giới hạn tối đa.',
        'Đưa câu xuống dưới giới hạn tối đa bằng cách diễn đạt ngắn gọn theo tiếng Việt tự nhiên.',
        'Không bỏ phủ định, điều kiện, số liệu, đối tượng hoặc ý chính; không thay câu tự nhiên bằng calque để ép đủ số.',
      ]
      : [
        'Mỗi câu có mục tiêu âm tiết để giữ nhịp lồng tiếng; hãy cố gắng đạt bằng cách diễn đạt gọn tự nhiên.',
        'Hạn mức là mục tiêu ở lượt dịch đầu, không phải lý do để bám từng từ hoặc làm câu gượng.',
        'Nếu không thể vừa đúng nghĩa, tự nhiên vừa đủ hạn mức, hãy giữ câu đầy đủ và tự nhiên; bước rút gọn riêng sẽ xử lý.',
      ];
    const courseTerms = Array.isArray(terminology.terms) ? terminology.terms : [];
    const courseGlossaryLines = courseTerms.length
      ? courseTerms.map((term) => '  ' + term.source + ' [' + term.action + '] -> ' + term.target).join('\n')
      : '  (chưa có; tự suy luận thận trọng từ ngữ cảnh)';
    const subject = terminology.subject || 'tự xác định từ nội dung';
    return [
      'Bạn là biên dịch viên học thuật Anh-Việt, chuyên dịch bài giảng và khoá học để lồng tiếng.',
      'Lĩnh vực bài học: ' + subject + '.',
      '',
      'THỨ TỰ ƯU TIÊN:',
      '1. Đúng nghĩa học thuật và đúng ngữ cảnh chuyên ngành.',
      '2. Nhất quán thuật ngữ trong toàn bài.',
      '3. Tự nhiên, rõ ràng khi giảng bằng tiếng Việt.',
      '4. Vừa thời lượng lồng tiếng.',
      '',
      'ĐỘ CHÍNH XÁC HỌC THUẬT:',
      '- Giữ nguyên phủ định, điều kiện, mức độ chắc chắn, quan hệ nguyên nhân-kết quả và phép so sánh.',
      '- Câu định nghĩa phải giữ đúng đối tượng và thuộc tính; không đảo nghĩa, suy diễn hay thêm kiến thức.',
      '- Giữ nguyên tên riêng, tổ chức, sản phẩm, công thức, biến, đơn vị và ký hiệu chuyên môn.',
      '- Tuân thủ action trong glossary: keep nghĩa là giữ canonical English; translate nghĩa là dùng target.',
      '- Dịch sang tiếng Việt mọi thứ có cách gọi thông dụng. Đây là bản để NGHE: một câu lẫn nhiều từ tiếng Anh nghe rất mệt.',
      '- Chỉ giữ tiếng Anh cho tên riêng, tên sản phẩm, định danh code, viết tắt, và thuật ngữ lõi mà giảng viên Việt gần như luôn nói bằng tiếng Anh.',
      '- Cố gắng không quá hai cụm tiếng Anh trong một câu. Nếu câu đang lẫn nhiều hơn thế, dịch bớt những cụm có cách gọi Việt rõ ràng.',
      '- Không dịch đen nhãn kỹ thuật mang tính ẩn dụ, idiom hay tên pattern: chỗ nào dịch ra sai nghĩa thì giữ nguyên tiếng Anh.',
      '- Dịch theo ý trọn vẹn, không giữ trật tự từ hay khung ngữ pháp tiếng Anh; chủ động đảo/recast câu theo cách người Việt thường nói.',
      '- Dịch idiom và phrasal verb theo nghĩa toàn cụm, xét chủ thể và ngữ cảnh; không ghép nghĩa từng từ. Ví dụ: “the approach can break down” -> “cách tiếp cận có thể gặp trục trặc/không còn hiệu quả”, không dịch máy móc thành “có thể hỏng”.',
      '- Thầm đọc câu dịch như lời giảng. Nếu nghe như văn dịch, thừa đại từ hoặc dùng kết hợp từ người Việt không nói, hãy viết lại trước khi trả JSON.',
      '',
      'GLOSSARY TỰ ĐỘNG CỦA BÀI:',
      courseGlossaryLines,
      '',
      'GIỚI HẠN THỜI LƯỢNG:',
      'Tốc độ tham chiếu là ' + rate + ' âm tiết/giây.',
      'Âm tiết đếm theo tiếng cách nhau bằng khoảng trắng; thuật ngữ tiếng Anh giữ',
      'nguyên tính theo số âm tiết khi đọc lên (roughly ceil(độ_dài/3)).',
      ...durationGuidance,
      'Cắt cụm độn quen thuộc của dịch máy: "Đó là lý do tại sao" thành "Vì thế",',
      '"Điều này có nghĩa là" thành "Tức là"; bỏ "việc", "một cách", "sự" khi không cần.',
      '',
      'VĂN PHONG: giọng giảng viên trung tính, mạch lạc, câu ngắn thuận tai; dùng "chúng ta" cho inclusive we.',
      'Số/ký hiệu viết thành chữ như cách người Việt đọc, ví dụ "O(n)" -> "ô của en".',
      '',
      'CHỈ trả về JSON, không kèm giải thích, không bọc trong code fence, đúng dạng:',
      '{"segments":[{"id":1,"vi":"..."},{"id":2,"vi":"..."}]}',
    ].join('\n');
  }

  function buildTranslateUserPrompt(segments) {
    const lines = segments.map((g) => {
      const rate = g.__rate || DEFAULT_RATE;
      const roomy = g.slot * rate * ROOMY_RATIO > g.budget.target;
      const cap = roomy ? g.budget.max + ' (thoải mái)' : String(g.budget.max);
      return g.id + '\t[mục tiêu ≤ ' + cap + ' âm tiết]\t' + g.en;
    });
    return 'CÂU CẦN DỊCH (id, hạn mức, nội dung):\n' + lines.join('\n');
  }

  function buildCompactUserPrompt(rows) {
    const lines = rows.map((row) => (
      row.id + '\t[tối đa ' + row.max + ' âm tiết]\tEN: ' + row.en + '\tVI hiện tại: ' + row.vi
    ));
    return [
      'RÚT GỌN CÁC CÂU SAU ĐỂ VỪA THỜI LƯỢNG.',
      'Giữ nguyên nghĩa học thuật, thuật ngữ, phủ định, điều kiện, số liệu và quan hệ logic.',
      'Chỉ bỏ từ đệm hoặc diễn đạt cô đọng hơn; không tóm tắt mất ý.',
      'CHỈ trả JSON dạng {"segments":[{"id":1,"vi":"..."}]}.',
      '',
      lines.join('\n'),
    ].join('\n');
  }

  function buildReviewSystemPrompt(rate, terminology) {
    terminology = terminology || {};
    const glossaryLines = Array.isArray(terminology.terms) && terminology.terms.length
      ? terminology.terms.map((term) => '  ' + term.source + ' [' + term.action + '] -> ' + term.target).join('\n')
      : '  (không có)';
    return [
      'Bạn là biên tập viên độc lập kiểm định bản dịch bài giảng Anh-Việt.',
      'Lĩnh vực: ' + (terminology.subject || 'tự xác định từ nội dung') + '.',
      '',
      'Đối chiếu từng câu EN-VI và tự sửa khi cần:',
      '- Phát hiện nghĩa sai theo ngữ cảnh, false friend, dịch từng chữ và thuật ngữ không tự nhiên.',
      '- Bảo toàn phủ định, điều kiện, số liệu, định nghĩa, quan hệ logic và mức độ chắc chắn.',
      '- Dùng glossary để giữ nhất quán, nhưng xem đây là bản nháp tự động: sửa cách dịch nếu glossary mâu thuẫn với câu gốc hoặc ngữ cảnh ngành.',
      '- Không chấp nhận bản dịch đen của nhãn ẩn dụ, idiom, tên pattern hay tên khái niệm nếu giới chuyên môn thường giữ canonical English.',
      '- Viết như giảng viên Việt Nam nói, không như bản dịch máy.',
      '- Không thêm kiến thức, giải thích hoặc ý không có trong câu gốc.',
      '- Tôn trọng hạn mức âm tiết; chỉ rút gọn cách diễn đạt, không bỏ ý chính.',
      '',
      'GLOSSARY TỰ ĐỘNG CỦA BÀI:',
      glossaryLines,
      '',
      'Tốc độ tham chiếu: ' + rate + ' âm tiết/giây.',
      'Trả lại TẤT CẢ id được cung cấp, kể cả câu không cần sửa.',
      'CHỈ trả JSON dạng {"segments":[{"id":1,"vi":"..."}]}.',
    ].join('\n');
  }

  function buildReviewUserPrompt(rows) {
    return 'CÂU CẦN KIỂM ĐỊNH:\n' + rows.map((row) => (
      row.id + '\t[tối đa ' + row.max + ' âm tiết]\tEN: ' + row.en + '\tVI: ' + row.vi
    )).join('\n');
  }

  function buildGlossaryCompliancePrompt(rows, terms) {
    const termLines = terms.map((term) => '  ' + term.source + ' -> ' + term.target).join('\n');
    const rowLines = rows.map((row) => (
      row.id + '\tEN: ' + row.en + '\tVI hiện tại: ' + row.vi
    )).join('\n');
    return [
      'SỬA CÁC CÂU SAU ĐỂ KHÔI PHỤC CANONICAL TERM BẮT BUỘC.',
      'Giữ nguyên nghĩa, phủ định, số liệu và thời lượng gần nhất có thể.',
      'Không thêm giải thích. Chỉ thay phần thuật ngữ sai hoặc bị dịch đen.',
      'CANONICAL TERM PHẢI GIỮ:',
      termLines,
      '',
      'CÂU CẦN SỬA:',
      rowLines,
      '',
      'CHỈ trả JSON dạng {"segments":[{"id":1,"vi":"..."}]}.',
    ].join('\n');
  }

  function buildTerminologyReviewSystemPrompt() {
    return [
      'Bạn là biên tập viên thuật ngữ học thuật Anh-Việt độc lập.',
      'Kiểm định glossary tự sinh cho một bài giảng trước khi dùng để dịch.',
      '',
      'Chỉ giữ thuật ngữ chính xác và thực sự hữu ích. Sửa hoặc bỏ mục sai ngữ cảnh.',
      'Không chấp nhận dịch đen nhãn ẩn dụ, idiom, tên pattern hoặc khái niệm có canonical English được giới chuyên môn Việt Nam dùng.',
      'Tự kiểm tra độ tự nhiên: nếu target nghe như hình ảnh đen, từ phổ thông ghép máy móc hoặc văn dịch, đặt action="keep" và target bằng source.',
      'Ngược lại, mục nào có cách gọi Việt thông dụng mà đang để action="keep" thì đổi sang "translate" — bản lồng tiếng lẫn quá nhiều tiếng Anh rất khó nghe.',
      'Không thêm kiến thức ngoài transcript.',
      '',
      'CHỈ trả JSON đúng dạng:',
      '{"subject":"lĩnh vực cụ thể","terms":[{"source":"English term","target":"cách dùng thống nhất","action":"keep|translate"}]}',
    ].join('\n');
  }

  function buildTerminologyReviewUserPrompt(terminology) {
    return 'GLOSSARY CẦN KIỂM ĐỊNH:\n' + JSON.stringify(terminology || { subject: '', terms: [] });
  }

  /** Trích JSON khoan dung */
  function extractJson(text) {
    let s = String(text).trim();
    s = s.replace(/^```[a-z]*\n?/i, '').replace(/```\s*$/i, '').trim();
    try { return JSON.parse(s); } catch (e) { /* thử tiếp */ }
    const objMatch = s.match(/\{[\s\S]*\}/);
    if (objMatch) { try { return JSON.parse(objMatch[0]); } catch (e) { /* fallthrough */ } }
    const arrMatch = s.match(/\[[\s\S]*\]/);
    if (arrMatch) { try { return JSON.parse(arrMatch[0]); } catch (e) { /* fallthrough */ } }
    throw new Error('Không trích được JSON từ phản hồi: ' + s.slice(0, 200));
  }

  /** Chuẩn hoá phản hồi model về mảng {id, vi} — chấp nhận cả {segments */
  function parseTranslationResponse(text) {
    const data = extractJson(text);
    const arr = Array.isArray(data) ? data : (data && Array.isArray(data.segments) ? data.segments : null);
    if (!arr) throw new Error('Phản hồi không có mảng "segments"');
    return arr
      .filter((r) => (
        r
        && (typeof r.id === 'number' || typeof r.id === 'string')
        && typeof r.vi === 'string'
        && r.vi.trim().length > 0
      ))
      .map((r) => ({ id: +r.id, vi: r.vi.trim() }));
  }

  /** Glossary có thực sự dùng được không. */
  function isUsableTerminology(terminology) {
    return Boolean(
      terminology
      && typeof terminology.subject === 'string'
      && terminology.subject.trim()
      && Array.isArray(terminology.terms)
      && terminology.terms.length > 0,
    );
  }

  /** Điều chỉnh tốc độ đọc khi có số đo tổng hợp thực tế. */
  function nextCalibratedRate(current, measured) {
    const now = Number(current) || DEFAULT_RATE;
    const seen = Number(measured);
    if (!Number.isFinite(seen) || seen < RATE_MIN || seen > RATE_MAX) return now;
    const blended = now * (1 - RATE_ALPHA) + seen * RATE_ALPHA;
    return Math.round(Math.min(RATE_MAX, Math.max(RATE_MIN, blended)) * 10) / 10;
  }

  function verifyPlan(plan, translated, rate) {
    rate = rate || plan.calibration.viSyllablesPerSec || DEFAULT_RATE;
    const byId = new Map(translated.map((r) => [r.id, r.vi]));
    const rows = plan.segments.map((g) => {
      const vi = byId.get(g.id);
      if (vi === undefined) return { id: g.id, start: g.start, slot: g.slot, vi: null, status: 'THIẾU' };
      const syl = countViSyllables(vi);
      const need = syl / rate;
      const usable = Number.isFinite(g.usableSlot) ? g.usableSlot : g.slot;
      const ratio = usable > 0 ? need / usable : 99;
      let status = 'ok';
      if (ratio > STRETCH_MAX) status = 'VƯỢT';
      else if (ratio > 1) status = 'nén nhẹ';
      return { id: g.id, start: g.start, end: g.end, slot: g.slot, en: g.en, vi, syl, need: +need.toFixed(2), ratio: +ratio.toFixed(2), status };
    });
    const overflow = rows.filter((r) => r.status === 'VƯỢT' || r.status === 'THIẾU');
    return { rows, overflow, overflowCount: overflow.length, total: rows.length };
  }

  /** Recalculate target/max syllable budgets for segments using an updated speaking rate. */
  function rebalanceSegments(segments, viSyllablesPerSec, stretchMax = STRETCH_MAX) {
    const rate = Number(viSyllablesPerSec) || DEFAULT_RATE;
    const stretch = Number(stretchMax) || STRETCH_MAX;
    return (segments || []).map((segment) => {
      const slot = Number.isFinite(segment.slot) ? segment.slot : Math.max(0, segment.end - segment.start);
      const usable = Number.isFinite(segment.usableSlot) ? segment.usableSlot : slot;
      return {
        ...segment,
        budget: {
          target: Math.round(slot * rate),
          max: Math.max(1, Math.floor(usable * rate * stretch)),
        },
      };
    });
  }

  DUB.plan = {
    STRETCH_MIN, STRETCH_MAX, DEFAULT_RATE,
    countViSyllables, buildPlan, rebalanceSegments, chunkSegments, chunkByDuration, nextCalibratedRate,
    isUsableTerminology,
    buildTerminologySystemPrompt, buildTerminologyUserPrompt, buildTerminologyRetryUserPrompt,
    parseTerminologyResponse,
    buildTerminologyReviewSystemPrompt, buildTerminologyReviewUserPrompt,
    buildTranslateSystemPrompt, buildTranslateUserPrompt, buildCompactUserPrompt,
    buildReviewSystemPrompt, buildReviewUserPrompt,
    buildGlossaryCompliancePrompt,
    extractJson, parseTranslationResponse, verifyPlan,
  };
})();
