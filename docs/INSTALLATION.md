# INSTALLATION.md — FrameGeist 构建环境基线

> 对应 PRD 实施顺序第 1 步。本文件记录 2026-09-09 在基准机（Lenovo 21J8）上实测完成的安装与验证。

## 已完成的安装

| 工具 | 版本 | 来源 | 状态 |
|---|---|---|---|
| Rust (rustup) | rustc 1.98.1 stable-msvc | https://win.rustup.rs/x86_64 直接安装（winget 的 Rustlang.Rustup 包会崩溃，退出码 3221225477，勿用） | ✅ |
| MSVC 工具链 | Visual Studio 18 BuildTools（含 VC.Tools.x86.x64） | 机器预装于 `C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools` | ✅ |
| JDK | Temurin 17.0.20.1 | `winget install EclipseAdoptium.Temurin.17.JDK` | ✅ |
| rustup targets | wasm32-unknown-unknown / aarch64-linux-android / aarch64-unknown-linux-ohos | `rustup target add` | ✅ |

## 环境变量注意

JDK 未写入 PATH。后续 Android/鸿蒙构建需显式设置：

```powershell
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-17.0.20.101-hotspot"
```

cargo 首次使用需把 `%USERPROFILE%\.cargo\bin` 加入 PATH（当前会话未自动刷新）：

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
```

## wasm32 构建的特殊配置

getrandom 0.3 在 wasm32-unknown-unknown 上要求显式后端，仓库根的 `.cargo/config.toml` 已配置：

```toml
[target.wasm32-unknown-unknown]
rustflags = ["--cfg", "getrandom_backend=\"wasm_js\""]
```

同时 `framegeist-core` 在 wasm32 目标下引入 `getrandom`（`wasm_js` feature）以完成 feature 统一。

## 验证命令（本 PRD 的 A1/N5 门禁）

```powershell
cargo test --workspace          # 单元测试 + 黄金图回归（基线见 crates/framegeist-cli/tests/golden/baselines.json）
cargo clippy --workspace --all-targets -- -D warnings
cargo build -p framegeist-core --release --target x86_64-pc-windows-msvc
cargo build -p framegeist-core --release --target wasm32-unknown-unknown
cargo build -p framegeist-core --release --target aarch64-linux-android
cargo build -p framegeist-core --release --target aarch64-unknown-linux-ohos
```

## 黄金图基线再生成（仅当渲染语义合法变更时）

```powershell
$env:FRAMEGEIST_UPDATE_BASELINES = "1"
cargo test -p framegeist-cli --test golden
Remove-Item Env:\FRAMEGEIST_UPDATE_BASELINES
```

## 尚未安装（后续步骤的前置）

- Android SDK / NDK / cargo-ndk（实施顺序第 8 步前）
- DevEco Studio 3.1.0.501 已装（winget `Huawei.DevEco`）；**HarmonyOS NEXT 需 DevEco 5.x，须从华为开发者站下载（Q7 剩余阻塞）**；OpenHarmony SDK/Native sysroot 需在 DevEco 内首次下载

## Windows 桌面（实施顺序第 7 步，已就绪）

```powershell
cargo build -p framegeist-desktop --release
target\release\framegeist-desktop.exe   # 内嵌 web/ 前端的 Tauri 2 外壳
```

- 前端资产在编译期嵌入（tauri.conf.json `frontendDist: ../../web`），页面内全部用相对路径
- 图标：`crates/framegeist-desktop/icons/icon.ico`
- NSIS 安装包：`cargo tauri build --bundles nsis`（tauri-cli 2.11.4）。v1.5.0 已实战发布（2026-10-10），2026-11-21 夜班9 在工作区重建并核验通过；产物 `target/release/bundle/nsis/FrameGeist_1.5.0_x64-setup.exe`，渲染后的安装脚本在 `target/release/nsis/x64/installer.nsi`（currentUser 模式，默认路径 `%LOCALAPPDATA%\FrameGeist`，注册表仅 HKCU，卸载器含可选的「删除应用数据」）
- **沙箱会话构建坑（2026-11-21）**：tauri-cli 构建期会 `Command::new("rustc")` 跑 `-vV` 并对输出找 `host:` 行后 `.unwrap()`（tauri-cli 2.11.4 `src/interface/rust.rs:1166`）。本机 `~/.cargo/bin/rustc.exe` 是 rustup 代理，在沙箱会话里被进程 spawn 且新建管道时 stdout 为空 → `unwrap` panic。前置 PATH 无效（CreateProcess 先搜进程自身目录 `~/.cargo/bin`），规避法：把 `cargo-tauri.exe` 复制到无 rustc 的干净目录后直跑，例如 `D:\Zcode\p1fg-tmp\bin\cargo-tauri.exe tauri build --bundles nsis`，并把 `~/.rustup/toolchains/stable-x86_64-pc-windows-msvc/bin` 前置 PATH。普通终端（非沙箱）不受影响

## v0.3.0 资产与门禁工具

```powershell
node tools/fetch-demo-photos.mjs     # 6 张演示照片（Cleveland CC0 + Picsum）
node tools/fetch-fonts.mjs           # 11 款 OFL 引擎字体
python tools/subset-cjk.py           # 中文字体 GB2312 一级子集
node tools/gen-brand-assets.mjs      # 品牌图标 + 系列徽章 + 游戏字标（resvg）
node tools/gen-frame-assets.mjs      # 原创相框线稿（机身份轮廓/手机/胶片条/票卡/印章）
node tools/gen-templates.mjs         # 重建 web/templates.json 清单 + web/templates/ 镜像
node tools/gen-samples.mjs          # samples(900)/previews(640)/thumbs(240)
node tools/e2e-audit.mjs             # E2E 真机门禁（需桌面版带 CDP 运行）
```

## Web 客户端（实施顺序第 6 步，已就绪）

```powershell
# 一次性：wasm-bindgen-cli 版本必须与 wasm-bindgen crate 一致
cargo install wasm-bindgen-cli --version 0.2.128

# v0.6.0 起建议用固化管线（cargo +simd128 → wasm-bindgen → wasm-opt -O2 → smoke；
# wasm-opt 通过 npx 按需获取 binaryen，无需 npm 依赖入仓）
node tools/wasm-build.mjs

# 或手动分步
cargo build -p framegeist-wasm --target wasm32-unknown-unknown --release
wasm-bindgen --out-dir web\pkg --target web target\wasm32-unknown-unknown\release\framegeist_wasm.wasm

# 本地服务（零依赖）+ 冒烟验证
node tools/serve.mjs 8000        # http://localhost:8000/web/
node tools/wasm-smoke.mjs        # 验证 WASM 与 CLI 渲染字节级一致
node tools/visual-regression.mjs # dHash+均色样片回归（基线 tools/visual-baselines.json）
```

## 已知坑（2026-09-09 实测）

1. **winget 装 rustup 崩溃**（退出码 3221225477）：用官方 rustup-init.exe。
2. **crates.io 的 `exif` 是占位 crate**（0.0.1，libexif 包装）：真身是 `kamadak-exif`，lib 名为 `exif`，用 `exif = { package = "kamadak-exif", version = "0.6.1" }` 重命名引用。
3. **jsonschema 0.17 无法编译到 wasm32**（reqwest blocking + url 依赖）：引擎改用内置校验器（serde `deny_unknown_fields` + 语义校验），schema 文件保留为规格文档 `docs/schema/template.schema.json`。
4. **kamadak-exif 的 `Writer`** 在 `exif::experimental` 模块下，且要求 IFD 连续非空——引擎把清理后的字段统一归入 PRIMARY IFD，由 Writer 自动合成 ExifIFDPointer。
5. **`In::EXIF`/`In::Exif` 不存在**：Exif 子 IFD 用 `exif::In(2)`；ISO 字段名为 `Tag::PhotographicSensitivity`（0x8827）。
