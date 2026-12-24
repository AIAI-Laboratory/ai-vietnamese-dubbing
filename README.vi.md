<p align="center"><img src="extension/icons/synthdub-logo.svg" width="72" alt="Logo SynthDub"></p>
<h1 align="center">SynthDub — AI Vietnamese Dubbing</h1>
<p align="center">Extension Chrome tạo giọng lồng tiếng Việt và phụ đề đồng bộ cho Coursera, YouTube.</p>
<p align="center"><a href="README.md">English</a> · Tiếng Việt</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/AIAI-Laboratory/ai-vietnamese-dubbing" alt="Giấy phép Apache-2.0"></a>
  <img src="https://img.shields.io/badge/extension-v0.5.0-1b4f9c" alt="Phiên bản extension 0.5.0">
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-1b4f9c?logo=googlechrome&logoColor=white" alt="Chrome Manifest V3">
  <a href="https://github.com/AIAI-Laboratory/ai-vietnamese-dubbing/stargazers"><img src="https://img.shields.io/github/stars/AIAI-Laboratory/ai-vietnamese-dubbing?style=flat" alt="Sao GitHub"></a>
  <a href="https://github.com/AIAI-Laboratory/ai-vietnamese-dubbing/forks"><img src="https://img.shields.io/github/forks/AIAI-Laboratory/ai-vietnamese-dubbing?style=flat" alt="Fork GitHub"></a>
  <a href="https://github.com/AIAI-Laboratory/ai-vietnamese-dubbing/issues"><img src="https://img.shields.io/github/issues/AIAI-Laboratory/ai-vietnamese-dubbing?style=flat" alt="Issue đang mở"></a>
  <a href="https://github.com/AIAI-Laboratory/ai-vietnamese-dubbing/pulls"><img src="https://img.shields.io/github/issues-pr/AIAI-Laboratory/ai-vietnamese-dubbing?style=flat" alt="Pull request đang mở"></a>
</p>

SynthDub chuyển phụ đề tiếng Anh thành lời đọc tiếng Việt. Dịch thuật và tổng hợp giọng nói dùng chung một HTTPS gateway tương thích OpenAI do người dùng cấu hình; không cần server hay model chạy local.

## Tính năng

- Dùng LLM để dịch và rà soát từng đoạn phụ đề.
- Tạo audio theo từng câu; cấu hình được model TTS, voice và tốc độ.
- Căn phụ đề và audio theo timeline video, tận dụng khoảng lặng khi có thể.
- Đo thời lượng audio thực tế, giới hạn tăng tốc căn chỉnh ở 15%, lưu đoạn hoàn tất trong IndexedDB.

## Cài đặt

1. Clone hoặc tải repository.
2. Mở `chrome://extensions` và bật **Developer mode**.
3. Chọn **Load unpacked**, trỏ tới thư mục `extension/`.
4. Mở **Options**, cấu hình gateway URL, API key, model, voice và tốc độ.

Mặc định: `https://api.xah.io/v1`, `deepseek-v4.1-flash`, `namth/grok-voice-latest`, `alloy`, `1.2×`. Model và voice còn tùy quyền của tài khoản gateway. Kiểm tra API gửi request thật và có thể tính phí. Xem [TTS_API_SETUP.md](TTS_API_SETUP.md) để biết thêm.

## Cách hoạt động

![Mô hình video qua năm bước tạo lồng tiếng, kèm tình huống dịch idiom, câu TTS quá dài và cache IndexedDB](docs/diagrams/dubbing-flow.svg)

## Sử dụng

Mở video Coursera hoặc YouTube có phụ đề tiếng Anh, bật website trong **Options → Trang hỗ trợ**, rồi bắt đầu lồng tiếng từ trình phát.

## Phát triển

```bash
npm ci --ignore-scripts
make check
```

`make check` chạy kiểm tra cú pháp, TypeScript `checkJs` và test Node; không gọi API trả phí. `make start` chạy kiểm tra rồi mở profile Chrome riêng. Từ Chrome 137, cần tự nạp extension bằng **Developer mode → Load unpacked**.

## Quyền riêng tư và giới hạn

- Phụ đề được gửi tới LLM gateway đã cấu hình; bản dịch được gửi tới endpoint TTS. Video và audio gốc không được tải lên.
- API key nằm trong `chrome.storage.local`, không phải kho bí mật phía server. Người có quyền truy cập Chrome profile có thể đọc key; nên dùng key riêng và tránh profile dùng chung.
- Mỗi câu thường cần một request TTS. Nhà cung cấp có thể tính phí và áp dụng chính sách lưu dữ liệu riêng.
- Gateway cần cho phép request từ extension (CORS và host permissions). Đóng tab video sẽ hủy các request đang chạy.

## Đóng góp

Hoan nghênh đóng góp. Hãy chạy `make check` trước khi gửi pull request.

## Giấy phép

[Apache-2.0](LICENSE). API và model bên thứ ba có điều khoản riêng.
