# Flutter & Dart Studio for Orca

Plugin Flutter & Dart hợp nhất cho Orca, kết hợp quy trình chạy dự án/test/build/package không spam tab của `flutter-dart-orca-plugin` với trải nghiệm VS Code Dart-Code (DevTools mở ngay trong Orca + tái sử dụng 1 tab, tab **Problems** click nhảy đúng dòng & cột lỗi, Hot Reload / Format / Auto-Analyze on Save).

## Tính năng chính

| Khu vực | Chi tiết |
| --- | --- |
| **Run & Split-Down Output** | Chạy `flutter run --machine`, **tự động mở tab App Output Debug Console (`--split down`, tái sử dụng 1 tab)** với live streaming, tìm kiếm/lọc lỗi, nút Hot Reload/Restart/Stop/Clear và click stack trace nhảy đúng dòng code. Hỗ trợ Attach, Rerun, Flavor, Entrypoint, `--dart-define`, `--dart-define-from-file`, lưu nhiều Run Configurations. |
| **Problems (như VS Code)** | Chạy `dart analyze --format=machine`, lọc theo mức độ (`Errors` / `Warnings` / `Info`), tìm kiếm theo tên file / mã lint / nội dung, xem dạng danh sách hoặc gom theo file. **Click vào lỗi → mở ngay file tại đúng dòng & cột (`--line --column`) trong Orca Editor.** Tự động phân tích lại khi lưu file `.dart`. |
| **DevTools (mở trong Orca, tái sử dụng 1 tab)** | Chạy local DTD + DevTools Server (`--allow-embedding`), mở Inspector, Performance, CPU Profiler, Memory, Network, Logging, Debugger, App Size, Deep Links, DTD Tools và **DevTools Extensions** của package ngay trong Orca. Khi đổi trang DevTools, plugin **tái sử dụng chính tab DevTools đang mở** thay vì mở hàng loạt tab mới. |
| **Inspector & Debug View** | Live Widget Tree (click/Enter nhảy tới đúng dòng code), Screenshot, Platform & Brightness Override, Select Widget, Debug Paint, Repaint Rainbow, Performance Overlay, Paint Baselines, Slow Animations, Debug Banner, Text Dumps. |
| **Save Hooks** | `Hot reload on save` (bật mặc định), `Refresh Problems on save` (bật mặc định), `Format Dart on save` (tùy chọn). |
| **Tests** | Test Tree (file → group → test), Run All / Run Failed / Run Single / Coverage %, click mở file đúng dòng test. |
| **Packages** | `pub outdated --json`, bảng version, Upgrade compatible / major, Add (direct & dev), Remove, Edit `pubspec.yaml`. |
| **Build** | Build `apk / appbundle / ipa / ios / web / linux / macos / windows` kèm kiểm tra Android/iOS signing trước khi build release. |
| **Devices & Orca Emulator** | Attach trực tiếp iOS Simulator, Android AVD hoặc thiết bị Android vào **Orca Emulator** (`orca emulator attach / kill / shutdown`) chỉ bằng 1 click từ tab Devices, tab Run hoặc Command Palette. Chọn device, đổi device nhanh trên Status Bar, bật nền tảng còn thiếu (`Enable <platform>`), Create Android AVD, giả lập GPS Location. |

## Cài đặt vào Orca

Cài trực tiếp từ GitHub:

```sh
orca plugin install tunghoangdev/orca-flutter
```

Hoặc nạp bản local từ thư mục plugin này:

```sh
orca plugin dev load .
```

Lần đầu Orca sẽ in ra fingerprint để xác nhận quyền cho trusted-worker, sau đó chạy:

```sh
orca plugin dev load . --approve <fingerprint>
```

Hoặc để tự động reload khi chỉnh sửa:

```sh
orca plugin dev watch .
```

## Kiểm thử

```sh
npm run typecheck
npm run validate
npm test
npm run check
```
