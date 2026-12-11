# v1.6.0 发布记录（已发布 v1.6.0）

日期：2026-10-22（开发记录）；2026-12-11（B4 发布门禁与 tag）
状态：**已发布（annotated tag v1.6.0，2026-12-11）**。三处版本号均为 1.6.0；本文件记录 v1.6.0 的规划内改动、验证证据与仍待处理事项。

## 0. 摘要

本轮把 v1.5.0 之后积压的 backlog 逐项复核并按优先级落地：

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 角标资产整体规范化 | ✅ 完成 | 36 枚 series/game 主图 `canvas == ink`，33 个模板层重算 `size.height` + `minHeight` |
| lockup 官方素材重渲 | ⏸ 不做 | 官方素材许可明确禁止随包分发，而 lockup 随 `web/` 分发 |
| samyang / yongnuo 镜头字标 | ✅ 复核完成 | 资产与模板引用均已存在 |
| Voigtländer 书法体字符子集 | ✅ 复核完成 | `_subset-chars.txt` 已含 ä/ö/ü/ß |
| 剩余官方点缀色（11 枚系列） | ⏸ blocked（2026-12-11 复核 0/11） | 无官方素材，`recolour-with-accent = 0`；详见 §12.3.1 |
| EXIF `lens_series` 动态模板 | ✅ 完成（修复 RF-L 映射） | 动态模板早已存在，真实 bug 是 RF-L 指向已删除资产 |
| 竞品提案 P4 / P6 / P7 / P8 | ✅ 完成 | 模板收藏集合 / 留白可视化 / 粘贴落点导入 / 对比原图 |
| 竞品提案 P5 品牌包 | ✅ 完成（2026-12-11） | 宿主侧解析：导出预设 + 模板可选引用 + 会话激活；Logo 存 IndexedDB；引擎零改动（详见 §12.1.1） |
| Windows 页面文件 | ✅ 无需改动 | 已系统托管，8942 MB，峰值 458 MB |
| GitHub Pages 线上内容 | ⏸ 外部 | 服务端问题，继续观察 |

## 1. 角标资产规范化（series + game）

问题：series/game PNG 画布保留大量透明留白，模板却统一用 `size.height = 0.06`。引擎按画布高缩放、按画布纵横比推宽，因此「角标高度」并不等于可见墨迹高度；v1.4.0 记录过该决策但刻意未做。

做法：

- `tools/gen-brand-assets.mjs` 新增纯 zlib PNG 解码/编码、`pngInkBox` / `pngCrop`，series/game 走 `renderTightWordmark`：SVG viewBox 收到墨迹盒后重渲，输出画布即墨迹盒（pad ≤ 1px）。
- nikon-s 保留官方 S-Line 素材：对四个官方变体求 alpha ≥ 128 的共同墨盒，无损裁切、不重着色、不放大，thumb 由同一 SVG 盒渲染；不改 `import-brand-inbox.mjs`。
- 36 枚主图全部紧画布；示例尺寸：sony-gm 995×512、genshin 3544×512、wwmeet 2518×512、nikon-s 511×111、canon-l 268×512、zeiss-batis 1882×512。
- 30 个静态角标层 + 3 个动态 `{exif.lens_series}` 层：`size.height = 旧 size × 旧墨迹高 / 512`，并写入同值 `minHeight`。原因：`render.rs` 的徽标下限是 `min_h = (min_height.unwrap_or(0.06) × photo_h).max(18)`，不写 `minHeight` 会被默认 0.06 顶回旧尺寸。
- 可见墨迹高度保持不变；小预览仍受 18 px 绝对下限保护，导出（大图）不受影响。
- 动态层取值：`camera-series-emblem-07` 0.078 → 0.024223；`colorwalk-round-card-01` / `phone-dual-optics-01` 0.06 → 0.018633。
- 门禁 `tools/check-brand-colors.mjs` 277 → **373**：新增 tight-canvas（pad ≤ 1px）、同一 slug 各面（base/-light/-mono/-accent）几何完全一致、96px thumb 同盒、`templates/assets` → `web/` 字节镜像。
- 清理：删除 4 枚 v1.1.0 已移除的 `canon-rf-l` 孤儿 thumb（templates + web 各 2 枚）。

## 2. RF-L 镜头系列映射修复

`crates/framegeist-core/src/brand.rs` 对 Canon RF L 镜头返回 `canon-rf-l`，但该资产在 v1.1.0 已按裁决删除（只保留 `canon-l`）。后果：Web 端按 `{exif.lens_series}` 预取 404，动态模板徽章静默缺失。

修复：删除 `canon-rf-l` 分支，RF L 落到 `canon-l`；`lens_series_resolves` 改为表驱动，覆盖 GM/G、Canon RF/EF L、Nikon S、Sigma Art/DG DN、Fuji XF、Hasselblad XCD、Leica APO、Zeiss Batis、Tamron SP，并断言 Plain 50mm / Summilux-SL / Voigtländer Nokton 返回 `None`。

新增 `crates/framegeist-core/tests/brand_series.rs`：12 个代表镜头 → series slug 必须存在 png 与 `-light`；`camera-series-emblem-07` 的动态层经 `eval_asset_path` 必须解析到真实文件。

## 3. 引擎几何：`layer_boxes` 新增 `zones`

只扩展 `layer_boxes_frame_json` 的返回结构（`{frame, boxes, zones}`），旧 `layer_boxes_json` 数组接口保持不变。

- `Zone { id, kind, x, y, w, h }`。
- `extend` 模式输出 `photo` + 上/左/右/下四条非零 whitespace 带；photo 矩形来自 `compute_geometry`，扩展方向按 `expand_to_aspect` 的实际行为居中：`ox = (cw - geo.width) / 2`、`oy = (ch - geo.height) / 2`。
- `overlay` / `cover` 只输出覆盖整帧的 `photo`。
- 示例（camera-series-emblem-07，无 override）：frame 1824×1824、photo (112,288,1600,1200)、top (0,0,1824,288)、left (0,288,112,1200)、right (1712,288,112,1200)、bottom (0,1488,1824,336)；16:9 左右带 821/822，9:16 上 997 / 下 1046（奇数像素按 1px 取整）。
- 新增 `crates/framegeist-core/tests/zones.rs` 5 项：四边 padding、单侧 padding、overlay/cover、aspect 扩展、渲染前后编码字节与 RGBA 完全一致。
- wasm 由 `node tools/wasm-build.mjs` 重建，5,108,512 B，sha256 `1F4066E2B9E68DCDFA0A8E6D786CEBA68958C9782A21783310C549A9F4AD954C`；三帧 smoke 哈希不变。

## 4. P4 模板收藏与集合

- 模板卡右上星标；分类栏新增「收藏」「我的集合」，空收藏/空集合不显示 chip（模板墙 tabs 基线仍为 27）。
- 集合是有序模板 id 列表，支持新建、重命名、删除、导入/导出 `.fgcoll`（`{format:"framegeist-collection", version:1, name, templates}`）。导入严格校验 format/version/name/templates 与模板 id：任一非法或本机不存在的 id 整单拒绝并提示明细，不静默丢模板；`.fgt` 导入链路未改动。
- 存储：`fg-tpl-fav-v1`、`fg-tpl-collections-v1`；只存模板引用，不复制模板。
- 入口：`web/index.html` 的 `#wallCollectionNew` / `#collectionImport` / `#collectionImportFile` / `#collectionBar` / 两个 dialog；`web/app.js` 的 helper、筛选、星标、集合 CRUD、导入与导出；`web/collection-file.js` 的共享导出/解析契约；`web/styles.css` 角标与集合栏。
- E2E 10 条集合主流程 + 聚焦导入往返 14 条：星标/取消、收藏筛选、新建集合、有序加入、集合筛选、导出 `.fgcoll`、重命名、删除、tabs 计数、204 卡片恢复；导入覆盖导出→删除→导入→再导出等价与 6 类拒绝路径。

## 5. P6 只读留白可视化

- 编辑器工具栏新增 `#layoutZonesBtn`（默认关，不持久化），`__fgEditor.setLayoutGuides(bool)` 驱动。
- `web/editor.js` 的 `drawLayoutGuides(r)` 在 `drawOverlay` 末尾绘制，容器为 `#canvasWrap > .layout-guides`（`position:absolute; inset:0; z-index:4; pointer-events:none`），用 `canvasToLocal` 映射引擎几何，不在前端重算。
- 半透明 whitespace 区、2px 虚线 photo 边界、1px 信息块拟合框；`layoutWarnings(info, zones, frame)` 纯函数检测「越界」与「压照片」，命中时显示角标 `#layoutWarn`，点击切到照片面板并展开信息块编辑。
- E2E 4 条：开关显示且 zone 数一致、真实模板几何 ≤2px 且无 warning、关闭清空、合成数据覆盖 outside/overlap。

## 6. P7 粘贴与落点导入

- `window paste` 取剪贴板图片，复用 `acceptFiles` 与既有 HEIC 管线，忽略表单聚焦。
- 画布外部拖入：`dragenter/dragover/dragleave/drop` 挂在 `#viewport`；`dataTransfer.types` 含 `Files` 才视为外部文件，悬停显示落点预览。
- 模板帧模式替换整张照片；自由拼贴模式按落点追加 `freeSpec.items`（z 递增、宽度 0.4、多文件偏移 0.04），保留按钮入口。
- E2E 3 条：paste 进正常管线、drop hover 显示预览、drop 后照片数与落点坐标匹配。

## 7. P8 对比原图

- 工具栏 `#compareBtn` 锁存；按住 `\` 临时显示；画布长按 500ms 显示（移动 > 8px 取消）。
- 叠加层复用已解码源图，按引擎 `photo` zone 对齐（`object-fit: cover`），并镜像画布 transform；没有 zones 时隐藏，避免 extend 模板整框错位。
- E2E 12 条：按钮/快捷键/长按的显示与恢复、源图全分辨率、photo zone 误差 ≤2px。

## 8. 验证结果

| 门禁 | 结果 |
| --- | --- |
| E2E（单实例 headless Edge 9241 + serve 8350） | **331/331 passed**，无页面异常（2026-12-05 复核） |
| perf | **4/4**：24MP 预览 144ms / 导出 566ms；60MP 预览 187ms / 导出 1401ms |
| i18n | **571/571**，0 failure |
| UTF-8 | 994 文件，0 broken |
| 品牌色契约 | **373/373** |
| 模板校验 | **204/204**（`--all` 渲染） |
| 视觉基线 | **408/408**（无需 `--update`，零漂移） |
| 字形覆盖 | 204 模板 / 279 对，0 missing |
| UI 对比度 / 照片唯一性 | all pass |
| Rust | `cargo fmt --all --check` / `clippy -D warnings` / `test --release` 全绿（2026-12-05 修复 103 处格式差异） |

## 9. 风险与遗留

- 角标 18px 绝对下限在小预览中仍会放大徽标；这是引擎既有保护，导出不受影响。
- zones 在奇数像素扩展时按 1px 取整（16:9 左 821 / 右 822）；P6/P8 的断言容差为 2px。
- P6 依赖模板无 `layoutWarnings`；2026-12-05 已用当前照片扫描全部 204 套内置模板：204/204 完成，0 warnings，0 missing；后续模板变更仍需重跑该扫描。
- P5 品牌包已落地（2026-12-11）：宿主侧解析，水印覆盖模板、`showLogo:false` 硬关 Logo、textDefaults 只填空；Logo 字节在 IndexedDB。限制与回滚见 §12.1.1。
- `.fgcoll` 导入对未知模板 id 整单拒绝（2026-12-11）：跨设备导入引用用户模板的集合时，需先在本机导入这些模板；`.fgt` 链路未改动。
- lockup 官方重渲不做：`brand-official-inbox/SOURCES.json` 的 legal 明确「禁止随包分发或商用」，而 lockup 属于 `web/` 分发内容。
- 版本与发布：三处版本号已同步为 1.6.0（`Cargo.toml` / `web/version.js` / `crates/framegeist-desktop/tauri.conf.json`），`Cargo.lock` 同步更新；2026-12-11 已打 annotated tag `v1.6.0` 并把 workflow-free 快照发布到远端 `main`。E2E/perf 未在 B4 复跑（本任务只跑无浏览器门禁），沿用 2026-12-05 的 331/331 与 perf 4/4 记录。

## 10. 2026-12-04 复核

- 工作树 367 项未提交改动（331 tracked + 36 untracked）按 v1.6.0 范围复核，无越界文件。
- `cargo clippy --workspace --all-targets -- -D warnings` exit 0（另修 4 处新 clippy：`framegeist-core/src/render.rs:587`、`framegeist-cli/src/batch.rs:264`、`framegeist-cli/tests/templates_all_valid.rs:114` 与 `:157`）。
- `cargo test --workspace --no-fail-fast` 全绿 exit 0；`template_orientation_matrix` 40 例全过（`portfolio-vertical-scroll-01` 日期行改为单独 `date('LOCAL', exif.datetime)`）。
- `.audit/EXECUTION_STATUS.md` T-003 已从 blocked 改为 validated。
- 版本号仍为 1.5.0，未打 tag；发布链未跑。P5 品牌包、lockup 官方素材、11 枚官方点缀色仍按上文保持延后/blocked。

## 11. 2026-12-05 复核与修复

- 全量门禁实测：`node tools/check-all-gates.mjs` **all gates green（exit 0）**；E2E **331/331**、perf **4/4**、i18n **571/571**、UTF-8 **994/0 broken**、模板 **204/204**、视觉 **408/408**、品牌色 **373/373**、字形 **279 对/0 missing**、clippy **exit 0**、cargo test **316 passed / 0 failed**。
- 修复 `cargo fmt --all -- --check` 的 103 处差异；此前因“不得改 crates/”的审核边界未修，本轮已格式化并复跑 clippy/test。
- 修复 `Config::load` 的生产路径 panic：配置文件存在但读取失败（权限/IO）时现在返回 `Err("cannot read config file …")`，并新增注入 IO 错误单测；`load_with` 的文件读取闭包改为 `std::io::Result<Option<Vec<u8>>>`。
- P4：集合加载按 `id` 去重；导出文件名过滤 Windows/macOS 非法字符并限制 120 字符；新增 `.fgcoll` 导出 E2E（下载名、payload、模板顺序）。
- E2E 稳定性：批量导出等待流水线排空；brand 测试使用真实 EXIF 照片并做全字节哈希；pass-through 强制 frame mode + 实时命中检查；drag 先 fit 并检查起点；calendar 等待新 render 落地。
- P6 全量抽查：用当前照片遍历 204 套内置模板的 boxes/zones/info-block，`layoutWarnings` 命中 0，缺失 0。
- 工作树 **368 项**未提交改动；HEAD 仍 `4c44477`，版本仍 1.5.0。P5、lockup、11 枚官方点缀色、GitHub Pages 仍为延后/阻塞项。

## 12. 外部阻塞项操作方案

以下事项本轮未自动执行，因为需要产品决策、官方素材或发布授权；步骤已固定，拿到输入即可落地。

### 12.1 P5 品牌包

先确认三件事：作用域（当前会话 / 模板 / 导出预设）、水印优先级（品牌包覆盖模板还是仅填空）、用户 Logo 存放（建议 IndexedDB，不塞 localStorage）。
落地文件：`web/app.js` 增加 `fg-brand-kits-v1` CRUD 与 `resolveBrandSlot()`；`web/index.html` / `styles.css` 增加设置面板；`docs/schema/template.schema.json` 增加 `brandKit`（`id/name/logo/watermark/textDefaults/exportPresetId`）；导出预设增加 `brandKitId` 引用；若模板要持久引用，需 engine/wasm 增加对应 override。测试：优先级矩阵单测 + “应用品牌包→导出”E2E + 旧数据迁移。估 2–3 人日。

#### 12.1.1 已落地（2026-12-11）

三个待决策项按推荐方案执行，未改 Rust / wasm（宿主解析，引擎零改动）：

| 决策 | 选择 | 理由 | 回滚方式 |
| --- | --- | --- | --- |
| 作用域 | 导出预设 + 模板可选引用 + 会话激活（`settings.activeBrandKit`） | 品牌包是本机资产（Logo 字节在 IndexedDB），跨设备无意义；引用限制在宿主层可完全不碰 `Template` 的 `deny_unknown_fields` 与 wasm ABI，避免版本兼容风险 | 去掉 `web/app.js` 中 `brandKitTemplate()` 的调用与设置面板 section；`fg-brand-kits-v1` 数据保留但不再读取 |
| 水印优先级 | 品牌包**覆盖**模板；`showLogo:false` 是 Logo 硬开关；`textDefaults` 只填空 | 品牌包是用户的统一签名，若被模板覆盖，多模板场景即失效；Logo 全局开关沿用 v0.3「关 = 全部徽标不显示」；textDefaults 是默认值而非强制值，避免一次套用改坏整套模板排版 | 调整 `web/brand-kit.js::resolveBrandSlot()` 的 `source` 判定（把 kit 分支放到模板分支之后） |
| 用户 Logo 存放 | IndexedDB `fg-assets-v1/assets`，key `brandkit:<id>`；localStorage 只存元数据与 `logo:true` | 数 MB 级 PNG 不能塞 localStorage（5 MB 配额 + 同步写卡顿）；复用既有 `idbPut/idbGet` 与 `@user/*` 资源注册链路 | 删除 IDB 的 `brandkit:*` 并把 `kit.logo` 置 false（「设置 → 清空资源」已覆盖） |

实现要点：

- `web/brand-kit.js`（新）：`fg-brand-kits-v1` 归一化与迁移（数组 / `{version,kits}` / 旧对象映射 / 非法 id 清洗）、`buildWatermarkContent()`（沙箱安全字面量与 `fmt()`，`{year}` 应用时替换）、`watermarkLayer()`、`resolveBrandSlot()`、`applyBrandKit()`（剥除 `brandKit`、替换徽标资源、覆盖水印层、幂等）、`chooseBrandKit()`（激活 > 模板引用 > 内嵌快照）。
- `web/app.js`：品牌包 CRUD、激活/删除、IndexedDB Logo 注册、`effectiveTemplateJson()` 渲染前应用、`loadOverrides()` 合并 textDefaults、导出预设 `brandKitId`、模板导入时把内嵌 `brandKit` 迁入本地库并只保留 id、`.fgt` 保存前烘焙（引擎可校验）。
- `web/index.html` / `web/styles.css`：设置面板「品牌包」：激活下拉、卡片列表、名称、Logo 上传/清除、水印开关/文字/位置/颜色、默认字体、关联导出预设、删除。颜色只用既有 token。
- `docs/schema/template.schema.json`：新增 `BrandKit` 定义（id/name/logo/watermark/textDefaults/exportPresetId）与根字段 `brandKit`；图片层 `asset` 补 `@user/`（与引擎 `validate_asset_path` 对齐）。
- `docs/TEMPLATE-SPEC.md` §4.8：模板侧引用契约与限制。
- 预设 ↔ 品牌包互引用 `skipPreset` / `skipBrandKit` 防环。

验证：

- `node --test web/tests/brand-kit.test.mjs`：**25/25**（优先级矩阵、迁移、沙箱表达式、幂等）。
- `node --test "web/tests/*.test.mjs"`：**59/59**。
- `FG_CDP_PORT=9241 node tools/e2e-brand-kit.mjs`：**32/32**。真实设置面板建包 + 上传 Logo → 应用 → 导出；像素证据：品牌包水印墨迹 1245 px、Logo 品红像素增量 4262 px，停用后水印 0 px；另覆盖旧数据迁移、预设互引、保存模板经引擎校验、模板内嵌引用导入。
- `node tools/check-i18n.mjs` **608/608, 0 failure**；`node tools/check-utf8.mjs` **1023 文件, 0 broken**；`node tools/check-ui-contrast.mjs` **all pass**。
- 本任务按要求未跑全量门禁 / 构建 / 其它浏览器测试（留给 B4 统一执行）。

限制与后续：

- 模板内嵌 `brandKit` 不随 `.fgt` 迁移 Logo 字节（设计如此）；导入时只迁移文本类字段，缺资源时按引擎规则留白。
- 品牌包 Logo 占用模板徽标槽位；若模板把徽标与 infoBlock 放同侧会发生重叠（`classic-watermark-single-row` 自身既有该问题，非 P5 引入）。要修需模板排版专项，不在本次范围。
- `fg-brand-kits-v1` 里被删除的品牌包不会清理已烘焙到用户模板中的 `@user/brand-kit/<id>` 图层引用；渲染时缺资源留白，不报错。

### 12.2 lockup 许可

当前 `web/lockup` 随包分发，而 `brand-official-inbox/SOURCES.json` 的 legal 禁止分发。三选一：① 拿到书面分发许可并记录到 SOURCES.json；② 发布包排除 `web/lockup`，回退到 `web/brand` 原创字标（需 44 品牌映射与视觉回归）；③ 仅本地构建，不公开发布。**在许可明确前不要发 Pages/Release。**

### 12.3 11 枚官方点缀色

缺 accent 的 slug：`canon-l`、`fujifilm-xf`、`hasselblad-xcd`、`leica-apo`、`sigma-apo`、`sigma-art`、`sigma-dgdn`、`sony-g`、`sony-gm`、`tamron-sp`、`zeiss-batis`。向权利方索取透明 PNG/SVG（base/light/accent 三面）与逐项分发许可；**落地步骤见 §12.3.1**，不要照抄旧链（素材路径、`PICKS` 登记与 `gen-brand-assets --only` 均已修正）。没有官方素材就保持 mono，不要自行编造官方色。2026-12-11 复核结论：**11 项仍为 0 可用官方素材**。

### 12.3.1 11 枚官方点缀色核实（2026-12-11）

**结论：0/11 有可用官方素材，全部保持 mono。** 本轮为只读核实 + 文档更新：未导入素材，未改 `templates/assets/series/`、`web/brand/index.json` 或任何工具代码。`node tools/check-brand-colors.mjs` 实测 **373/373，exit 0**。

#### 核实口径

- 本地对象：`brand-official-inbox/`（gitignored）、`SOURCES.json`、`web/brand/index.json`（manifest v5）、`templates/assets/series/` 与 `series/thumbs/`、`tools/import-brand-inbox.mjs`、`tools/gen-brand-assets.mjs`。
- 官方可获得性沿用 `docs/reports/v1.2.0/series-game-materials.md`（2026-10-01 对 11 个官网/官方渠道的逐项实测，含 403/404/JS 壳/仅产品照等状态）。本轮**没有重新抓官网**；只核实「本地是否已有可用素材、来源与许可字段是否完整、是否漏导入」。除非权利方交付新素材，v1.2.0 的结论仍有效。

#### inbox 与 SOURCES.json 现状

| 检查项 | 实测 |
| --- | --- |
| inbox 文件 | **73 个文件**（不含 `SOURCES.json`），**无 `series/` 子目录**；系列素材仅根目录 `nikon-s.svg` |
| SOURCES.json 覆盖 | 51 个文件有登记；**22 个未登记的备用/重复变体**（涉及 canon / epson / leica / phaseone / samsung / sirui / vivo / voigtlander 的 `-2/-3/-4` 等），无一是系列徽章 |
| `series` 段 | 仅 `nikon-s` 一条，`file/tier/sourceUrl/note/bytes` 齐全 |
| `seriesCoverage` | `requested=13`、`delivered=["nikon-s"]`、`notPublished=12`；其中 `canon-rf-l` 已在 v1.1.0 删除，**实际 active 缺口 = 11**，与本任务清单一致 |
| 11 个目标 slug 的登记 | **0 条**：`series` 下没有 `sony-gm/sony-g/canon-l/sigma-art/sigma-dgdn/sigma-apo/hasselblad-xcd/fujifilm-xf/zeiss-batis/leica-apo/tamron-sp` |
| 许可字段 | **无逐文件 `license`**。全库只有顶层 `legal` 一句「商标归各权利方所有；本目录仅本机参考用，已 .gitignore，禁止随包分发或商用」；导入后 `tools/brand-colors.json::officialAsset` 也只有 `file/sourceUrl/tier`，没有许可字段 |
| 母品牌图是否被误判为系列素材 | 否。已目视 `canon-4.png` / `canon-5.png`（Canon 母品牌字标）、`sigma.jpg`（SIGMA 母品牌字标），均非系列徽章；其中 canon-4/5 未登记，`sigma.jpg` 已登记为 `sigma` 品牌条目 |

结论：`SOURCES.json` 的**来源字段**（file/tier/sourceUrl/note）对已交付的 `nikon-s` 是完整的，但**许可字段不完整**（只有全局禁令，没有逐文件授权）；对 11 个缺口 slug 则连来源条目都没有。

#### 11 项缺口清单

现有资产统一是**原创排版 mono**：`<slug>.png`（黑）+ `<slug>-light.png`（白），manifest 均为 `official:false / color:null / 无 accent`；11 项都没有 `<slug>-mono.png` 或 `<slug>-accent.png`。因此缺的不是「再跑一次生成器」，而是**官方系列字标 + 官方 accent 依据 + 分发许可**。

| slug | 现有面 | manifest.accent | 官方取证结论（v1.2.0） | 缺什么 |
| --- | --- | --- | --- | --- |
| `sony-gm` | base + light | 无 | sony.com 403，本机未取证 | G Master 官方字标 + 色值 |
| `sony-g` | base + light | 无 | 同上 | G 官方字标 + 色值 |
| `canon-l` | base + light | 无 | canon.com.cn 200，但镜头页无 L 徽标文件 | L 标官方素材；仓库只有母品牌红 `#C8102E` |
| `sigma-art` | base + light | 无 | ART 为 HTML 文字排印，无独立图形 | 官方字标/版式 + 色值 |
| `sigma-dgdn` | base + light | 无 | 同上 | 官方字标/版式 + 色值 |
| `sigma-apo` | base + light | 无 | 同上 | 官方字标/版式 + 色值 |
| `hasselblad-xcd` | base + light | 无 | XCD 页只有产品照片，无徽标 | XCD 官方字标 + 色值 |
| `fujifilm-xf` | base + light | 无 | fujifilm-x.com 403 Cloudflare | XF 官方字标 + 色值 |
| `zeiss-batis` | base + light | 无 | Zeiss 相机镜头路径 404，未定位 Batis 页 | BATIS 官方字标 + 色值 |
| `leica-apo` | base + light | 无 | leica-camera.com 可达，但无 APO 徽标文件 | APO 官方字标 + 色值 |
| `tamron-sp` | base + light | 无 | tamron `sprite.svg` 81 个 symbol 中无 SP | SP 官方字标 + 色值 |

补充：

- 「缺什么」中的色值必须是**系列标识自身的官方依据**（官方色声明、官方彩色素材或权利方书面确认）。`tools/brand-colors.json::originalColorOverride` 里的 canon `#C8102E`、leica `#E20713`、zeiss `#102EB3` 是**母品牌色**，v1.2.0 §5.3 明确标注「用作系列点缀色需用户确认」，本轮不采用。
- 11 项当前都由 `tools/gen-brand-assets.mjs` 的 `SERIES` 表用 OFL 字体排成原创字标，不是官方图形；`nikon-s` 是唯一例外（官方 S-Line + `#FFE100` accent 面）。

#### 决策

| 决策 | 选择 | 理由 | 回滚方式 |
| --- | --- | --- | --- |
| 11 枚 accent | **保持 mono，不导入、不套母品牌色** | 0/11 有官方系列素材；硬性要求「没有官方素材就保持 mono，不要自行编造官方色」。母品牌色只是近似，不是官方系列色；且 `SOURCES.json` 无逐文件许可，新增随包素材在许可明确前不能进 Release/Pages（与 §12.2 lockup 同一门槛） | 权利方交付后按下方步骤落地；若已改动，`git revert` 对应 commit 并重跑 `node tools/check-brand-colors.mjs`（应回到 373/373） |

#### 拿到素材后的落地步骤（修正 §12.3 的命令链）

落地时有三处与旧链/常见写法不符，照抄会失败或把 manifest 写坏：

1. 导入器读 **inbox 根目录** `path.join(INBOX, file)`（`tools/import-brand-inbox.mjs:310`），不是 `brand-official-inbox/series/<slug>/`。
2. 导入器只遍历 `PICKS` 的键（`Object.keys(PICKS)`）；只把文件放进 inbox 并写 `SOURCES.json` 不会导入，必须登记 `PICKS`。
3. 裸跑 `node tools/gen-brand-assets.mjs` 会把 `web/brand/index.json` 重写为 **v4**，丢掉 `officialAsset/sourceUrl/accent/accentAsset`；必须用 `--only <slug>`（`gen-brand-assets.mjs:682` 的 `if (!ONLY)` 才写 manifest）。

正确链路：

0. **许可与素材格式（前置，缺一不可）**
   - 取得权利方**书面分发许可**，写进 `SOURCES.json` 顶层 `legal` 与对应条目 `license/authorizedBy/date`；`SOURCES.json` 本身 gitignored，不能作为随包许可证据，需同步记录到 `docs/CREDITS.md`。
   - 透明单色 master 放 `brand-official-inbox/<slug>.svg`（或 `.png`）；`SOURCES.json` → `series.<slug>` 写 `[{file, tier, sourceUrl, note, bytes, license, accent?}]`。
   - 当前导入器只接受**一个 master**，`-mono`/`-light` 由它重着色生成（light 可用 `PICKS.light` 指定独立官方文件），`-accent` 只能是 base 的纯色替换。若官方 accent 是**独立图形**而非纯色替换，现行导入器不支持，需先扩展工具；不要硬套。
   - base 墨迹必须是单色（`monochromeShare ≥ 0.95`），否则 accent 会以 `skipped-not-monochrome(...)` 跳过。
   - master 必须是**透明背景**。`skipTints` 只在 `PICKS` 显式设置时才跳过不透明整幅徽章（`skipped-opaque-badge`）；新系列默认不设置，若不透明图会被当成整块墨迹重着色。

1. **登记导入器**（`tools/import-brand-inbox.mjs`）
   - `PICKS[slug] = { dir: "series", base: "original"|"black", light?: "<file>" }`。
   - `SERIES_ACCENT[slug] = "#RRGGBB"`，或运行时传 `--accent <slug>=#RRGGBB`。优先级：CLI > `SOURCES.json` 条目的 `accent` > `SERIES_ACCENT`。

2. **登记资产生成器**（`tools/gen-brand-assets.mjs`）
   - 在 `SERIES` 的对应条目加 `officialSeries: true`（保留 `text/font/weight/spacing` 作为回退）。
   - 该路径要求 `base/-light/-mono/-accent` **四个面同时存在**；缺一面会打印 `official faces missing` 并返回 false，不会覆盖旧图，也不会自动退回排版字标。

3. **先 dry run**
   - `node tools/import-brand-inbox.mjs --only <slug> --dry`
   - 看 `docs/reports/v1.1.0/brand-import-report.json` 的 `accentFace.method`：必须是 `recolour(...)`；`skipped-*` 说明素材不适合生成 accent 面。
   - ⚠️ `--dry` 也会写这份**已跟踪**报告；如果只是核实，跑完用 `git checkout -- docs/reports/v1.1.0/brand-import-report.json` 还原。

4. **导入 + 紧画布**
   - `node tools/import-brand-inbox.mjs --only <slug>`（用 CLI 色值时加 `--accent <slug>=#RRGGBB`）
   - `node tools/gen-brand-assets.mjs --only <slug>` —— **必须带 `--only`**。
   - 预期产物：`templates/assets/series/<slug>{,-light,-mono,-accent}.png` + `thumbs/` 同名 + `web/series/` 字节镜像；画布 = 墨迹盒（v1.6.0 tight-canvas，pad ≤ 1px）。

5. **门禁与画面**
   - `node tools/check-brand-colors.mjs`：应为 **373 + 新增面/契约条数**；每个已存在的 slug 新增 mono/accent 主图与 thumb（+4）及 3 条 accent 契约，通常 **+7**，以实际输出为准。
   - 人工看 `templates/assets/series/<slug>-accent.png`：纯色、几何与 base 逐像素一致；96px thumb 同盒。
   - `node tools/gen-samples.mjs` 重渲样片。若深底 `#101418` 上 accent 真的上屏，视觉基线会变化；此时才允许 `node tools/visual-regression.mjs --update`，并在报告中记录原因（禁止无理由 update）。
   - 本链路只改资产/manifest/工具，**不改 Rust，不需要重建 wasm**；只有引擎代码变更才重建。

6. **提交**
   - 建议拆两个 commit：① 工具/manifest/资产 + 门禁；② 样片/视觉基线（若像素变化）。提交前跑 `node tools/check-utf8.mjs`。

#### 本轮验证

- `node tools/check-brand-colors.mjs` → `brand color gate: 373/373 checks passed`，**exit 0**。
- 资产/manifest 逐项脚本核对：11 个 slug 均为 `base+light`、无 `mono/accent`；manifest 均为 `official:false / color:null / 无 accent`；`nikon-s` 为唯一有 `accentAsset` 的系列。
- 未执行 `import-brand-inbox.mjs`（无素材可导，且 `--dry` 会改写已跟踪报告）；未跑全量门禁/构建（按任务书只做只读核实与文档更新）。

### 12.4 GitHub Pages

`gh auth status` 已登录 `meihuaanying`，token 含 repo/workflow。但远端默认分支当前不含 `.github/workflows`（v1.5.0 发布时被有意跳过），因此 push `main` / tag 不会触发 CI、Pages 或自动发版；**不要**为了更新 Pages 手动 `gh workflow run pages.yml`（B4 明确禁止）。B4 的实际发布路径：推送到远端 `main` 的 tip 使用本地 HEAD 派生的 workflow-free 快照（树 = `git rev-parse HEAD^{tree}` 去掉 `.github/**`），annotated tag `v1.6.0` 指向同一快照。若将来恢复 workflow，需使用含 `workflow` scope 的 token 并单独决策，不要在发布提交里夹带 `.github/**`。Pages 线上内容仍按外部问题观察。

### 12.5 可选：`.fgcoll` 导入

已补齐（2026-12-11）：隐藏 file input + 解析 `format/version/name/templates` + 校验模板 id + 新建集合 + 往返 E2E。

#### 12.5.1 已落地

| 决策 | 选择 | 理由 | 回滚方式 |
| --- | --- | --- | --- |
| 格式边界 | 只接受 `.fgcoll` 扩展名，且 `format === "framegeist-collection"`、`version === 1` | 集合清单不是模板容器；扩展名 + format 双门禁使裸 JSON / `.fgt` 无法互相伪装 | 移除 `#collectionImport`/`#collectionImportFile` 及 `importCollectionFile()` 接线；已导入的集合是普通 `fg-tpl-collections-v1` 条目，可单独删除 |
| 校验粒度 | 任一非法或本机不存在的模板 id 拒绝整单，不做部分导入 | 集合只保存 id 引用；部分导入会静默丢模板，且用户难以发现。整单失败 + 明确列出缺失 id 可恢复（先导入模板再重试） | 同上；解析器 `parseCollectionText()` 可独立保留供其它入口使用 |
| 名称 | 必填，trim 后 1–60 字符；导入不自动改名、不合并同名集合 | 导出端本来就写 1–60 字符；改名会破坏“导入后再导出等价”的契约 | 放宽 `parseCollectionText()` 的 name 分支即可，不影响存储格式 |
| 重复 id | 去重但保留首次出现顺序 | 集合本身是有序集合；重复项不是不同模板，不属于“丢模板” | 删除 `seen` 去重逻辑 |
| 用户模板 | 允许引用本机 `state.userTemplates` 的 id；未知 id 整单拒绝 | 用户模板与内置模板在集合里同为引用；跨设备缺模板时明确报错优于静默少卡片 | 移除 `knownIds` 参数即退回仅格式校验（不推荐） |

实现要点：

- `web/collection-file.js`（新）：唯一导出器 `buildCollectionPayload()` + 严格解析器 `parseCollectionText(text, knownIds)`，DOM-free，返回 `{ok:true, collection, duplicates}` 或 `{ok:false, code, ...detail}`；错误码 `badJson/wrongFormat/unsupportedVersion/invalidName/invalidTemplates/invalidTemplateId/unknownTemplates`。
- `web/app.js`：`exportTemplateCollection()` 改用共享导出器；新增 `importCollectionFile()`（扩展名、256 KB 上限、`file.text()`、库 id 校验、`createTemplateCollection()`、切到「我的集合」并选中新集合）；所有失败路径走 error toast，不写 localStorage。
- `web/index.html`：`#collectionImport` 按钮 + 隐藏 `#collectionImportFile`（`accept=".fgcoll"`）。
- `web/i18n.js`：新增 13 个 `collections.import*` 键，zh/en 621/621 对齐。
- 模板 id 规则与 `.fgt` 导入器保持一致：`^[a-z0-9-]{1,64}$`，且必须存在于 `state.templates` / `state.userTemplates`。
- `.fgt` 导入（`importTemplateFile()`、`#fgtFile`、引擎 `validate_template`）零改动。

验证（本任务只跑相关单文件，未跑全量门禁）：

- `node --test web/tests/collection-file.test.mjs`：**19/19**（导出契约、合法解析、BOM、去重、往返、8 类拒绝）。
- `node tools/check-i18n.mjs`：**621/621，0 failure**。
- `node tools/check-utf8.mjs`：**1026 文件，0 broken**。
- `$env:FG_CDP_PORT=9241; node tools/e2e-collection-import.mjs`：**14/14**（真实隐藏 file input；导出→删除→导入→再导出 payload 完全相同；6 类拒绝路径均不改变集合数量/存储；页面无异常）。
- 截图：`target/fgcoll-shots/01-imported.png`、`02-rejected.png`（gitignored）。

限制与后续：

- 跨设备导入引用用户模板的集合时，若本机没有这些模板会整单拒绝；需先导入模板。若要支持“保留未知引用”，应新增显式确认步骤，而不是静默过滤。
- 集合名允许重名；如需“导入到已有集合/合并”是另一个产品决策，本轮不做。
- 未跑全量 E2E/视觉基线/perf：按任务书要求留给统一门禁。

## 13. B4 发布门禁与发布记录（2026-12-11）

- 工作树：B4 开始时 `git status --porcelain` 为空。相对远端基线 `db0e338` 的 381 个非 `.github` 路径差异均为 v1.6.0 规划内改动；远端独有 `LICENSE`（`6a35d60` 加入）已补回本地并单独提交，`canon-rf-l` 4 枚孤儿 thumb 属 v1.6.0 有意删除。
- 版本：`Cargo.toml` / `web/version.js` / `crates/framegeist-desktop/tauri.conf.json` 三处均为 `1.6.0`（`target/release/framegeist.exe --version` 输出 `framegeist 1.6.0`）；`cargo build --release --workspace` exit 0，`Cargo.lock` 四个 workspace crate 由 1.5.0 同步到 1.6.0。
- 全量门禁（`node tools/check-all-gates.mjs`，串行执行；为避免 CPU/内存峰值，未加 `--with-browser`，`CARGO_BUILD_JOBS=2`）：**all gates green，exit 0**。

  | 门禁 | 结果 | 耗时 |
  | --- | --- | --- |
  | utf8 | 1027 文件，0 broken | 0.2s |
  | i18n | 621/621，0 failure | 0.1s |
  | templates | 204 ok, 0 failed, 204 total | 78.3s |
  | brand-colors | 373/373 checks passed | 3.4s |
  | glyph-coverage | 204 模板 / 279 对，0 missing | 0.1s |
  | ui-contrast | all checks pass | 0.1s |
  | photo-uniqueness | all gates green | 44.8s |
  | fmt | exit 0 | 2.1s |
  | clippy | exit 0 | 29.7s |
  | test | 316 passed / 0 failed（36 个 test binary） | 1440.0s |
  | visual-regression | 408/408，零漂移，未 `--update` | 66.0s |

- E2E / perf 未在 B4 复跑：任务书只指定无浏览器门禁，且需避免额外浏览器实例与资源峰值；沿用 `docs/releases/v1.6.0.md` 记录的 2026-12-05 E2E **331/331**、perf **4/4**。
- 发布：annotated tag `v1.6.0`；远端 `main` 由 workflow-free 快照快进（`.github/**` 不随包）。未创建 GitHub Release、未触发 Pages、未运行 `gh workflow run`。
