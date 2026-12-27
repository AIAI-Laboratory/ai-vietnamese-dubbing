<p align="center"><img src="extension/icons/synthdub-logo.svg" width="72" alt="Logo SynthDub"></p>
<h1 align="center">SynthDub — AI Vietnamese Dubbing</h1>
<p align="center">Extension Chrome lồng tiếng Việt và phụ đề song ngữ đồng bộ cho Coursera và YouTube.</p>
<p align="center"><a href="README.md">English</a> · Tiếng Việt</p>

SynthDub chạy cùng **một server cục bộ duy nhất** gọn nhẹ đảm nhiệm hai vai trò:
1. **LLM proxy**: chuyển tiếp yêu cầu dịch tới API tương thích OpenAI do bạn cấu hình trong extension (API key nằm trong Chrome storage, server không bao giờ lưu hoặc ghi log).
2. **TTS cục bộ**: tổng hợp giọng đọc tiếng Việt 44.1 kHz (hỗ trợ tự nhiên câu trộn thuật ngữ Anh–Việt) bằng **KorvaTTS** (Supertonic 3 ONNX, tối ưu CPU, nhanh ~4× realtime).

Không còn nhiều model chồng chéo, không tự fallback ngầm, và content script trên trình duyệt không gọi trực tiếp API ngoài.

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
   - **04 · Tùy chọn**: bật **Chế độ dịch nhanh (Fast mode)** để bỏ lượt review LLM phụ (giảm ~40–50% độ trễ dịch), bật/tắt trang hỗ trợ, chỉnh tốc độ khởi tạo và giao diện.
5. **Mở video** trên Coursera hoặc YouTube và bấm nút **SynthDub** trên thanh điều khiển player.

## Tính năng nổi bật

- **Phát nhanh & prefetch song song**: batch đầu chỉ dài **30 giây** để có tiếng ngay; các batch 2 phút tiếp theo được **prefetch LLM ngầm** trong lúc batch hiện tại đang tổng hợp giọng đọc.
- **Đọc tự nhiên câu trộn Anh–Việt**: **KorvaTTS** (44.1 kHz, 10 giọng nam/nữ) chạy mượt trên CPU phổ thông, không cần GPU.
- **Đổi giọng trực tiếp trong video**: chọn bất kỳ giọng nào trong 10 giọng ngay trên bảng điều khiển của player, tự tổng hợp lại nhanh mà không cần dịch lại.
- **Tự đồng bộ lời thoại theo từng giọng**: đo trực tiếp thời lượng WAV theo từng batch và lưu tốc độ đọc riêng theo cặp `[server, model, giọng]` (EMA), tự căn tốc độ phát tự nhiên `0.90×–1.15×` (giữ nguyên cao độ) và chống lệch nhịp mỗi `80 ms`.
- **Ổn định với video dài**: cơ chế sliding-window chỉ giữ tối đa **4 thẻ `<audio>`** sống quanh vị trí đang phát (tránh giới hạn WebMediaPlayer của Chrome), kết hợp cache IndexedDB **128 MB**.
- **Chế độ dịch nhanh (Fast mode)**: bỏ lượt kiểm định LLM phụ khi dùng model mạnh để dịch nhanh hơn gần gấp đôi.
- **Swagger UI tích hợp**: xem và thử API tại `http://127.0.0.1:18765/docs` (schema tại `/openapi.json`).

## Danh sách 10 giọng đọc (`korvatts`)

| Giới tính | Voice ID |
| :--- | :--- |
| Nữ (5) | `khanh_vy` *(mặc định)*, `bao_kim`, `ngoc_huyen`, `phuong_linh`, `quynh_nhu` |
| Nam (5) | `gia_bao`, `hoang_nam`, `huu_dat`, `quang_huy`, `thanh_phong` |

## Hướng dẫn server & tinh chỉnh

Xem chi tiết tại [local-runtime/README.md](local-runtime/README.md) về cách chạy native bằng `uv`, biến môi trường (`SYNTHDUB_KORVA_STEPS`, `SYNTHDUB_TTS_THREADS`, `SYNTHDUB_PORT`, `SYNTHDUB_LOG_LEVEL`), số liệu benchmark CPU, Docker volumes, logs và danh sách API.

## Phát triển

```bash
npm ci --ignore-scripts
make check
```

`make check` kiểm tra cú pháp JS/shell/Python/manifest, TypeScript `checkJs`, test Node và test Python của server (toàn bộ dùng mock, không tốn phí API). `make start` chạy kiểm tra rồi mở profile Chrome riêng.

## Bảo mật & quyền riêng tư

- Server chỉ mở trên loopback (`127.0.0.1:18765`) và bắt buộc xác thực Bearer pairing token.
- File `.env` chỉ chứa pairing token (mode `0600`). API key LLM lưu trong Chrome storage (không mã hóa — hãy bảo vệ browser profile) và chỉ đi qua gateway khi có request, server không lưu hay ghi log key.
- Endpoint ngoài loopback bắt buộc dùng HTTPS. Video và âm thanh gốc không bao giờ được tải lên.

## Giấy phép

[Apache-2.0](LICENSE). API và model bên thứ ba có điều khoản riêng.
