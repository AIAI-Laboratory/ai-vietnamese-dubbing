# SynthDub Server (Gateway + KorvaTTS)

<p><a href="../README.md">English README</a> · <a href="../README.vi.md">Tiếng Việt README</a> · <a href="../docs/ARCHITECTURE.md">Architecture & Diagrams</a></p>

Server cục bộ gọn nhẹ, bắt buộc chạy cùng extension SynthDub. Server chỉ lắng nghe trên loopback (`127.0.0.1:18765`), đóng vai trò proxy cho LLM OpenAI-compatible và tích hợp sẵn **một engine TTS duy nhất**: **KorvaTTS** (Supertonic 3 ONNX, 44.1 kHz, 10 giọng nam/nữ, đọc tự nhiên câu trộn Anh–Việt).

## Kiến trúc xử lý request & log

```mermaid
flowchart LR
    Ext["Chrome Extension (background.js / Options / Popup)"] -->|"Bearer Token + CORS"| Auth["Handler._origin & _authorized"]
    Auth --> Trace["_extract_trace_headers (Job, Stage, Seg, Slot)"]
    Trace -->|"/v1/chat/completions"| Pool["_ConnectionPool (Keep-Alive HTTPS)"]
    Trace -->|"/v1/audio/speech"| Lock["tts_lock -> KorvaTTS ONNX (steps=12, threads=6)"]
    Trace -->|"/logs/events"| Sanitize["record_client_events (strip secrets)"]
    Lock --> Post["postprocess_tts_waveform (30ms trim, 5ms fade, 0.98 peak)"]
    Post --> Wav["44.1 kHz mono PCM16 WAV"]
    Pool --> LL["llm.log"]
    Post --> LT["tts.log (+ overflow warning)"]
    Sanitize --> LC["client.log"]
    Auth --> LH["http.log (quiet health/events)"]
    LL & LT & LC & LH --> LM["runtime.log + stderr"]
```

## 1. Chạy bằng Docker Compose (khuyến nghị)

```bash
./scripts/start-compose.sh
# hoặc: make up
```

Kiểm tra trạng thái và log:

```bash
docker compose ps
docker compose logs -f --tail=100 server
docker compose exec server tail -F /logs/runtime.log
```

Các lệnh quản lý vòng đời:

```bash
docker compose stop
docker compose up -d
docker compose down      # giữ nguyên token, config, model cache và logs
```

> **Lưu ý:** Không chạy `docker compose down -v` nếu bạn muốn giữ pairing token, cấu hình `endpoints.json`, cache model Hugging Face và logs.

Lần chạy đầu, script tạo file root `.env` (mode `0600`) chứa `SYNTHDUB_LOCAL_TOKEN`. Dán token này vào **Options → 01 · Kết nối → Pairing token** trong extension.

## 2. Chạy native không dùng Docker

Yêu cầu Python 3.11+ và `uv`:

```bash
./local-runtime/run.sh
```

Script tự cài dependency tối giản (`korvatts` + `onnxruntime`), nạp/tạo `SYNTHDUB_LOCAL_TOKEN` trong `.env` và khởi động tại `http://127.0.0.1:18765/v1`.

## 3. Danh sách 10 giọng đọc KorvaTTS có sẵn

Đo thực tế trên CPU tại `speed=1.05`, `steps=12` (RAM container ~`617 MiB / 4 GiB`):

| Giới tính | Voice ID (Tốc độ đọc tự nhiên) |
| :--- | :--- |
| Nữ (5) | `khanh_vy` *(mặc định, 3.16 syl/s)*, `bao_kim` *(3.30 syl/s)*, `ngoc_huyen` *(3.32 syl/s)*, `phuong_linh` *(3.19 syl/s)*, `quynh_nhu` *(3.22 syl/s)* |
| Nam (5) | `gia_bao` *(3.50 syl/s)*, `hoang_nam` *(3.23 syl/s)*, `huu_dat` *(3.10 syl/s)*, `quang_huy` *(3.17 syl/s)*, `thanh_phong` *(3.49 syl/s)* |

Có thể truyền tham số `speed` trong khoảng `0.5–2.0` (mặc định tự nhiên `1.05`; extension tự điều chỉnh lên tới `1.32` cho câu dài). Hàm `postprocess_tts_waveform()` tự động cắt khoảng lặng thừa đầu câu giữ lại **`30 ms`** (+ fade-in `5 ms`) và soft peak-limit về **`0.98`** để tránh clip ở các giọng biên độ cao (`gia_bao`, `quang_huy`, `ngoc_huyen`, `huu_dat`, `khanh_vy`, `thanh_phong`).

## 4. Biến môi trường & tinh chỉnh hiệu năng

| Biến | Mặc định | Ý nghĩa |
| :--- | :--- | :--- |
| `SYNTHDUB_LOCAL_TOKEN` | Tự sinh (`0600`) | Pairing token Bearer (≥ 32 ký tự, không khoảng trắng). |
| `SYNTHDUB_KORVA_STEPS` | `12` | Số bước flow-matching (`4–32`). Giảm (`8–10`) để nhanh hơn; tăng (`16–32`) nếu muốn mịn hơn. |
| `SYNTHDUB_TTS_THREADS` | Tự chọn theo core vật lý (tối đa `6`) | Số luồng ONNX CPU. Tránh đặt bằng số thread SMT (ví dụ 12) vì gây chậm do tranh chấp. |
| `SYNTHDUB_PORT` | `18765` | Cổng loopback khi chạy native (`run.sh`). Với Docker, sửa mapping trong `compose.yaml`. |
| `SYNTHDUB_LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`. `GET /health 200` và `POST /logs/events 202` chỉ ghi ở mức `DEBUG`. |
| `SYNTHDUB_EXTENSION_ID` | *(trống)* | Tùy chọn ghim chính xác Chrome Extension ID (32 ký tự `a–p`). |

### Số liệu benchmark thực tế (CPU AMD Ryzen 5 5600H — 6 core / 12 thread)

| Cấu hình | Thời gian thực / Audio | RTF (↓ tốt hơn) | Tốc độ | Leading Silence / Peak |
| :--- | :---: | :---: | :---: | :---: |
| `steps=12`, `threads=12` (mặc định ORT cũ) | `10.31s / 16.24s` | `0.635` | `1.58×` realtime | ~`0.16–0.20s` / `>1.0` |
| `steps=12`, `threads=6` (trước hậu xử lý) | `3.96s / 16.22s` | `0.244` | `4.10×` realtime | ~`0.16–0.20s` / `>1.0` |
| **`steps=12`, `threads=6` (live Docker mới nhất, `phuong_linh`)** | **`1.56s / 8.03s`** | **`0.19`** | **`5.15×` realtime** | **`0.04s` / `0.818`** |
| **`steps=12`, `threads=6` (live Docker mới nhất, `gia_bao`)** | **`1.46s / 7.41s`** | **`0.20`** | **`5.08×` realtime** | **`0.04s` / `0.980`** |

## 5. Docker volumes & logging

Ba named volumes được giữ lại khi recreate/restart:
- `endpoint-data` (`/data`): lưu `pairing-token` và `endpoints.json` (mode `0600`).
- `model-cache` (`/cache`): lưu model KorvaTTS tải từ Hugging Face (chỉ tải 1 lần đầu).
- `server-logs` (`/logs`): lưu log **tách riêng từng thành phần** (rotate `5 MB`, Docker json-file rotate `5 × 10 MB`):

| File log | Nội dung |
| :--- | :--- |
| `/logs/runtime.log` | Log tổng hợp tất cả thành phần (giống `docker compose logs`) + khởi động/tắt/profile. |
| `/logs/llm.log` | Mọi request gọi LLM (`job`, `stage`, `model`, `max_tokens`, `status`, `seconds`, `bytes`). |
| `/logs/tts.log` | Mọi request KorvaTTS (`job`, `seg`, `voice`, `speed`, `chars`, `slot`, `audio`, `ratio`, `overflow`, `synth`, `rtf`, `bytes`) + cảnh báo `TTS overflow` khi `ratio > 1.35`. |
| `/logs/client.log` | Sự kiện từ extension (`[plan]`, `[batch]`, `[job]`, `[playback]`, `[sync]`: cắt đuôi câu, tràn sang câu sau, hold, lỗi `play()`). |
| `/logs/http.log` | Access log HTTP (`client`, `method`, `route`, `status`). `/health 200` và `/logs/events 202` chỉ ghi ở mức `DEBUG`. |

Xem nhanh từng phần khi debug:

```bash
docker compose exec server ls -lh /logs
docker compose exec server tail -F /logs/tts.log
docker compose exec server tail -F /logs/client.log
docker compose exec server tail -F /logs/llm.log
```

Tự động migrate: nếu `/data/endpoints.json` còn profile local cũ (`local://zerotts`, `local://vieneu-v3-turbo`, `local://vieneu-v3-nano`), server tự gộp và chuyển về một profile `local://korvatts` duy nhất khi khởi động.

## 6. API, Trace Headers & Swagger

- Swagger UI: `http://127.0.0.1:18765/docs`
- OpenAPI JSON: `http://127.0.0.1:18765/openapi.json`

Tất cả endpoint nghiệp vụ đều yêu cầu header `Authorization: Bearer <SYNTHDUB_LOCAL_TOKEN>`:

- `GET /health` — trạng thái server (`ok`, `services`).
- `GET /v1/models` — danh sách model server đang phục vụ (mặc định `["korvatts"]`).
- `POST /v1/chat/completions` — proxy OpenAI-compatible (HTTP keep-alive pool; nhận `X-SynthDub-LLM-Endpoint` và `X-SynthDub-LLM-Key` theo từng request, không lưu key).
- `POST /config/llm/models` — tải danh sách model từ provider LLM đang cấu hình.
- `POST /v1/audio/speech` — tổng hợp WAV `44.1 kHz` mono bằng `korvatts` (hoặc proxy tới profile TTS ngoài nếu cấu hình qua API).
- `POST /cancel` — hủy request inference đang chạy theo `X-SynthDub-Request-ID`.
- `POST /logs/events` — nhận batch sự kiện trace (≤ 50 mục / 64 KB) từ extension và ghi vào `/logs/client.log` (tự lọc bỏ các field chứa secret/token/key/auth/password).
- `GET/POST /config/endpoints`, `PUT/DELETE /config/endpoints/{id}`, `PUT /config/endpoints/order` — quản lý profile nâng cao (mode `0600`).

Các header correlation tùy chọn cho `/v1/chat/completions` và `/v1/audio/speech`:

| Header | Định dạng | Ý nghĩa |
| :--- | :--- | :--- |
| `X-SynthDub-Job-ID` | `[A-Za-z0-9._-]{1,64}` | Gắn mọi log LLM/TTS/Client vào cùng một job. |
| `X-SynthDub-Stage` | `[A-Za-z0-9._:/-]{1,64}` | Bước đang chạy (`terminology`, `translate_c1`, `review_c1`, `compact_p1`, `tts`…). |
| `X-SynthDub-Segment-ID` | `[0-9]{1,8}` | Số thứ tự câu đang tổng hợp. |
| `X-SynthDub-Slot-Sec` | Số thực `(0, 3600]` | Khe thời gian khả dụng để server tính `ratio` và `overflow`. |

## 7. Kiểm thử

```bash
python3 local-runtime/tests/test_server.py
make check
```

Toàn bộ unit test (23 Python test + 143 Node test) dùng mock và không gọi API trả phí.
