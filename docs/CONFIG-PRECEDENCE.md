# 配置优先级（night8b P2）

FrameGeist 的全局设置只有**一个**解析入口：`framegeist_core::config::Config::load`
（crates/framegeist-core/src/config.rs）。四层从高到低：

| 优先级 | 层 | 载体 | 说明 |
|---|---|---|---|
| 1（最高） | CLI 参数 | `--assets-dir` / `--keep-gps` / `--legacy-text-renderer` | 未传的 flag 视为「该层未设置」，不会遮蔽更低层 |
| 2 | 环境变量 | `FRAMEGEIST_ASSETS_DIR` / `FRAMEGEIST_KEEP_GPS` / `FRAMEGEIST_LEGACY_TEXT_RENDERER` | 布尔接受 `1/true/yes/on`、`0/false/no/off`（大小写不敏感） |
| 3 | 配置文件 | `framegeist.json`（可用 `FRAMEGEIST_CONFIG` 改路径） | JSON 对象，键：`assets_dir`、`keep_gps`、`legacy_text_renderer` |
| 4（最低） | 内置默认 | `Config::builtin()` | `assets_dir="templates/assets"`，其余 `false` |

**规则**：每个字段取设置它的最高层；某层没设置（或值非法）时自动落到下一层。

## 非法值回落策略

| 情形 | 行为 |
|---|---|
| 环境变量值非法（如 `FRAMEGEIST_KEEP_GPS=banana`） | 该字段视为未设置，落到下一层；stderr 打 `config warning:` |
| 配置文件字段值非法 / 类型不对 | 同上（字段视为未设置 + warning） |
| 配置文件含未知键 | warning（防「写了但永远没人读」的漂移），其余键照常生效 |
| 配置文件 JSON 语法错误 | **硬错误**：用户手写的文件坏了必须大声失败，绝不静默忽略 |
| 配置文件存在但读取失败（权限/IO） | **硬错误**：`Config::load` 返回 `Err("cannot read config file …")`，不 panic；调用方决定降级或退出 |
| 配置文件不存在 | 正常，等于该层未设置 |
| `FRAMEGEIST_CONFIG` 指向不存在路径 | 正常，等于该层未设置 |

## 示例

```bash
# 环境变量层
set FRAMEGEIST_KEEP_GPS=1
# 配置文件层（framegeist.json）
{ "assets_dir": "D:/my-assets", "keep_gps": false }
```

上例中 `assets_dir` 来自配置文件，`keep_gps` 来自环境变量（环境变量层更高）；
`--keep-gps` 在命令行上再传一次则最终为 true（CLI 最高）。

注意：`--keep-gps` / `--legacy-text-renderer` 是正向开关，命令行上**不传**
表示「未设置」而非「强制关闭」，此时环境变量/配置文件仍然生效。要显式覆盖
更低层的 `true` 需要新增负向 flag（如 `--no-keep-gps`），目前未提供。

## 测试

解析逻辑全部走纯函数 `Config::resolve(&[&cli, &env, &file])`（注入式读取，
测试不碰真实进程环境变量）：
- 单测：`cargo test -p framegeist-core --offline --lib config`
- 真机冒烟：见 `docs/testing.md` 与 night8b P2 报告。

`framegeist-desktop` / `framegeist-wasm` 目前没有环境变量或配置文件读取路径
（desktop 仅读 `USERPROFILE` 定位 Downloads，wasm 全部参数来自 JS 调用），
因此无需接线；今后任何客户端要读全局配置，必须经由本模块，不得自建解析。
