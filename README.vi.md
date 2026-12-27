<p align="center"><img src="extension/icons/synthdub-logo.svg" width="72" alt="Logo SynthDub"></p>
<h1 align="center">SynthDub — AI Vietnamese Dubbing</h1>
<p align="center">Extension Chrome lồng tiếng Việt và phụ đề song ngữ đồng bộ cho Coursera và YouTube.</p>
<p align="center"><a href="README.md">English</a> · Tiếng Việt · <a href="docs/ARCHITECTURE.md">Kiến trúc</a> · <a href="local-runtime/README.md">Hướng dẫn server</a></p>

SynthDub chạy cùng **một server cục bộ duy nhất** gọn nhẹ đảm nhiệm hai vai trò:
1. **LLM proxy**: chuyển tiếp yêu cầu dịch tới API tương thích OpenAI do bạn cấu hình trong extension (API key nằm trong Chrome storage, server không bao giờ lưu hoặc ghi log).
2. **TTS cục bộ**: tổng hợp giọng đọc tiếng Việt 44.1 kHz (hỗ trợ tự nhiên câu trộn thuật ngữ Anh–Việt) bằng **KorvaTTS** (Supertonic 3 ONNX, tối ưu CPU, **nhanh ~5× realtime**).

Không còn nhiều model chồng chéo, không tự fallback ngầm, và content script trên trình duyệt không gọi trực tiếp API ngoài.

## Kiến trúc tổng quan

```mermaid
flowchart LR
    Page["Video Coursera / YouTube"] <--> CS["content.js (Overlay, Phụ đề, Đồng bộ 80 ms)"]
    CS <-->|"Port dub-job"| SW["background.js (Prefetch, Speed động)"]
    SW <-->|"127.0.0.1:18765 (Bearer Token)"| GW["local-runtime/server.py"]
    GW -->|"Keep-Alive HTTPS"| LLM["OpenAI-Compatible LLM API"]
    GW -->|"ONNX CPU (steps=12, threads=6)"| TTS["KorvaTTS 44.1 kHz + Hậu xử lý WAV"]
    GW --> LOGS["Log tách file: runtime / llm / tts / client / http"]
```

Xem chi tiết pipeline, máy trạng thái đồng bộ, danh sách module và bảng tra lỗi tại [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Cài đặt và sử dụng nhanh

1. **Yêu cầu**: Docker Engine + Docker Compose v2 (hoặc Python 3.11+ và `uv` nếu chạy native).
2. **Khởi động server**:
   ```bash
   ./scripts/start-compose.sh
   # hoặc: make up
   ```
   Script tự tạo file `.env` (mode `0600`) chỉ chứa `SYNTHDUB_LOCAL_TOKEN`, build image gọn nhẹ chỉ gồm KorvaTTS và chạy tại `http://127.0.0.1:18765`.
   Lấy pairing token từ `.env` hoặc `docker compose logs server`.
3. **Nạp extension vào Chrome**:
   - Mở `chrome://extensions`
   - Bật **Developer mode**
   - Bấm **Load unpacked** và chọn thư mục `extension/`
4. **Cấu hình trong Options**:
   - **01 · Kết nối**: giữ mặc định `http://127.0.0.1:18765/v1`, dán pairing token, bấm **Kiểm tra kết nối**.
   - **02 · LLM**: chọn **API tương thích OpenAI**, nhập Base URL (ví dụ `https://api.openai.com/v1`), Model ID (hoặc bấm **Tải model**), và API key, sau đó lưu và kiểm tra.
   - **03 · Giọng đọc**: mặc định **`korvatts`** / **`khanh_vy`** (10 giọng nam/nữ có sẵn). Có thể bấm **Nghe thử** ngay tại đây.
   - **04 · Tùy chọn**: bật **Chế độ dịch nhanh (Fast mode)** để bỏ lượt review LLM phụ (giảm ~40–50% độ trễ dịch), bật/tắt trang hỗ trợ, chỉnh tốc độ khởi tạo (`3.3 âm tiết/giây`) và giao diện.
5. **Mở video** trên Coursera hoặc YouTube và bấm nút **SynthDub** trên thanh điều khiển player.

## Luồng streaming & đồng bộ đầu cuối

```mermaid
sequenceDiagram
    autonumber
    actor User as Người xem
    participant CS as content.js
    participant SW as background.js
    participant GW as server.py
    participant LLM as LLM API
    participant TTS as KorvaTTS

    User->>CS: Bấm nút SynthDub
    CS->>SW: START (videoId, durationSec, cues đã chuẩn hóa)
    SW->>GW: POST /v1/chat/completions (Batch 0: 30s + trace headers)
    GW->>LLM: Chuyển tiếp yêu cầu dịch
    LLM-->>GW: Bản dịch JSON
    GW-->>SW: Các câu Batch 0
    par Prefetch Batch 1 (120s)
        SW->>GW: POST /v1/chat/completions (Batch 1)
    and Tổng hợp Batch 0 (speed động 1.05x-1.32x)
        SW->>GW: POST /v1/audio/speech (segment, slotSec)
        GW->>TTS: Tổng hợp + cắt khoảng lặng đầu 30ms + limit 0.98
        TTS-->>GW: WAV mono 44.1 kHz
        GW-->>SW: WAV + ghi chỉ số vào tts.log
        SW-->>CS: WINDOW (base64, durationSec, segmentId)
        CS->>CS: Phát ngay, đồng bộ 80ms, đọc nốt đuôi câu
    end
    CS-->>SW: Batch sự kiện trace playback/sync
    SW-->>GW: POST /logs/events -> client.log
```

## Tính năng nổi bật

- **Phát nhanh & prefetch song song**: batch đầu chỉ dài **30 giây** để có tiếng ngay; các batch **2 phút** tiếp theo được **prefetch LLM ngầm** trong lúc batch hiện tại đang tổng hợp giọng đọc.
- **Đọc tự nhiên câu trộn Anh–Việt & sạch tiếng**: **KorvaTTS** (44.1 kHz, 10 giọng nam/nữ) chạy mượt trên CPU phổ thông; tự động cắt khoảng lặng thừa đầu câu giữ lại `30 ms` (+ fade-in `5 ms`) và soft peak-limit về `0.98` để hết rè/clip.
- **Chống mất câu & tách câu chuẩn xác**: chia đều các dòng transcript trùng giây, bảo toàn số thập phân/tên file/code/viết tắt (`0.01`, `v2.5`, `server.py`, `Dr.`, `U.S.`), loại bỏ cửa sổ rộng `0s`, và chặn ghi đè bản dịch bằng chuỗi rỗng hoặc dấu câu.
- **Tự đồng bộ & chống cắt đuôi câu**: tốc độ nền chuẩn **`3.3 âm tiết/giây`** (`RATE_ALPHA = 0.45`, tự hiệu chỉnh riêng theo `[server, model, giọng]`), tăng tốc native KorvaTTS (`1.05×–1.32×`) và playback (`0.90×–1.35×`, giữ nguyên cao độ), cho đọc nốt vào khoảng lặng (`<= 2.0 s`) hoặc tràn nhẹ (`<= 0.65 s` / `<= 30%` khe câu sau) để không mất chữ cuối.
- **Ổn định với video dài**: cơ chế sliding-window chỉ giữ tối đa **4 thẻ `<audio>`** sống quanh vị trí đang phát, kết hợp cache IndexedDB **128 MB**.
- **Đổi giọng trực tiếp & Chế độ dịch nhanh**: đổi giọng ngay trong trình phát không cần dịch lại, hoặc bật Fast mode để bỏ lượt kiểm định LLM phụ.
- **Log tách riêng từng phần & Swagger UI**: theo dõi trực tiếp `/logs/{runtime,llm,tts,client,http}.log` và thử API tại `http://127.0.0.1:18765/docs`.

## Danh sách 10 giọng đọc (`korvatts`)

Đo tốc độ đọc tự nhiên thực tế trên CPU tại `speed=1.05`, `steps=12` (trước khi scale speed động):

| Giới tính | Voice ID (Tốc độ đo thực tế) |
| :--- | :--- |
| Nữ (5) | `khanh_vy` *(mặc định, 3.16 syl/s)*, `bao_kim` *(3.30 syl/s)*, `ngoc_huyen` *(3.32 syl/s)*, `phuong_linh` *(3.19 syl/s)*, `quynh_nhu` *(3.22 syl/s)* |
| Nam (5) | `gia_bao` *(3.50 syl/s)*, `hoang_nam` *(3.23 syl/s)*, `huu_dat` *(3.10 syl/s)*, `quang_huy` *(3.17 syl/s)*, `thanh_phong` *(3.49 syl/s)* |

## Bản đồ tài liệu

| Tài liệu | Nội dung |
| :--- | :--- |
| [README.md](README.md) | Tổng quan tiếng Anh, cài đặt nhanh, tính năng và bảng giọng đọc. |
| [README.vi.md](README.vi.md) | Bản tiếng Việt tương đương của tài liệu này. |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Sơ đồ Mermaid chi tiết, hằng số pipeline, máy trạng thái đồng bộ, bảng module và xử lý sự cố. |
| [local-runtime/README.md](local-runtime/README.md) | Hướng dẫn Docker & native `uv`, biến môi trường, benchmark, log tách file và API/Swagger. |

## Phát triển

```bash
npm ci --ignore-scripts
make check
```

`make check` kiểm tra cú pháp JS/shell/Python/manifest, TypeScript `checkJs`, **143** test Node và **23** test Python của server (toàn bộ dùng mock, không tốn phí API). `make start` chạy kiểm tra rồi mở profile Chrome riêng.

## Bảo mật & quyền riêng tư

- Server chỉ mở trên loopback (`127.0.0.1:18765`) và bắt buộc xác thực Bearer pairing token.
- File `.env` chỉ chứa pairing token (mode `0600`). API key LLM lưu trong Chrome storage (không mã hóa — hãy bảo vệ browser profile) và chỉ đi qua gateway khi có request, server không lưu hay ghi log key.
- Dữ liệu trace gửi tới `POST /logs/events` tự động lọc bỏ mọi field chứa secret/token/key/auth/password.
- Endpoint ngoài loopback bắt buộc dùng HTTPS. Video và âm thanh gốc không bao giờ được tải lên.

## Giấy phép

[Apache-2.0](LICENSE). API và model bên thứ ba có điều khoản riêng.
