# QA cô lập (debug)

Cài `cargo-tauri` v2 trước. Từ `desktop/src-tauri`, dùng thư mục mới dưới thư mục tạm cho cả dữ liệu và HOME:

```sh
qa_home=$(mktemp -d)
qa_data=$(mktemp -d)
mkdir -p "$qa_data/bin"
cp src/test_fixtures/fake_rclone.sh "$qa_data/bin/rclone"
cp src/test_fixtures/fake_ytdlp.sh "$qa_data/bin/yt-dlp"
chmod +x "$qa_data/bin/rclone" "$qa_data/bin/yt-dlp"
CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" \
HOME="$qa_home" YTCS_QA_ISOLATED=1 YTCS_DATA_DIR="$qa_data" cargo tauri dev --features mcp-bridge
```

Chỉ dùng bản debug. Chế độ QA chỉ nhận đúng nội dung fixture rclone và yt-dlp được sao chép ở trên; không dùng symlink, binary hệ thống hoặc binary thật. ffmpeg và whisper được coi là chưa cài. Tải và xuất SRT ghi vào `qa_data/downloads`; dịch lại tạo job lỗi sau khi chuẩn bị cache, không gọi mạng. Server HTTP bị tắt. Đây không phải sandbox OS: chỉ dùng thư mục mới, rỗng, không chứa symlink hoặc cấu hình thật. Xóa các thư mục tạm sau khi hoàn tất QA. Lệnh chưa được xác minh tại máy này vì chưa cài `cargo-tauri`.
