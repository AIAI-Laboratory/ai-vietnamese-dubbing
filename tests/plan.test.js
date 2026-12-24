/** Chạy */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const context = { globalThis: {} };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '..', 'extension', 'lib', 'plan.js'), 'utf8'),
  context,
);
const plan = context.DUB.plan;

const cue = (start, end, text) => ({ start, end, text });

test('prompt dịch ưu tiên lời Việt tự nhiên; compaction mới siết hạn mức', () => {
  const translate = plan.buildTranslateSystemPrompt(3.8, { subject: 'X', terms: [] });
  assert.ok(translate.includes('không giữ trật tự từ hay khung ngữ pháp tiếng Anh'));
  assert.ok(translate.includes('the approach can break down'));
  assert.ok(translate.includes('Hạn mức là mục tiêu ở lượt dịch đầu'));
  assert.ok(!translate.includes('Bản dịch KHÔNG ĐƯỢC vượt hạn mức đó'));

  const compact = plan.buildTranslateSystemPrompt(3.8, { subject: 'X', terms: [] }, { compaction: true });
  assert.ok(compact.includes('bước rút gọn cuối'));
  assert.ok(compact.includes('xuống dưới giới hạn tối đa'));
});

test('hạn mức âm tiết mượn khoảng lặng tới sát câu kế', () => {
  const built = plan.buildPlan(
    [cue(0, 2, 'First sentence.'), cue(6, 7, 'Second one.')],
    10,
    { viSyllablesPerSec: 2 },
  );
  const [first, second] = built.segments;

  assert.strictEqual(first.slot, 2);
  assert.ok(first.usableSlot > 5.9 && first.usableSlot < 6);
  assert.ok(Math.abs(first.windowEnd - 5.92) < 0.01, 'audio và phụ đề được dùng khoảng lặng tới sát câu kế');
  assert.ok(first.budget.max > Math.floor(first.slot * 2 * 1.15));
  assert.strictEqual(first.budget.target, 4);
  assert.ok(second.usableSlot > 3.9 && second.usableSlot < 4);
  assert.ok(Math.abs(second.windowEnd - 9.92) < 0.01, 'câu cuối có thể dùng thời gian còn lại của video');
});

test('câu phụ đề chồng thời gian không được cấp cửa sổ audio chồng lấn', () => {
  const built = plan.buildPlan(
    [cue(0, 5, 'First sentence.'), cue(4, 6, 'Second sentence.')],
    8,
    { viSyllablesPerSec: 3.8 },
  );
  const [first, second] = built.segments;

  assert.strictEqual(first.windowEnd, 4);
  assert.strictEqual(first.usableSlot, 4);
  assert.strictEqual(first.windowEnd, second.start);
});

test('verifyPlan chấm theo khe đã mượn, không phải khe hiển thị', () => {
  const built = plan.buildPlan([cue(0, 2, 'Hello there.'), cue(6, 7, 'Bye.')], 10, {
    viSyllablesPerSec: 2,
  });
  const translated = [
    { id: 1, vi: 'một hai ba bốn năm sáu bảy tám' },
    { id: 2, vi: 'chào' },
  ];
  const verified = plan.verifyPlan(built, translated, 2);
  assert.strictEqual(verified.overflowCount, 0);
  assert.strictEqual(verified.rows[0].status, 'ok');
});

test('plan cũ trong cache không có usableSlot vẫn chấm được', () => {
  const legacy = {
    calibration: { viSyllablesPerSec: 2 },
    segments: [{ id: 1, start: 0, end: 2, slot: 2, en: 'Hi.' }],
  };
  const verified = plan.verifyPlan(legacy, [{ id: 1, vi: 'một hai ba bốn năm sáu' }], 2);
  assert.strictEqual(verified.rows[0].status, 'VƯỢT');
});

test('tốc độ đọc hội tụ dần về số server đo được', () => {
  let rate = 3.8;
  const seen = [];
  for (let i = 0; i < 6; i++) {
    rate = plan.nextCalibratedRate(rate, 4.4);
    seen.push(rate);
  }
  assert.ok(seen[0] > 3.8 && seen[0] < 4.4, `bước đầu phải nhích dần, nhận ${seen[0]}`);
  assert.ok(seen.at(-1) > 4.2, `sau 6 lần phải gần 4.4, nhận ${seen.at(-1)}`);
  for (const r of seen) assert.strictEqual(r, Math.round(r * 10) / 10);
});

test('bỏ qua số đo vô lý thay vì phá cấu hình', () => {
  for (const bad of [null, undefined, 0, -1, NaN, 'nhanh', 12, 1.2]) {
    assert.strictEqual(plan.nextCalibratedRate(3.8, bad), 3.8, `giá trị ${bad} phải bị bỏ qua`);
  }
});

test('số đo trùng giá trị hiện tại không tạo thay đổi (không bust cache)', () => {
  assert.strictEqual(plan.nextCalibratedRate(3.8, 3.8), 3.8);
});

test('glossary rỗng ruột bị coi là không dùng được', () => {
  const ok = { subject: 'Software Engineering', terms: [{ source: 'code smell', target: 'code smell', action: 'keep' }] };
  assert.strictEqual(plan.isUsableTerminology(ok), true);
  for (const bad of [
    null,
    undefined,
    {},
    { subject: '', terms: [] },
    { subject: '   ', terms: [{ source: 'a', target: 'b' }] },
    { subject: 'Software Engineering', terms: [] },
    { subject: 'Software Engineering' },
  ]) {
    assert.strictEqual(plan.isUsableTerminology(bad), false, `phải loại: ${JSON.stringify(bad)}`);
  }
});

test('câu thiếu bản dịch bị đánh dấu THIẾU chứ không lọt qua', () => {
  const built = plan.buildPlan([cue(0, 2, 'One.'), cue(3, 5, 'Two.')], 8, {
    viSyllablesPerSec: 3.8,
  });
  const verified = plan.verifyPlan(built, [{ id: 1, vi: 'một hai' }], 3.8);
  assert.strictEqual(verified.rows[1].status, 'THIẾU');
  assert.strictEqual(verified.rows[1].vi, null);
  assert.strictEqual(verified.overflowCount, 1);
});

test('chunkSegments chia đủ và không mất câu nào', () => {
  const segments = Array.from({ length: 57 }, (_, i) => ({ id: i + 1 }));
  const chunks = plan.chunkSegments(segments, { maxSegments: 25 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(chunks.map((c) => c.length))), [25, 25, 7]);
  assert.strictEqual(chunks.flat().length, segments.length);
  assert.strictEqual(new Set(chunks.flat().map((s) => s.id)).size, segments.length);
});

test('chunkSegments tôn trọng ngân sách đầu vào mà không làm mất thứ tự', () => {
  const segments = Array.from({ length: 7 }, (_, i) => ({
    id: i + 1,
    en: 'x'.repeat(150),
  }));
  const chunks = plan.chunkSegments(segments, {
    maxSegments: 25,
    maxInputChars: 400,
    maxOutputTokens: 8192,
  });

  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(chunks.map((chunk) => chunk.map((segment) => segment.id)))),
    [[1, 2], [3, 4], [5, 6], [7]],
  );
});

test('câu liên tục không dấu câu được tách mà vẫn giữ text và timestamp trong video 1 giờ', () => {
  const text = Array.from({ length: 140 }, (_, i) => `word${i}`).join(' ');
  const duration = 3600;
  const built = plan.buildPlan([cue(0, duration, text)], duration);

  assert.ok(built.segments.length > 1);
  assert.ok(built.segments.every((segment) => segment.en.length <= 300));
  assert.strictEqual(
    built.segments.map((segment) => segment.en).join(' ').replace(/\\s+/g, ' ').trim(),
    text,
  );
  assert.strictEqual(built.segments[0].start, 0);
  assert.strictEqual(built.segments.at(-1).end, duration);
  assert.ok(built.segments.every(({ start, end }) => start >= 0 && start < end && end <= duration));
});

test('clip subtitle cues to video duration for long videos', () => {
  for (const duration of [1800, 3600]) {
    const built = plan.buildPlan(
      [
        cue(duration - 2, duration + 0.4, 'Final sentence.'),
        cue(duration + 1, duration + 2, 'Caption after the video.'),
      ],
      duration,
    );

    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(built.segments.map(({ start, end }) => ({ start, end })))),
      [{ start: duration - 2, end: duration }],
    );
    assert.ok(built.segments.every(({ start, end }) => start >= 0 && start < end && end <= duration));
  }
});

test('glossary hợp lệ đi qua, mọi biến thể rỗng bị chặn', () => {
  assert.strictEqual(
    plan.isUsableTerminology({ subject: 'X', terms: [{ source: 'a', target: 'a' }] }),
    true,
  );
  assert.strictEqual(plan.isUsableTerminology({ subject: 'X', terms: [] }), false);
});
