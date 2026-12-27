# SynthDub Server (Gateway + KorvaTTS)

Server cục bộ gọn nhẹ, bắt buộc chạy cùng extension SynthDub. Server chỉ lắng nghe trên loopback (`127.0.0.1:18765`), đóng vai trò proxy cho LLM OpenAI-compatible và tích hợp sẵn **một engine TTS duy nhất**: **KorvaTTS** (Supertonic 3 ONNX, 44.1 kHz, 10 giọng nam/nữ, đọc tự nhiên câu trộn Anh–Việt).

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

| Giới tính | Voice ID |
| :--- | :--- |
| Nữ | `khanh_vy` *(mặc định)*, `bao_kim`, `ngoc_huyen`, `phuong_linh`, `quynh_nhu` |
| Nam | `gia_bao`, `hoang_nam`, `huu_dat`, `quang_huy`, `thanh_phong` |

Có thể truyền tham số `speed` trong khoảng `0.5–2.0` (mặc định tự nhiên `1.05`).

## 4. Biến môi trường & tinh chỉnh hiệu năng

| Biến | Mặc định | Ý nghĩa |
| :--- | :--- | :--- |
| `SYNTHDUB_LOCAL_TOKEN` | Tự sinh (`0600`) | Pairing token Bearer (≥ 32 ký tự, không khoảng trắng). |
| `SYNTHDUB_KORVA_STEPS` | `12` | Số bước flow-matching (`4–32`). Giảm (`8–10`) để nhanh hơn; tăng (`16–32`) nếu muốn mịn hơn. |
| `SYNTHDUB_TTS_THREADS` | Tự chọn theo core vật lý (tối đa `6`) | Số luồng ONNX CPU. Tránh đặt bằng số thread SMT (ví dụ 12) vì gây chậm do tranh chấp. |
| `SYNTHDUB_PORT` | `18765` | Cổng loopback khi chạy native (`run.sh`). Với Docker, sửa mapping trong `compose.yaml`. |
| `SYNTHDUB_LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`. Request `GET /health` thành công được ghi ở mức `DEBUG`. |
| `SYNTHDUB_EXTENSION_ID` | *(trống)* | Tùy chọn ghim chính xác Chrome Extension ID (32 ký tự `a–p`). |

### Số liệu benchmark thực tế (CPU AMD Ryzen 5 5600H — 6 core / 12 thread)

| Cấu hình | Thời gian thực / Audio | RTF (↓ tốt hơn) | Tốc độ |
| :--- | :---: | :---: | :---: |
| `steps=12`, `threads=12` (mặc định ORT cũ) | `10.31s / 16.24s` | `0.635` | `1.58×` realtime |
| **`steps=12`, `threads=6`** *(mặc định hiện tại)* | **`3.96s / 16.22s`** | **`0.244`** | **`4.10×` realtime** |
| `steps=12`, `threads=4` | `3.95s / 16.36s` | `0.242` | `4.14×` realtime |

Đo live end-to-end qua HTTP trên Docker container (`44.1 kHz` mono WAV, câu trộn Anh–Việt `5.0s`): **`1.21s` (`RTF 0.243`)**.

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

## 6. API & Swagger

- Swagger UI: `http://127.0.0.1:18765/docs`
- OpenAPI JSON: `http://127.0.0.1:18765/openapi.json`

Tất cả endpoint nghiệp vụ đều yêu cầu header `Authorization: Bearer <SYNTHDUB_LOCAL_TOKEN>`:

- `GET /health` — trạng thái server (`ok`, `services`).
- `GET /v1/models` — danh sách model server đang phục vụ (mặc định `["korvatts"]`).
- `POST /v1/chat/completions` — proxy OpenAI-compatible (dùng HTTP keep-alive pool; nhận `X-SynthDub-LLM-Endpoint` và `X-SynthDub-LLM-Key` theo từng request, không lưu key).
- `POST /config/llm/models` — tải danh sách model từ provider LLM đang cấu hình.
- `POST /v1/audio/speech` — tổng hợp WAV `44.1 kHz` mono bằng `korvatts` (hoặc proxy tới profile TTS ngoài nếu cấu hình qua API).
- `POST /cancel` — hủy request inference đang chạy theo `X-SynthDub-Request-ID`.
- `POST /logs/events` — nhận batch sự kiện trace (≤ 50 mục / 64 KB) từ extension và ghi vào `/logs/client.log` (tự lọc bỏ các field chứa secret/token/key).
- `GET/POST /config/endpoints`, `PUT/DELETE /config/endpoints/{id}`, `PUT /config/endpoints/order` — quản lý profile nâng cao (mode `0600`).

## 7. Kiểm thử

```bash
python3 local-runtime/tests/test_server.py
make check
```

Toàn bộ unit test dùng mock và không gọi API trả phí.
