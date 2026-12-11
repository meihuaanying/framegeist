# AGENTS.md — FrameGeist 执行契约（每次会话开始必读）

> 📂 **仓库位置：`D:\FrameGeist`**（2026-09-16 从 `D:\DSH` 迁入；历史遗留文件已隔离到 `D:\DSH-legacy`，与本项目无关）。所有命令默认在此目录执行。

> 优先级：**PRD 红线 > 本文件 > 保守默认**。遇未预见决策自主推进并记入 PRD Discoveries，不打断用户。

> ✅ **v0.6.1 已发布（2026-09-16）**：v0.6.0 因 `web/app.js` 编码损坏（PowerShell ANSI 往返，桌面端/网页端卡「引擎加载中」）已由 v0.6.1 修复；v0.6.0 Release 已标注「请勿使用」。报告：`docs/reports/v0.6.0/README.md`、进度 `PROGRESS.md`（含事故复盘）。
>
> ⚠️ **铁律**：禁止用 PowerShell `Set-Content/Out-File/Get-Content|Set-Content` 改写含非 ASCII 的仓库文件（会用 ANSI 编码破坏 UTF-8 并吞引号）；统一用 Edit 工具或 Node 脚本。**发布前必须跑 `node tools/check-utf8.mjs`**。

> 🚦 **发布前必跑门禁清单（v1.5.0 起）**：`.github/workflows/ci.yml` 只跑 Rust 门禁（发布 token 无 workflow scope，改 workflow 推上去会 404），因此下列门禁靠约定执行——已固化成一条命令：
>
> ```bash
> node tools/check-all-gates.mjs               # 全部无需浏览器的门禁
> node tools/check-all-gates.mjs --with-browser # 另加 E2E + perf（需 CDP）
> node tools/check-all-gates.mjs --only utf8,i18n,visual-regression   # 只跑其中几项
> ```
>
> | 门禁 | 命令 | 期望 | 是否进 CI |
> | --- | --- | --- | --- |
> | UTF-8 编码 | `node tools/check-utf8.mjs` | `0 broken` | ❌ 未进 |
> | i18n 对齐 | `node tools/check-i18n.mjs` | `621/621`，`0 failure`，zh/en 同步 | ❌ 未进 |
> | 模板校验 | `node tools/validate-templates.mjs --all` | `204 ok, 0 failed` | ❌ 未进 |
> | 品牌色契约 | `node tools/check-brand-colors.mjs` | `373/373` | ❌ 未进 |
> | 字形覆盖 | `node tools/check-glyph-coverage.mjs` | `0 missing` | ❌ 未进 |
> | UI 对比度 | `node tools/check-ui-contrast.mjs` | `all pass` | ❌ 未进 |
> | 照片唯一性 | `node tools/check-photo-uniqueness.mjs` | `all pass` | ❌ 未进 |
> | 格式 | `cargo fmt --all --check` | 无输出 | ✅ 已进 |
> | Clippy | `cargo clippy --workspace --all-targets -- -D warnings` | clean | ✅ 已进 |
> | 单元/集成测试 | `cargo test --release --workspace` | 全 ok | ✅ 已进 |
> | 视觉基线 | `node tools/visual-regression.mjs` | `408/408`，**禁止 `--update`** | ❌ 未进 |
> | E2E | `FG_CDP_PORT=9241 node tools/e2e-audit.mjs target/e2e-shots` | `331/331` | ❌ 未进 |
> | perf | `FG_CDP_PORT=9241 node tools/perf-audit.mjs` | `4/4` | ❌ 未进 |
>
> ⚠️ 两个纪律：① **视觉基线禁止 `--update`**——改基线必须是一次显式、被记录的动作；② 改 Rust 源码后跑任何 JS 门禁前，先 `cargo build --release --workspace`（`validate-templates.mjs` 是 shell out 调 `target/release/framegeist.exe`，只编 core 会拿到旧二进制）。
>
> ✅ **v0.7.0 已发布（2026-09-18）**：品牌徽标系统 v2（官方/原创可切换 + 42 品牌/12 系列 + 可见性规则）+ 排版现代化（11 组 OFL 新字体 + 静态多字重 + DESIGN-LANGUAGE v2 + 192 套分类化重排）+ UI/墙/灯箱现代化；E2E 218/218；wasm 5,058,173 B。Release（六资产）与 Pages 已验证。详见 `docs/reports/v0.7.0/PROGRESS.md`。
>
> ⚠️ **仓库状态提醒**：v0.7.0 发布时本机 `github.com` 直连被阻断，远端 `main` 由 **Git Data API** 快进到 `23eded7`；本地 `main` 为 `9408fa4`（树相同，仅 `.github/workflows/release.yml` 的 notes-file 改动未上远端）。**下次推送前先同步远端提交**（网络恢复后 `git fetch origin && git reset --hard origin/main` 或 rebase）。
>
> ✅ **v0.8.0 已发布（2026-09-20）**：UI 全量中文化（zh/en 380 键对齐 + E2E 可见文本零英文残留）+ 徽标库（四组 85 项、96px 缩略图、图层级替换、EXIF 自动识别恢复、收藏/最近、墙入口与卡片标记）+ 默认尺寸提升（引擎徽标下限 5%/默认 4.5%/最大宽 38%；模板 Data/Label ×1.2、Support ×1.1）+ content-visibility 性能与首启骨架。门禁：cargo test/clippy/fmt、四 target、wasm 5,058,426 B、E2E **235/235**、性能 4/4、视觉基线 384 项有意重生成、192/192 校验、对比图 25 分类。详见 `docs/reports/v0.8.0/PROGRESS.md`。
>
> ⚠️ **仓库状态提醒**：v0.8.0 与 v0.7.0 相同，本机 `github.com` 直连被阻断，远端 `main` 由 **Git Data API** 推送（v0.8.0 发布时 base = 远端 `ac24ffa` → 远端 `main` `4357e00`；本地 `f6731d6` 与远端树一致，仅 `.github/workflows/release.yml` 的 notes-file 改动未上远端，发布说明由 `gh release edit` 注入）；**禁止修改 `.github/workflows/*`**（token 缺 `workflow` scope，ref 更新会 404）。
>
> ✅ **v0.9.0 已发布（2026-09-22）**：彩色品牌徽标（Simple Icons 官方 hex 阈值规则：15 彩色 / 4 单色，`tint:"color"` 可强制，对比 <3:1 自动回退黑白 + 描边/底板）+ 徽标尺寸再提升（引擎默认 6.5% / 下限 6% / 最大宽 44%；192 套模板徽标层 ×1.3，1 套守卫例外）+ 侧边栏五 Tab（模板/照片/元素/画布/导出）与紧凑导出条（48px，零遮挡）+ 画布直操（点选穿透/Shift 多选/拖移/四角缩放/文本形状旋转/Delete/浮动工具条，手柄 ≥24px）+ 徽标库并入「添加元素」（分组过滤/组内搜索/收藏最近/EXIF 恢复/图层级单独覆盖）。门禁：cargo test/clippy/fmt、四 target、wasm 5,059,244 B（帧字节一致）、E2E **271/271**、性能 4/4（24MP 171/914ms，60MP 295/2256ms）、视觉基线 384 项有意重生成、对比图 25 分类、i18n 485/485、品牌色 128/128、字形 355 对、192/192 校验。详见 `docs/reports/v0.9.0/PROGRESS.md`。
>
> 🩹 **v0.9.1 已发布（2026-09-22）**：修复 v0.9.0 侧栏「元素/画布/导出」三个 Tab 空白（`index.html` 两个 `<section>` 漏闭合导致面板嵌套 + insert/layers/props 三张卡误放画布面板）；按用户要求移除模板墙顶部品牌展示条（`#wallBrandStrip`；灯箱品牌条保留）；E2E 新增「每个 Tab 的面板真实可见」断言防回归，ungroup 用例改为稳定 id 选层。引擎/模板/资产零改动，wasm 与视觉基线不变。发布：本地 `92c1ac5` → 远端 `main` `70f3b38`（Git Data API），annotated tag `v0.9.1` → `1200705f`，CI/Pages/Release 全绿。详见 `docs/reports/v0.9.1/PROGRESS.md`。
>
> 🩹 **v0.9.2 已发布（2026-09-22）**：修复编辑器模板预览未居中/被裁（`.canvas-wrap` 的 grid 居中与 `fitStage()` 平移叠加）；Canon 徽标按官方红 `#C8102E` 着色（`originalColorOverride`；原创字标，非官方矢量）；`gen-brand-assets.mjs` 支持 `--only`；`check-brand-colors` 131/131；E2E **273/273**；样片重渲 + 视觉基线有意重生成（Canon 黑→红）。发布：本地 `72b046b` → 远端 `main` `41cd6bd`（Git Data API），annotated tag `v0.9.2` → `319cb7e2`，CI/Pages/Release 全绿。详见 `docs/reports/v0.9.2/PROGRESS.md`。
>
> 🩹 **v0.9.3 已发布（2026-09-22）**：Canon 字标换用 Noto Serif SC 700（贴近官方观感的原创排版，官方红不变）；徽章库清单升 **v4** 并新增「手机品牌」分组（相机 18 · 手机 10 · 镜头 28 · 系列 13 · 游戏 6，全部 75）；修复取消分组位置漂移（wasm 新增 `canvas_size` API，不再依赖舞台图片尺寸）；`check-brand-colors` 169/169；i18n 486/486；E2E **274/274**；样片重渲 + 视觉基线有意重生成。发布：本地 `566c322` → 远端 `main` `5cfcacb`（Git Data API），annotated tag `v0.9.3` → `cd852382`，CI/Pages/Release 全绿。详见 `docs/reports/v0.9.3/PROGRESS.md`。
>
> 🩹 **v0.9.4 已发布（2026-09-24）**：画布坐标统一——`layer_boxes` / `canvas_size` 增加 `max_edge`，单次解码返回 `{frame, boxes}`（预览用 1600 cap、导出用全分辨率，各取自己显示帧的几何），形状层识别框完全镜像渲染器；**真实鼠标首次点击即选中/拖动**（舞台双缓冲复用、去掉视图过渡、pointerdown 改 window capture，修复浏览器命中测试过期吞事件）；**取消选中自动平移**并新增「定位到选中」按钮；显示帧一致性守卫（原图/模板预览期间叠加层隐藏、点选静默失效）；渲染 blob 按帧释放。E2E 画布交互全部改 **CDP 真实输入事件**，**276/276**；桌面端探针 9/9；perf 24MP 488/1733ms、60MP 581/3481ms；i18n 487/487、品牌色 169/169；样片与视觉基线零差异（渲染未改动）。发布：本地 `b8aaeae` → 远端 `main` `7d09ad0`（Git Data API），annotated tag `v0.9.4` → `0642e31`，CI/Pages/Release 全绿。详见 `docs/reports/v1.0.0/PROGRESS.md`。
>
> 🎉 **v1.0.0 已发布（2026-09-28）**：留白区自动排版 **infoBlock**（渲染与识别框共用 `text_fit` 单一几何来源：单侧成组 left/right/bottom、≤3 行角色字阶 display 1.00 / support 0.72 / detail 0.58、填满留白 2/3 并自动求解字号（0.0095–0.12 × 照片高）、行高 1.25；识别框与像素 ±2px 一致；无 infoBlock 的旧模板渲染字节不变）+ **192 套模板全量重排**（迁移脚本 `tools/apply-v100-typography.mjs`，幂等标记 1.4.0；侧向 bottom 189 / left 1 / right 2；CJK 字体并集修复；`minEngineVersion` 1.0.0）+ **徽标 57 项逐项核对**（12 条用户裁决：颜色维持 Simple Icons、官方标识经授权（用户提供，inbox gitignored 不入库）、中文名仅界面显示、保留 OLYMPUS/Panasonic、系列引入官方点缀色、浅底黄色回退黑白、游戏 IP 声明）+ **体验三项**（快捷键 + `?` 速查表、导出预设（4 内置 + 自定义 + 双尺寸）、批量导出命名模板）。门禁：Rust fmt/clippy -D warnings/test、四 target、wasm 帧字节一致、JS 门禁（i18n 524/524、品牌色 169/169、UI 对比度、字形 192/279/0、UTF-8 933、照片唯一性、模板校验 192/192）、样片 192 套（576 张）、视觉基线 384 项有意重生成、对比图 25 类 150 组（v0.9.4 → v1.0.0）、**E2E 287/287（全真实 CDP 输入）**、perf 4/4（24MP 506/965ms、60MP 626/2374ms）、桌面端探针 9/9。发布：本地 `8708de6` → 远端 `main` `62a5c69d`（Git Data API，1237 项），annotated tag `v1.0.0` → `c955c821`。详见 `docs/reports/v1.0.0/PROGRESS.md` 与 `docs/releases/v1.0.0.md`。
>
> 🎉 **v1.1.0 官方素材落地（2026-10-01）**：用户授权交付官方素材到 gitignored inbox（`D:\FrameGeist\brand-official-inbox\`，55 文件 + `SOURCES.json` 来源分层），新增导入器 `tools/import-brand-inbox.mjs`（PNG 自写 inflate 解码 / SVG viewBox 解析 / 栅格经 resvg 渲染 / 统一 `place()` 几何 / 栅格域重着色 + 自写 `pngEncode`；`--dry` 只读）落地 **22 个品牌官方标识**（含 Google 官方四色、Leica 官方红圆、Voigtländer 官方书法体、ZEISS 官方蓝盾、Nikon 官方黄底方块、7artisans 官方红等；Apple 因仅有 og 整幅卡片图跳过、Nikon 保留既有黑白变体 `skipTints`）+ **Nikon S 系列官方点缀色 `#FFE100`**（其余 12 枚系列徽章官方未发布独立徽标图，保持单色并记录）+ 按裁决移除 `canon-rf-l`（只保留 L）；**manifest 升 v5**（`officialAsset` / `sourceUrl` / `color` / `lightOfficial` / `tintSkipped` / series `accent`，均为增量字段，Web 端零改动）。品牌色门禁由 142 → **250/250**：颜色口径改为「测最终产物」的主导色相覆盖率 `hueShare ≥ 0.5`（官方字标多为「黑字标 + 少量彩色」）、有官方素材者跳过 lock file 比对、`tintSkipped` / `lightOfficial` 分别跳过变体断言，并**新增 8 项几何门禁**（ink aspect > 2.2 的字标 `ink.h ≤ 0.34 × canvas.h`）。★ 两轮真实回归（均由对比图目视先发现、像素与色值门禁未报警）：① 宽画布使引擎按纵横比放大字标压住 info block 文字 → 画布改正方形，新 sony 与旧资产逐像素一致；② 宽字标墨迹高偏高 1.44 倍 → `WORDMARK_ASPECT=2.2` + `WORDMARK_INK_H_RATIO=0.3125` 按墨迹高度定尺寸（7artisans 0.447 → 0.3125、sony 不变）。门禁：`validate-templates` 192 ok、fmt / clippy -D warnings / test 全绿、三 cross target、wasm 帧字节一致、JS 门禁（i18n 524/524、品牌色 250/250、UI 对比度、字形 192/279/0、UTF-8 948、照片唯一性）、样片 576 张、视觉基线 384 项、对比图 25 类 150 组（v1.0.0 → v1.1.0）、**E2E 287/287**、桌面端探针 9/9。发布：本地 `3cf7015` → 远端 `main` `2385a7c`（Git Data API，479 项），annotated tag `v1.1.0` → `5d9344e3`；六资产哈希一致、Release 说明已注入、Pages 线上 1.1.0。CI 期间发现并修复一处**门禁脆弱性**（`calendar_binding_guides_add_small_decoration` 用硬编码 4000 px 上限，CI 实测 4034 px 越界）→ 上限改为画布占比 10%，`9773cd4` → 远端 `main` `885f3241`。详见 `docs/reports/v1.1.0/PROGRESS.md` 与 `docs/releases/v1.1.0.md`。
>
> 🎉 **v1.2.0 引擎系列徽章配色面 + 字标墨迹居中 + 工具链内存隔离（2026-10-02）**：① **引擎支持 `-accent` 官方配色面**——抽出纯策略 `render::pick_badge_face`（`BadgeFace{Primary,Accent,Mono,Light}` / `BadgeScores` / `BadgeAvailability` / `BADGE_COLOR_FLOOR = 3.0`），徽标新增可选 `<base>-accent.png`（纯上色、几何不变），accent 达标 3:1 或显式 `tint/contrast:"color"` 才上色，否则回退黑白，**没有 accent 文件时行为与 v0.9 完全一致**；新测试 `crates/framegeist-cli/tests/engine_v120.rs` 4/4（策略决策表 / 黄标暗底上屏·白底回退 / 红标白底仍上屏 / accent 与 mono 墨迹盒逐像素一致，内存资产注入零磁盘 fixture）。② **17 枚系列 + 游戏字标按墨迹包围盒居中重渲**（`wordmarkSvg` → `inkOffset()` + `wordmarkSvgRaw()`，修正 wwmeet 113/96→105/104、arknights 177/156→167/166、wukong、leica-apo、canon-l 等偏移与 6 项水平偏心）。③ **素材取证结论**（`docs/reports/v1.2.0/series-game-materials.md`，346 行）：12 枚系列 + 6 款游戏逐项核查官网/官方渠道，`recolour-with-accent = 0`（无任何官方点缀色可取）；Sigma ART 为纯 HTML 文字、Tamron sprite 无 SP、HoYoverse 站点 JS 内图片引用数 0；游戏 favicon 色仅占 0.2% 不透明像素（抗锯齿噪声，不采用）；Arknights 官网字标 = Oswald-Bold 排印，与仓库已持 OFL Oswald 同源。④ 品牌色门禁 **250 → 268 项**（新增 18 项「墨迹在画布内居中 ≤2px」，与既有 8 项宽字标高度护栏一起守住 v1.1.0 两轮回归）。⑤ ★ **工具链事故与修复**：`@resvg/resvg-js` 无 dispose API、原生内存不归还 OS（实测 1.2 MB/渲染），一次全库生成把 node 提交内存推到 **128 GB** 并导致系统内存耗尽/蓝屏 → 三个渲染工具（`gen-brand-assets` / `import-brand-inbox` / `make-compare-sheets`）改为**按资产子进程隔离**（`--render-one` 子模式 + 父进程汇总；manifest/CREDITS/JSON 写入仍只在父进程），并逐一验证**字节等价**（5 个文件 SAME、zeiss IDENTICAL、对比图 game.png IDENTICAL），同刻常驻内存峰值 167 MB。事故报告：`docs/reports/v1.2.0/incident-resvg-leak.md`。门禁：`validate-templates` 192 ok、fmt / clippy -D warnings / test 全绿、三 cross target、wasm 帧字节一致、JS 门禁（i18n 524/524、品牌色 **268/268**、UI 对比度、字形 192/279/0、UTF-8 953、照片唯一性）、样片 576 张、视觉基线 384 项、对比图 25 类 150 组（v1.1.0 → v1.2.0）、**E2E 287/287**、perf 4/4（24MP 508/977ms、60MP 519/2323ms）、桌面端探针 9/9。发布：本地 `3e19ca9` → 远端 `main` **`c5a7a5d`**；标签 `v1.2.0` → `c5a7a5d`（⚠️ 轻量标签，注解接口 `POST /git/tags` 被服务端 422 拒绝，详见 `PROGRESS.md` §8）；工作流 release `36903932562` ✅ / ci `36903932187` ✅ / ci `36903723616` ✅ / pages `36903723806` ✅；Release https://github.com/meihuaanying/framegeist/releases/tag/v1.2.0 六资产（cli 77,503,262 B / desktop 101,355,892 B / setup 101,337,737 B / templates 20,674,803 B / SHA256SUMS.txt / update.json），**SHA256SUMS ↔ update.json 四项哈希与体积一致**，说明已注入（5827 字符），Pages 线上 `APP_VERSION 1.2.0` + `framegeist-1.2.0` + manifest v5。详见 `docs/reports/v1.2.0/PROGRESS.md` 与 `docs/releases/v1.2.0.md`。
>
> ⚠️ **仓库状态提醒**：v0.9.0 与 v0.8.0 相同，本机 `github.com` 直连被阻断，远端 `main` 由 **Git Data API** 推送（v0.9.0 发布时 base = 远端 `ad09563` → 远端 `main` `c2e06a3`；本地 `001da88` 与远端树一致，仅 `.github/workflows/release.yml` 的 notes-file 改动未上远端）；annotated tag `v0.9.0` → tag object `9ef6b75`；Release 说明由 `gh release edit` 注入；**禁止修改 `.github/workflows/*`**（token 缺 `workflow` scope，ref 更新会 404）。
>
> 🎉 **v1.3.0 信息块行编辑器 + 官方点缀色真正上屏 + 宿主徽标面补齐（2026-10-02）**：① **信息块行编辑器**（补上 v1.0.0 迁移后唯一「看得见、点不动」的欠账）——`infoBlock` 是模板顶层字段而非 layer，迁移前行编辑器只遍历 `l.type === "text"`，用户改不了信息块的行；现在信息块作为行编辑器里的一个分组出现（`web/app.js:1213-1341`，**复用既有 `#lineEditor` 卡片，不改 `index.html`**）：每行一个层级选择（主标题/副标题/细节 → 对应引擎 display 1.00 / support 0.72 / detail 0.58）、增删与 ↑↓ 重排、行数上下限 1–3 由 UI 直接对齐 `template.rs:1398 validate_info_block`（触顶「添加」disabled、触底「删除」disabled ⇒ 界面造不出引擎拒绝的状态）、改文字保留语义 role、复用既有字段 chip 插入占位符、`#resetLines` 一键还原；生效路径 `effectiveTemplateJson():405` 把 `edits[INFO_BLOCK_KEY]` 写进 `clone.infoBlock.lines`，编辑随模板归档；i18n 新增 6 键（530/530 对齐）、`styles.css` 新增 `.line-item select.info-role`。② **`import-brand-inbox --accent`**（兑现 v1.2.0 那句空头承诺——该参数当时并不存在）：解析 `--accent slug=HEX,…`，优先级 `CLI ?? 素材元数据 ?? SERIES_ACCENT`；新增 `monochromeShare()` + `MONO_SHARE=0.95`（**只给单色素材生成 accent 面**，双色/插画素材跳过，整幅不透明徽章因 `skipTints` 跳过），复用同一 `emit()`/`place()`/同一 ink 与 `MAIN_H` ⇒ 几何与 base 逐像素一致；⚠️ 必须由父进程转发 `--accent` 给 `--render-one` 子进程，否则等于没传。产出首个真实 accent 资产 `templates/assets/series/nikon-s-accent.png`（四��几何一致 `canvas=512x512 ink=512x112 padY=200/200`，不透明像素单一色 `255,225,0`）。③ **端到端像素证据**（仓库无模板引用 series 徽标，故用合成模板走 CLI 实测）：深底 `#101418` 命中 `#FFE100` **exact 604 px / 容差内 1111 px**；**不给 tint/contrast 提示结果完全相同**（3:1 门禁自动放行）；浅底 `#F2F2F2` 命中 **0 px** 自动回退 ⇒ 门禁真在把关。④ ★ **修复 Web 宿主只注册两个徽标面**：`ensureBuiltinAssets()` 的变体列表只有 `["", "-light"]` ⇒ v1.2.0 的 `-accent` 与 v0.9 就存在的 `-mono` 面**在浏览器里永远拿不到**（引擎 Accent 分支只在 CLI 走磁盘回落时可达；「彩色对比 <3:1 自动回退黑白」口径也未真正生效）；改为 `const BUILTIN_FACES = ["", "-light", "-mono", "-accent"]` 遍历，靠既有 `if (!res.ok) continue` 让缺面静默跳过。⑤ 门禁 `check-brand-colors` **268 → 271**（新增三条 accent 契约：`accentAsset` ⇔ 文件存在双向一致、accent 面与 base 面几何完全一致（`JSON.stringify(ink)`+padX+padY，踩坑：`ink` 是对象，`===` 引用不等会 FAIL）、accent 面色 = 声明色（色相距离 ≤45°、平均饱和度 ≥0.2））。详见 `docs/reports/v1.3.0/PROGRESS.md` 与 `docs/releases/v1.3.0.md`。
>
> 🎉 **v1.4.0 12 枚镜头系列徽标第一次真正出现在成品里 + 「徽标必须有人用」门禁（2026-10-04）**：① **根因**：v0.9.0 起就交付了 12 枚 `series/` 徽标，但 `templates/*.json` 里 `@builtin/series/` 引用数为 **0** —— v1.2.0 的墨迹居中与 v1.3.0 的 accent 面只在引擎单测和 CLI 探针里成立，**产品里没有任何渲染路径**（对照：6 枚游戏徽标早有 18 个模板）。一个没人渲染的资产只能通过它自己的门禁，这正是「accent 面已实现已验证却不可达」的根本原因。② **实现**：为每枚徽章配一个角标模板 `series-<slug>-01`（`meta.category: "camera"`，因枚举无 `series`），版式**完全复用已被长期视觉回归证明的 `game-honkai-v2` 几何**（extend + `#101418` + `padding.bottom 0.26` + 右下角 `size.height 0.06 / offset{x:-0.025,y:-0.055} / opacity 0.95` + 右侧一行 detail 参数）；**既有 192 个模板一字节未动** ⇒ 原有样片零漂移。几何先算后验：最宽的 nikon-s（画布宽高比 4.57）占照片高 0.274、对 4:3 画布相当于宽的 0.21，远低于引擎 44% 宽度钳制；12 个墨迹宽高比实测 0.53…4.57。③ **像素证据 + 目视**：真实模板 `series-nikon-s-01` 渲染后 `#FFE100` 命中 **187 px**（exact 0 是 `opacity 0.95` 与深带混合所致，与游戏角标一致）；逐张目视 nikon-s（最宽）、canon-l（最窄）并与 `game-honkai-v2` 对照，三者角标视觉重量一致，无裁切/无压字/无越界。**决策：不裁剪系列资产到墨迹盒** —— 裁剪后同 `height: 0.06` 会让系列角标比游戏角标大 3–5 倍、破坏设计语言；要改应两组一起裁剪重调。④ **新门禁**：`check-brand-colors` 275 → **277**，断言每个 `series`/`game` 徽标都至少被一个模板引用（brand 组豁免，模板用 `{exif.brand_slug}` 动态引用）——让「资产齐、门禁过、产品里没人渲染」这类故障不可能再悄悄发生。⑤ 配套：12 张 Picsum 横构图照片（`fetch-showcase-photos --extend`，map 192 → 204）+ `prepare-showcase-exif` 注入真实 EXIF 204/204 并刷新 sha256（**踩坑**：新照片无 EXIF 会让 `check-photo-uniqueness` 以 `fields=0` 失败，且信息行退回 `framegeist` 占位文本；注入后必须重渲样片，因信息行会变成真实镜头数据）；计数断言 5 处由 192 改 204（E2E 4 + 桌面探针 1）；视觉基线 384 → **408**（新增 24 项，既有 384 项未改写，重渲后 VR 408/408 零漂移）。详见 `docs/reports/v1.4.0/PROGRESS.md` 与 `docs/releases/v1.4.0.md`。
>
> 🎉 **v1.6.0 已发布（2026-12-11）**：① **角标资产规范化**——36 枚 series/game 主图裁到墨迹盒（`canvas == ink`，pad ≤1px），33 个模板层（30 静态 + 3 动态）`size.height` 按旧可见墨迹高度重算并写入同值 `minHeight`（引擎 `min_h = min_height * photo_h`，避免默认 0.06 顶回）；品牌色门禁 277 → **373**，新增各面共几何 / 96px thumb / 字节镜像断言；删除 4 枚 v1.1.0 已移除的 `canon-rf-l` 孤儿 thumb。② **P4 模板收藏与集合**——卡片星标、收藏/集合分类、有序集合、新建/重命名/删除与 `.fgt` 导出，`fg-tpl-fav-v1` / `fg-tpl-collections-v1` 只存模板 id。③ **P6 只读留白可视化**——引擎 `layer_boxes` 新增 `zones`（photo + 四边 whitespace，extend 保持居中扩展），编辑器开关默认关，叠加半透明留白、虚线照片框、信息块拟合框与越界/压照片警告。④ **P7 粘贴与落点导入**——`window paste`、画布外部拖入预览、自由拼贴按落点插入、模板帧替换。⑤ **P8 对比原图**——按住 `\` 或长按画布 500ms，工具栏开关，按 engine photo zone 对齐。⑥ **RF-L 修复**——v1.1.0 已删除 `canon-rf-l` 资产，映射改落 `canon-l`，补 11 类镜头表驱动测试与 12 枚 series 动态模板资产解析测试。门禁（2026-12-11 B4）：`node tools/check-all-gates.mjs` **11/11 全绿，exit 0**——Rust test **316 passed / 0 failed**、i18n **621/621**、UTF-8 **1027 文件 / 0 broken**、模板 **204/204**、品牌色 **373/373**、字形 **204 模板 / 279 对 / 0 missing**、视觉基线 **408/408 零漂移**；E2E/perf 沿用 2026-12-05 的 **331/331** 与 **4/4**（B4 未复跑浏览器门禁）。annotated tag `v1.6.0`，远端 `main` 为 workflow-free 快照；未创建 GitHub Release、未触发 Pages。详见 `docs/reports/v1.6.0/PROGRESS.md` 与 `docs/releases/v1.6.0.md`。
>
> 🚧 **仍未完成 / 明确不做**：**lockup 官方素材重渲**（`brand-official-inbox/SOURCES.json` 禁止随包分发，而 lockup 随 `web/` 分发）+ **11 枚官方点缀色系列徽章**（无官方素材，blocked）+ **GitHub Pages 线上内容**（外部服务端，继续观察）。samyang/yongnuo 字标、Voigtländer 字符子集与 `lens_series` 动态模板均已复核完成；Windows 页面文件已是系统托管（8942MB，峰值 458MB），无需改动。**版本号已 bump 到 1.6.0 并发布**：`Cargo.toml` / `web/version.js` / `crates/framegeist-desktop/tauri.conf.json` 三处 + `Cargo.lock` 一致，annotated tag `v1.6.0`。
>
>
> 🔧 **环境速查**：本地预览 `node tools/serve.mjs 8350`（8101–8200 为 Windows 排除端口）；E2E `FG_CDP_PORT=9241 node tools/e2e-audit.mjs target/e2e-shots`；**wasm 重建请用 `node tools/wasm-build.mjs`**（cargo +simd128 → wasm-bindgen → wasm-opt -O2 → smoke）；样片重渲 `node tools/gen-samples.mjs`；视觉回归 `node tools/visual-regression.mjs`（重生成基线需 `--update` 并记录原因）；字形门禁 `node tools/check-glyph-coverage.mjs`；UI 对比度 `node tools/check-ui-contrast.mjs`；i18n 门禁 `node tools/check-i18n.mjs`；品牌色门禁 `node tools/check-brand-colors.mjs`；模板排版 `node tools/apply-v090-typography.mjs`（幂等 1.3.0）；字体管线 `node tools/fetch-fonts.mjs --fetch`（SHA256 pin 在 `tools/font-pins.json`）；push 代理不可用时加 `-c "http.https://github.com/.proxy="`，发布推送用 `node tools/gh-api-push.mjs`。
>
> ⚠️ **v0.7.0 工程备注**：字体源（可变字体/发布包，~650MB）在 `templates/assets/fonts/source/`（gitignored、**不入分发**，M5 打包需排除）；模板重排脚本 `tools/apply-v070-typography.mjs`（幂等，`--force` 可重放）；对比图工具 `tools/make-compare-sheets.mjs`（before 快照在 `.cache/v061-samples/`）。
> ✅ **v1.5.0 已发布（2026-10-11）**：模板沙箱加固（infoBlock 表达式校验 + panic 根治 / 资产路径白名单与包含性 / `check` 穿越与 scheme 加严 / 自由拼图像素预算）+ Web 8 项（Observer 泄漏、保存丢编辑、SW 二次请求、`{tplName}`、灯箱竞态、i18n 崩溃、硬编码字符串、可访问性 77 处）+ 加固 8 项（饱和加法 / EXIF 边界 / `scrub_ranges` 降复杂度 / 逃生口收口 / 版本同源 / manifest 图标 / 桌面路径校验 / 门禁 runner）+ 保存模板不再被全局设置二次施加外观。E2E **302/302**、perf **4/4**、门禁全绿、视觉基线 **408/408 零漂移**。发布说明 `docs/releases/v1.5.0.md`。
>
> ⚠️ **E2E / perf 必须用隔离的 headless Edge**：`FG_CDP_PORT=9237` 是日常浏览器的调试端口，连上去会操作用户自己的标签页，整个审计作废。改用固定 profile 起无头实例：
> ```powershell
> Start-Process "$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe" -ArgumentList "--headless=new","--remote-debugging-port=9241","--user-data-dir=D:\FrameGeist\target\edge-cdp-profile","--no-first-run","--no-default-browser-check","http://localhost:8350/web/"
> $env:FG_CDP_PORT=9241; node tools/e2e-audit.mjs target/e2e-shots
> $env:FG_CDP_PORT=9241; node tools/perf-audit.mjs
> ```
> ⚠️ **`PATCH /git/refs` 返回 404 不代表没有写权限**：同值 PATCH 恒返回 200，指向旧提交返回 422。真正的判别是「目标提交的树是否含 `.github/`」——缺 `workflow` scope 时，含 `.github/` 的 ref 更新一律被拒并**伪装成 404**；`POST /git/refs` 同理。
>
> ⚠️ **远端 `.github/workflows` 当前缺失**（本次修复无法携带，否则整棵提交被拒）。后果：CI、Pages、自动发版都不触发，发布必须本地进行。**恢复步骤**（需要含 `workflow` scope 的 token）：
> ```bash
> # 1. 取回 v1.5.0 之前的 workflow（仍可从 tag v1.4.0 读到）
> gh api repos/meihuaanying/framegeist/contents/.github/workflows/release.yml?ref=v1.4.0 --jq .content \
>   | node -e "const b=[];process.stdin.on('data',c=>b.push(c)).on('end',()=>process.stdout.write(Buffer.from(b.join('').trim(),'base64')))" > .github/workflows/release.yml
> # 2. 用带 workflow scope 的 token 推回（git push 或 GitHub Desktop，API 会被拒）
> git push origin HEAD:main
> ```
>
> 发布链工具（**不要重写**，v1.4.0 的残缺树就是重写的产物）：
> - `node tools/publish-tree.mjs <ref> <branch> <message-file> [--dry]` — 经 Git Data API 发布已提交的树；**分支只在构造出的根树与 `git rev-parse <ref>^{tree}` 逐路径相符后才移动**，自动跳过 `.github/**`、按 sha 复用未改目录、blob 一律取 `git cat-file blob` 字节（工作区是 CRLF 会污染远端）。
> - `node tools/stage-release.mjs v1.5.0` — 按 release 工作流打包六资产；要求安装包版本唯一匹配（bundle 目录会累积历史安装包），并断言模板包与仓库的 204 套完全一致、`update.json` 计数相符。

## 项目一句话

FrameGeist（框灵）：免费开源照片边框/水印/拼图工具。一个 Rust 核心（`framegeist-core`）驱动 CLI/Web/Windows/Android/HarmonyOS，同一模板四端像素级一致。PRD 见 `docs/prds/framegeist.md`。

## 不可违背的红线

1. G1 零上传（照片/模板/数据不出本机）；2. A2 单核心（渲染逻辑只在 core）；3. C2 模板沙箱；4. B3 GPS/序列号默认剥离；5. M1 全免费；6. 不复制 frameelf 资产/文案；7. 许可证合规（代码 MIT，资产 OFL/CC0/Apache）；8. Non-Goals（照片编辑/视频/iOS/账号云同步/AI 推理）。

## 工程铁律（历史教训）

- 提交前必须本地 `cargo test --release --workspace` + `cargo clippy --workspace --all-targets -- -D warnings` 全绿；禁止提交未编译代码。
- 每个修复带回归测试；**视觉修复必须带像素断言**（黄金图只测哈希，测不出"文字/图片消失"）。
- 测试禁止依赖 gitignore 派生文件（CI 干净检出）；一律内存合成。
- Tauri：CSP 需 `dangerousDisableAssetCspModification: true` 且显式含 `'wasm-unsafe-eval'`（Tauri 会改写 CSP 剥掉它）；`dragDropEnabled: false`；SW 仅 http(s) 且非 `*.tauri.localhost`。
- wasm-bindgen-cli 版本严格等于 crate 版本（0.2.128）。
- kamadak-exif：`exif = { package = "kamadak-exif" }`；Writer 在 `experimental`；字段归一 PRIMARY；Exif 子 IFD = `In(2)`。
- PowerShell 5.1 转义陷阱 + bash/PowerShell 混合 shell：改代码一律用 edit 工具；提交信息用 `-F 文件`；避免 `$`/反引号/`#` 在组合命令里。
- 本机 git 代理（127.0.0.1:7890）时断时续：`git -c "http.https://github.com/.proxy=" push`，失败重试或走 `gh api` Contents PUT。
- CRLF 警告可忽略；误提交无关文件立即 `git rm --cached`。

## v0.4.0 执行契约（2026-09-12 已完成 ✅）

> 结果：**184 套 / 25 分类**（166 套新设计 + 18 套游戏）；引擎 A1–A9 全落地（字距/旋转/透明度/形层/色卡/tint/圆角投影/GPS/25 分类）；模板墙 → 编辑器主导流程 + 11 张真实摄影；**E2E 57/57**（≥45 门禁）；cargo test/clippy/WASM 字节一致全绿；性能 24MP 预览 231ms、24MP 导出 0.69s、60MP 导出 1.27s。报告与截图 `docs/reports/v0.4.0/`。发布（push/tag/Release/Pages）待执行。

> 目标：**design-first 大版本**。① 学习 frameelf 后把**全部模板推倒重做**（原创构图，子 Agent 分工设计，180+ 套）② 应用改为**模板墙 → 编辑器**主导流程 ③ 预览图换**真实摄影** ④ 引擎补齐设计语言所需能力（字距/旋转/色卡/圆角投影/形层/GPS/日历）。
> 设计语言规范：`docs/DESIGN-LANGUAGE.md`（子 Agent 必读）。研究语料在临时目录，**严禁入仓**。

### 用户确认的决策（2026-09-12 指令 + 前次 grill）

1. **frameelf 深研**：已下载桌面版（Pake 套壳→Web），逐类研读 22 分类 217 套；蒸馏成 DESIGN-LANGUAGE.md。**只学语言，不抄版式/资产/文案**（红线 6 不破）。
2. **全部模板重做**：现有 130 套（含自研 63 + frameelf 对标 37 + 开源灵感 12 + 游戏 18）全部重新设计与实现；目标 **180+ 套 / 24+ 分类**（对齐 frameelf 生态分类，用户找得到熟悉的类目）。游戏 18 套保留定位，按新引擎能力精修。
3. **子 Agent 分工设计**：指定子 Agent（Task/general）按分类分组产出模板 JSON；每套必须 CLI 真实渲染自检 + QA 清单通过；主 Agent 负责集成、视觉审计、修复派单。
4. **UI 重构**（前次 grill 已确认）：先选模板 → 再导照片；**全屏模板墙**（顶栏 + 横向分类 tabs + 搜索 + 响应式大卡 + hover 使用/放大镜）；**编辑器 = 顶栏 + 大预览 + 右侧手风琴面板**（模板/照片/画布/文字/Logo/导出）。
5. **真实摄影预览**：预览/样张/缩略图从博物馆画作换成真实摄影（picsum/CC0），按分类映射；CREDITS 记录；640px Lightbox 图保留。
6. **配色不变**：知乎蓝 `#1772F6 → #50C8FD`，禁紫扫描保留。游戏模板保持"原创字标 + 用户上传位"，零官方素材。

### 引擎 v0.4.0 特性（T-A，先于模板设计冻结规格）

- **A1 字距**：`TextLayer.letterSpacing`（em 倍率，-0.05–0.5，默认 0）——微排版刚需。
- **A2 旋转**：`TextLayer.rotation` 与 `ShapeLayer.rotation`（度，-360–360，绕自身锚点）。
- **A3 不透明度**：`TextLayer.opacity`（0–1，水印层用）。
- **A4 形层**：`type:"shape"`（line/rect/ellipse；size 相对照片宽高；color/opacity/radius/rotation）——分隔线/圆点/色块/双线框。
- **A5 色卡层**：`type:"palette"`（k-means 主色提取，count 3–8，shape circle/square/diamond/hexagon/strip，direction，size/gap，showHex+字体）——色卡/ColorWalk 差异化。
- **A6 画布圆角/投影**：实现既有 `canvas.radius`/`canvas.shadow`（当前仅校验未渲染）。
- **A7 底色**：`background.type:"tint"`（照片主色铺底，ColorWalk 无缝延伸；可 `color` 覆盖）。
- **A8 新表达式**：`exif.gps_lat/gps_lon/gps_latlon/gps_alt`（格式化 DMS/米）、`exif.weekday_cn`、`date` 新增 `WW`（Wednesday）/`MMM`（Aug）token。
- **A9 分类枚举扩展**：25 值（white-border / camera / phone / drone / fuji / film / colorwalk / colorful / classic-watermark / portfolio / black-frame / sports / calendar / magazine / minimal / borderless / master / personal / polaroid / festival / effect / colorcard / blur-bg / ticket / game）；旧值迁移映射 classic-white→white-border、frame-shell→camera、gallery→portfolio、technical→classic-watermark、其余同名保留。
- 同步更新 `docs/TEMPLATE-SPEC.md` + `docs/schema/template.schema.json` + 回归测试（每特性像素/结构断言）。

### 原创资产（T-B，gen-frame-assets.mjs 扩展）

35mm 齿孔条（横/竖）、胶片边码条、邮票齿孔、票卡缺口、原创条码、朱文印章（方/圆）、自创图标（龙舟/灯笼/山峰/相机/无人机/电影）、细线/双线装饰、纸纹噪点（可选）；品牌/系列/游戏字标按需扩 slug。全部 resvg 生成、CC0、可追溯。

### 模板重做工作流（T-C，子 Agent 波次）

1. **冻结**：引擎 A1–A9 落地 + TEMPLATE-SPEC 更新 + release CLI 预编译 + `tools/validate-templates.mjs`（schema+语义+沙箱预检）就绪。
2. **派单**：按分类分组派 6–7 个子 Agent（每组 3–4 分类 / 20–30 套），任务书 = DESIGN-LANGUAGE.md + TEMPLATE-SPEC + 2 套黄金范例 + QA 清单；产出到 `templates/`（扁平 `<category>-<variant>.json`）。
3. **自检**：子 Agent 必须 `validate` + CLI `render` 真实照片 + 肉眼审查（可读 render 图）+ 至少一轮自修，附自检摘要。
4. **集成**：主 Agent 全量重渲染（gen-samples 三档：samples 900 / previews 640 / thumbs 240）+ 分类接触表视觉审计 + 相邻差异断言（>3%）。
5. **修复**：不合格模板派修复 Agent 或主 Agent 直改；重复达到全绿。
6. **旧模板清理**：130 旧 JSON 全部删除替换（黄金基线按语义变化重生成并注明）；`web/templates.json` 重建。

### UI 重构（T-D）

- **模板墙**：首屏全屏；顶栏（logo/搜索/语言/主题/设置/导入）；分类 tabs 横向滚动；卡片 = 真实摄影预览 + 名称 + 分类 chip + hover「使用/放大镜」；响应式 2–4 列；骨架屏/懒加载/微动画沿用 v0.2 契约。
- **编辑器**：顶栏（返回模板墙/模板名/导出/设置）+ 中央大预览（自适应 contain、缩放/平移/翻转保留）+ 右侧手风琴（模板/照片/画布/文字/Logo/导出预设）；导入照片后自动渲染；无照片时显示模板占位预览。
- **真实预览**：`templates/assets/photos/` 换真实摄影（≥8 张，含横/竖/方/夜/人像/建筑），gen-samples 分类映射更新；web/photos 镜像。
- i18n（zh/en）与既有设置/Lightbox/批量/EXIF 编辑器全兼容；`fg-settings-v1` 不破坏。

### 门禁与发布（T-E）

- `cargo test --release --workspace` + clippy -D warnings + 四 target + wasm smoke 全绿。
- E2E `tools/e2e-audit.mjs` ≥45 断言：新增模板墙布局指标、编辑器布局指标、分类 tabs、180+ 模板配额/双语/分类枚举、色卡像素断言、字距/旋转像素断言、真实预览图存在性、无紫扫描保留。
- 性能维持 v0.3 基线（24MP 预览 ≤600ms/导出 ≤2s）。
- 版本 0.4.0；Release 含 CLI/桌面/模板包/update.json/NSIS；Pages 在线验证；报告归档 `docs/reports/v0.4.0/`。
- 收尾：PRD Discoveries + 本契约状态更新 + 桌面重启。

### 红线补充

- frameelf 研究语料（预览图/API 响应/接触表）**不入仓、不进 Release、不二次分发**。
- 模板不得与 frameelf 版式 1:1 对应；命名与文案全部自创（禁止照抄 "The Master Watermark / MASTER PHOTOGRAPHY / TICKET STUB" 等原句用作模板名或固定文案时可保留通用词组合的原创变体，但禁止逐字复制其完整文案）。
- 子 Agent 禁止访问 frameelf 研究语料目录；只读 DESIGN-LANGUAGE.md/TEMPLATE-SPEC 与本契约（避免诱导复刻）。

## v0.3.0 执行契约（2026-09-12 已完成 ✅）

> 结果：39/39 E2E 全绿；130 套模板；禁紫蓝系；Logo 三层根因修复+像素断言；自动对比度；设置页；Lightbox；11 款字体；游戏 18 套（原创字标+免责声明）。报告见 `docs/reports/v0.3.0/`。

> 优先级仍为：PRD 红线 > 本文件 > 保守默认。遇未预见决策自主推进并记入 PRD Discoveries。

### 用户确认的决策（三轮 grill）

1. **禁紫**：全局移除紫色。采用知乎实采蓝系：`--accent-a #1772F6 → --accent-b #50C8FD`（蓝→浅蓝渐变），底 `#F8F8FA`、深灰字 `#373A40`、辅橙 `#FB6622`；深色模式同色系降亮。应用 + 官网 + favicon 全覆盖。
2. **预览照片**：6 张（3 风光 + 3 建筑），来源 Met/Cleveland CC0 + picsum（已测可达），入仓并记 CREDITS；**按分类映射**（风光→film/minimal/technical，建筑→classic-white/gallery/magazine/frame-shell，游戏按主题选）；缩略图/样张分类轮换。新增 **640px 预览图**（web/previews/）供 Lightbox。
3. **模板扩容 → 130 套**（63+67）：frameelf 对标 37（相机相框 8 / 手持 5 / 镜头图标 4 / 胶片加强 6 / 无边框 6 / 签名 4 / 壳体 4）+ 游戏 18（6 游戏 × 3）+ 开源灵感 12（frosted/gallery-noir/expo×3/card×3/instax/wordmark/postmark）；后续迭代 200+。全部走引擎校验 + CLI 真实样张 + 缩略图。
4. **游戏主题**：使用对应游戏的设计语言原创视觉；名称 = 游戏名+元素名（中英双语 `meta.nameI18n`）；随包仅 **原创字标**（`@builtin/game/<slug>`，resvg 生成）+ 用户上传位；**禁止随包任何官方素材**；模板加"非官方"免责声明字段。
5. **Logo/相框资产补全**：补品牌缺口（GoPro/Phase One/OM System 等可得即加）；**镜头系列徽章**（GM/L/S/Art/DG DN/XCD/XF，原创字标 + 自动识别 `exif.lens_series`）；**手持相机相框**与**机身轮廓增强**（原创矢量 → resvg 栅格化）；节庆素材本次不做。
6. **修复 Logo 不显示的三个根因**：① 引擎 `@builtin/` 路径双重 `brand/` 拼接 bug；② Web/WASM 端由 UI 按需 `fetch(./brand/<slug>.png)` → `register_asset`（含 -light 变体）；③ 徽章覆盖扩大到全部适配分类；④ **E2E 增加徽章像素断言**（修我 0.2.0 只断言文字的漏洞）。
7. **自动对比度**（全自动 + 可覆盖）：引擎对每个文本层采样文字区域背景平均亮度——保持模板色，若对比度 < 2.5:1 自动切黑/白较优者；支持 `color:"auto"`；品牌徽章按背景亮度自动选黑/白变体（`autoTint` 默认开）；用户手选颜色 < 3:1 时 UI 警告但不阻止。
8. **Lightbox 双通道**：有照片时单击缩略图=应用；缩略图放大镜按钮=大图预览；无照片时单击=大图预览（含"应用"按钮、←/→、ESC）。
9. **设置页**：顶栏齿轮 + `Ctrl+,` 打开对话框式面板；模块：导出默认值 / 文字与 Logo 默认值 / 外观与语言 / 隐私与元数据（GPS 默认关）/ 本地数据管理（逐项清空 + 存储占用统计）/ 关于与许可 / 桌面专有（保存方式可切、更新通道）。默认值影响新会话；存储 `fg-settings-v1`。
10. **字体补两款**：Great Vibes（签名体）+ Ma Shan Zheng（中文书法，GB2312 子集），OFL；引擎字体共 11 款。
11. **验收**：E2E 断言扩到 ≥30 项（新增：**无紫色扫描**、**徽章像素**、**自动对比度**、**Lightbox 交互**、**设置持久化**、130 套配额/双语名/游戏分类）；性能维持（启动 ≤2s、24MP 预览 ≤600ms/导出 ≤2s、60MP 预览 ≤1.5s/导出 ≤4s）。
12. **发布 v0.3.0**：Release 含 CLI/桌面/模板包/update.json/NSIS；Pages 验证。

### 任务分解（执行顺序）

- **T-A 修 Logo 链路**：引擎路径 bug 修复（`@builtin/brand/x` → `assets_dir/brand/x.png`）+ 单元测试像素断言；UI `ensureBrandAssets(slugs)` 按需注册；模板生成器徽章覆盖扩展。
- **T-B 配色替换**：web/styles.css + site/site.css + favicon + manifest 主题色；E2E 扫描无紫断言。
- **T-C 自动对比度**：引擎实现（文本层对比度修正 + `auto` 色 + 徽章 autoTint）+ 单测；UI 手选色警告。
- **T-D 照片与预览资产**：fetch 6 照片（Met/Cleveland/picsum + CREDITS）→ 分类映射；gen-samples 输出 samples(900)/thumbs(240)/previews(640) 三档 + web 镜像；Lightbox UI。
- **T-E 设置页**：面板 UI + 全部模块 + 持久化 + 桌面保存方式切换（system dialog / downloads）。
- **T-F 模板扩容 67 套**：gen-templates v2 分类/双语名/免责字段；gen-game-templates.mjs（6×3）；gen-frame-assets.mjs（手持/机身/胶片齿孔/节庆略/系列徽章/游戏字标）；新字体下载+子集；全部校验+样张+缩略图；配额断言 ≥130。
- **T-G UI 补齐**：游戏分类 chip、系列徽章开关、Lightbox、品牌面板扩展、模板名双语、模板放大预览 hover。
- **T-H 门禁**：cargo test/clippy/四 target/wasm smoke/E2E ≥30 断言/性能；黄金基线仅在语义变化时重生成（注明）。
- **T-I 发布**：v0.3.0 bump → push → CI → tag → Release → Pages 验证。
- **T-J 收尾**：桌面重启；PRD Discoveries + 本文件状态；报告截图归档 `docs/reports/v0.3.0/`。

### 红线补充

- 游戏模板**不得随包官方素材**（Logo/立绘/图标），只允许原创字标与用户上传；模板 meta 须含"非官方"声明。
- 色彩禁用清单：`#a06bff #8b5cf6 #7c3aed #9b5cff` 及任何紫色系；E2E 扫描强制。



> 结果存档：**23/23 E2E 门禁通过**（`tools/e2e-audit.mjs`），报告与截图在 `docs/reports/v0.2.0/`。
> 交付：固定视口编辑器（缩放/平移/翻转）、NASA 公有领域演示图重渲染缩略图与样张、
> 18 品牌 Logo（Simple Icons CC0 + 自绘字标）、9 款 OFL 字体 + 上传、画布比例/背景面板、
> EXIF 行编辑器 + 保存/导入 .fgt、批量导出、导出预设（不裁切）、整套微动画（View Transitions +
> 骨架屏 + `prefers-reduced-motion`）、引擎错误码双语、HEIC 明确文案。
> 关键实测：画布覆盖率 87.1%、页面零滚动、引擎就绪 ~0.5s、24MP 预览 186–582ms、拼图 0.9–1.7s。
> 排障记录：CDP 注入必须用绝对路径（相对路径触发 `NotReadableError`）；品牌图标在 Web/WASM
> 端因无文件系统而留白属预期（UI 后续可直接 register_asset 注入）。

<details><summary>v0.2.0 历史任务清单（已完成，23/23 E2E 通过，见 PRD Discoveries）</summary>

### 用户确认的 20 项决策（全部已 grill）

1. **演示素材**：4 张 CC0 真实照片（横/竖/方/夜景）入仓；缩略图统一用横构图渲染；官网样张横竖轮换；`docs/CREDITS.md` 记录来源与许可。
2. **品牌 Logo**：Simple Icons（CC0-1.0）下载 + Node 端 rasterize 为 PNG；模板内 Logo 位 + 水印行前置图标 + 镜头识别映射 + 自定义上传 Logo + 全局开关，默认开。
3. **Logo 缺失行为**：无匹配留白，不显示通用图标（不假装）。
4. **布局**：固定视口双栏（左栏独立滚动 + 操作按钮常驻可见 + 画布 contain 自适应）；滚轮缩放/双击复位/拖拽平移；水平/垂直翻转。
5. **选择器**：两档可切（紧凑 2 列 / 大图 1 列）；统一 3:2 画布对齐；分类 chips + 搜索；**当前选中模板永远可见**（修复"选 classic 渲染出 shell"的状态不可见坑）。
6. **比例与背景**：比例 1:1 / 4:3 / 3:2 / 16:9 / 9:16 / 原图；背景 模糊/纯色（取色器）/图片/无。
7. **字体**：内置 9 款（中文：思源黑体/思源宋体 3500 常用字子集；英文：Inter/Playfair Display/Bebas Neue/Oswald/Cormorant Garamond/Space Grotesk + 现有 JetBrains Mono；UI 现有 Host Grotesk/DM Sans）+ 本地上传（IndexedDB 持久化）+ 字体选择器（引擎 overrides）。
8. **批量增强**：统一面板应用全部（模板/比例/背景/微调/字体/Logo 开关），每张各自读 EXIF。
9. **导出预设**：原图/6K/4K/2K/自定义长边，**不裁切**（保持比例，最长边限制）。
10. **EXIF 编辑器 + 保存模板一体**：编辑当前模板文字行（字段插入/删除/拖排序/自定义文字/实时预览）；保存为 .fgt（Web 下载 + IndexedDB 保存；桌面系统保存对话框）。
11. **微动画全套**：缩略图懒加载渐显+悬停、切换过渡（View Transitions API）、主题过渡、渲染骨架/淡入、微交互（按钮/toast/进度）、首屏骨架、尊重 `prefers-reduced-motion`。动效契约 120/180/240/520ms + `cubic-bezier(0.16,1,0.3,1)`。
12. **E2E 门禁固化**：`tools/e2e-audit.mjs`（CDP 真机全旅程 + 布局指标断言 + 性能阈值 + 截图归档），发布前必跑。
13. **桌面落盘**：系统保存对话框（Tauri dialog invoke + 自定义 `save_file` command；`withGlobalTauri: true`），Web 端浏览器下载。
14. **导出命名**：`原名-模板名.jpg`；批量重名自动加序号防覆盖。
15. **HEIC**：文案修正（引擎不支持时明确提示"HEIC 暂不支持，见路线图"，不静默失败）。
16. **错误文案双语**：引擎 Error 增加 `code()`；wasm 以 JSON `{code,message}` 抛出；UI 按 code 本地化。
17. **版本**：v0.2.0，Release 含 NSIS。
18. **排除项（本次不做）**：日历、Colorwalk、Live Photo、云同步（永不做）、HEIC 解码、Android/鸿蒙客户端。
19. **布局验收硬指标**：1440×900 下画布覆盖率 ≥85%、成品图完整可见（页面不滚动）、操作按钮首屏可见。
20. **性能验收**：引擎就绪 ≤2s；24MP 预览 ≤600ms / 导出 ≤2s；60MP 预览 ≤1.5s / 导出 ≤4s（本机基准，实测归档）。

### 任务分解（执行顺序）

- **T-A 资产**：CC0 照片 4 张 + CREDITS；Simple Icons 品牌 PNG（gen-brand-assets.mjs，@resvg/resvg-js，devDependency）；9 款字体下载 + 中文子集（fonttools，缺失则 pip 安装）；`templates/assets/fonts/fonts.json` 清单（family/file/license）；OFL/许可文件齐全。
- **T-B 引擎**：图片层渲染（asset map/内置 brand/PNG 解码/尺寸/锚点/透明度）；`attach_to` 文本行前置图标；asset 路径表达式（`{exif.brand_slug}`/`{exif.lens_slug}`）与沙箱校验；`brand_slug`/`lens_slug` 映射（make/lens 前缀→slug，可数据文件覆盖）；`TemplateOverrides` 扩展（aspect/background/background_color/flip/font_family/show_logo）；比例扩画布 + 背景填充（模糊/纯色/图片）；翻转；字体 override；`Error::code()`；回归测试（图片层像素、attach 位置、比例尺寸、翻转、slug 映射、错误码）。
- **T-C WASM**：新 API（assets 数组、字体注册/懒加载、override JSON 全字段、错误 code JSON）。
- **T-D 生成器**：模板生成器为 frame-shell/technical/minimal 增加品牌徽章层（种子模板保持不变以稳基线）；gen-samples 用 CC0 横图 + 3:2 统一缩略图；官网样张 4 图轮换；layout-thumbs 保持。
- **T-E Web UI（重写）**：固定视口布局 + 缩放/平移/翻转；双档选择器；选中可见性；画布面板（比例/背景/翻转）；字体选择器 + 上传；Logo 面板（开关/按 EXIF 覆盖/上传）；批量面板 + 进度；导出预设；EXIF 编辑器 + 保存模板（store-only zip 写/读，自实现 CRC32）；错误码本地化；微动画全套；H4 更新检查保留。
- **T-F 桌面**：withGlobalTauri + `save_file` command + dialog invoke；重建；CDP 验证".
- **T-G 工具**：`tools/e2e-audit.mjs`（含断言）；`tools/make-perf-photos.ps1` 保留；serve.mjs 别名扩展（brand/fonts）。
- **T-H 门禁**：test/clippy/四 target/wasm smoke/E2E/性能；黄金基线仅在默认渲染变化时重生成（注明）。
- **T-I 发布**：v0.2.0 bump → push → CI 绿 → tag → Release（CLI/桌面/模板包/update.json/NSIS）→ Pages 验证（新缩略图/品牌素材/双语/双主题）。
- **T-J 收尾**：桌面重启交用户；PRD Discoveries + 本契约状态更新；E2E 截图与性能数字归档到 `docs/reports/v0.2.0/`。

</details>

### 验收总门（全部满足才算完）

1. E2E 门禁全绿（含 19 项布局硬指标 + 20 项性能指标 + 全旅程无死路）。
2. 63 模板缩略图肉眼可区分（相邻同分类像素差异 >3%，自动断言）。
3. 品牌 Logo：Sony/Nikon/Canon/Fujifilm 等 ≥8 品牌可用，无匹配留白，开关生效。
4. 双主题 + 双语 + 微动画全覆盖，reduced-motion 生效。
5. 本地与云端 CI 全绿；v0.2.0 Release 含 NSIS；Pages 在线可用。
6. PRD 与本文件同步；E2E 报告与性能实测归档。
