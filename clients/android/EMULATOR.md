# Android 模拟器更新与预览指南

适用于本机（Apple Silicon macOS）已配置好的 `pixel_api35`（Android 15 / API 35 `arm64-v8a`）虚拟设备。

> 若本机同时通过 USB 连接真机（如小米 13），下列命令均已显式指定 `-s emulator-5554` / `-d emulator-5554`，避免误操作真机。

## 1. 启动模拟器（若尚未运行）

Apple Silicon 上需启用宿主机 GPU 并关闭 Guest Vulkan，以规避 Emulator 37.x KosmicKrisp 与 Flutter Impeller 的渲染阻塞：

```sh
/opt/homebrew/share/android-commandlinetools/emulator/emulator \
  -avd pixel_api35 -gpu host -feature -Vulkan -netdelay none -netspeed full &
```

等待进入桌面后，可用 `adb devices` 确认出现 `emulator-5554 device`。

## 2. 覆盖安装最新 Release APK 并启动

Release 签名密钥固定（`~/.pi/assistant-android-keystore.jks`），使用 `adb install -r` 覆盖安装会保留当前登录状态与本地缓存：

```sh
ADB=/opt/homebrew/share/android-commandlinetools/platform-tools/adb
"$ADB" -s emulator-5554 install -r \
  /Users/liusolo/Documents/项目/personal-assistant/clients/android/build/app/outputs/flutter-apk/app-release.apk
"$ADB" -s emulator-5554 shell am start -n top.liusolo.assistant/.MainActivity
```

## 3. 修改源码后直接热重载预览（可选）

无需先打 Release 包时，直接以 Debug 模式运行到模拟器：

```sh
cd /Users/liusolo/Documents/项目/personal-assistant/clients/android
/opt/homebrew/bin/flutter run -d emulator-5554
```

- 终端按键：`r` 热重载、`R` 热重启、`q` 退出。
- 若之前安装过 Release 包导致签名冲突，先卸载一次即可：
  ```sh
  /opt/homebrew/share/android-commandlinetools/platform-tools/adb -s emulator-5554 uninstall top.liusolo.assistant
  ```

## 可选：配置 Shell 快捷别名

将以下配置写入 `~/.zshrc` 后执行 `source ~/.zshrc`：

```sh
export ANDROID_SDK_ROOT=/opt/homebrew/share/android-commandlinetools
export PATH="$ANDROID_SDK_ROOT/platform-tools:$ANDROID_SDK_ROOT/emulator:$PATH"

alias emu-start='emulator -avd pixel_api35 -gpu host -feature -Vulkan -netdelay none -netspeed full &'
alias emu-install='adb -s emulator-5554 install -r /Users/liusolo/Documents/项目/personal-assistant/clients/android/build/app/outputs/flutter-apk/app-release.apk && adb -s emulator-5554 shell am start -n top.liusolo.assistant/.MainActivity'
```

之后直接运行 `emu-start` 启动模拟器，`emu-install` 覆盖安装并打开应用。
