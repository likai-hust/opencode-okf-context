# dsh-plugin-okf-context

[English](./README.md) | 简体中文

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

一个 [DSH（DeepSeek Harness）](https://www.npmjs.com/package/@deepseek-ai/dsh) 插件，为 [OKF（开放知识格式，Open Knowledge Format）](https://github.com/GoogleCloudPlatform/knowledge-catalog) 知识包提供**渐进式披露**与**用完即卸**能力——让 AI agent 能读取整座知识库，却不会把上下文窗口撑爆。

它是 [`opencode-okf-context`](https://github.com/likai-hust/opencode-okf-context) 的 DSH 版：同样的 7 个工具、同样的 L0 清单、同样的卸载/去重/软提醒逻辑，从同一份源码构建（共享核心 + `src/dsh/` 里的薄适配层）。工作模型的深入说明见 opencode 版 README；本页只讲在 DSH 下运行需要知道的事。

> **它不是记忆插件。** 本插件是**知识访问**插件：读取*人工维护*的 OKF 知识包。它不记录对话、不自动生成记忆。

## 它如何工作

```
L0 清单（始终在系统提示里，上限 maxManifestChars — 约 1000 token）
   bundle 列表 + 每个 bundle 的索引（标题 + 描述，最多 maxIndexConcepts 条）+ 使用说明
        │ okf_list 下钻
L1 索引（按需，体积小）
   子目录索引，或超出清单上限的概念（"+N more"）
        │ okf_read 加载  /  okf_search 定位
L2 全文（按需，体积大，有生命周期）
   concept 的完整 markdown 进入上下文
        │ 经过 N 轮用户消息（默认 4）  ·  或  okf_unload
卸载：全文 → 占位符
   "[OKF] concept tables/customers auto-unloaded — ~700 chars freed.
    Summary retained: customers [BigQuery Table] — Customer master table…
    Call okf_read(id: \"tables/customers\", bundle: \"kb\") ONLY if you genuinely need the full text again."
```

| 机制                           | 发生了什么                                                                                                                              |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| **确定性卸载**                 | 已加载 concept 的 `okf_read` 输出，在足够轮次后或显式 `okf_unload` 时，被替换为紧凑占位符。无需调用 LLM。陈旧的检索结果同样老化。       |
| **去重（deduplication）**      | 同一个 concept 被读取两次时，只保留最新一次的全文；较早的读取折叠为"已去重"占位符。                                                      |
| **软提醒（soft nudge）**       | 当留存的 OKF 内容超过阈值，一行提醒会作为插件来源的上下文消息进入下一步。                                                                |

保护机制：最近的 `keepRecent` 次读取和 `protectedConcepts` glob 永不自动卸载；显式 `okf_unload` 优先级最高。

### 与 opencode 版的差异

opencode 允许插件在消息*发往 LLM 的途中*重写历史（什么都不落盘）。DSH 没有这样的纯出站钩子：模型看到的一切都必须在会话日志里。所以**卸载 = surface 遮挡（surface shadowing）**：

- 每个 agent 步骤开始前，共享的卸载逻辑在会话 surface 的一个视图上运行。对每条要释放的结果，插件**追加**一条新的 `tool/result` 事件，携带占位符和 `surfaceOp: { op: "replace", startSeq, endSeq }`——与 DSH 自带的压缩裁剪器同一套机制，由会话存储校验（替换只允许改 content）。
- **已有行一个字节都不改。** 原始的 `okf_read` 输出以全文长度留在会话日志里；只是从那一刻起模型看到的是占位符。
- 遮挡是**持久的**：`--session-id` 续接后依然生效，在存储的会话里可见（只追加的历史）。这是与 opencode 版"临时重写"在语义上的既定差异。
- 软提醒是一条带 `okf-context` 来源类型的已记录用户消息（DSH 要求模型可见内容必须落日志）；它不计入用户轮次。

## 工具一览

| 工具            | 参数                                                                                                     | 返回                                                                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `okf_list`      | `bundle?`、`path?`                                                                                       | 某个 bundle 或子目录的索引（仅标题 + 描述）                                                                                                      |
| `okf_read`      | `id` 或 `ids: [...]`、`bundle?`                                                                          | concept 的完整 markdown（单个，或作为整体加载的一批）+ 出/入引用元数据 + 提醒模型用完即卸的页脚                                 |
| `okf_search`    | `query`、`bundle?`、`maxResults?`                                                                        | 先搜元数据（标题/描述/标签），仅在没有命中时搜正文；返回精简引用 + 片段，从不返回全文                                            |
| `okf_write`     | `id`、`type?`、`title?`、`description?`、`tags?`、`body?`、`bundle?`、`mode?`                            | 创建 / 更新 / 删除 concept。`update`（默认）只改传入的字段；`delete` 删除文件、其 `index.md` 条目并记日志                         |
| `okf_validate`  | `id?` 或 `all: true`、`bundle?`                                                                          | 只读校验报告；每个问题附带一条可直接运行的 `okf_write(...)` 修复命令                                                                              |
| `okf_unload`    | `id?` 或 `all: true`、`bundle?`                                                                          | 标记 concept 立即卸载（下一步即被遮挡）                                                                                                          |
| `okf_refs`      | `id`、`bundle?`                                                                                          | concept 的引用图（谁链接它 + 它链接谁），仅元数据——不加载正文                                                                                     |

工具每次启动注册一次，按调用方 agent 的工作目录分发——每个目录一份配置 + bundle 缓存，与 opencode 2.x 版一致。

## 安装

**在 DSH 应用里：** 打开侧栏「插件」页 → 「添加插件」→ 输入包名 `dsh-plugin-okf-context` → 安装，然后「立即启用」。它装进你当前运行的 profile。

**用命令行**——把 bundle 加进 profile（转发为 profile 目录里的 `pnpm add`，并注册该 bundle）：

```bash
dsh plugin --profile <name> add dsh-plugin-okf-context
```

不用 npm、改用本地检出（「添加插件」对话框也接受本地目录）：

```bash
dsh plugin --profile <name> add /abs/path/to/opencode-okf-context/packages/dsh-plugin-okf-context
```

用 `debug: true` 验证（见下文）——每次工具调用和每次释放通道都会往 stderr 写一行：

```bash
dsh --profile <name> --json "okf_list the bundles" 2>&1 | grep dsh-plugin-okf-context
# [dsh-plugin-okf-context] okf_list -> 812 chars
```

> **兼容性：** `engines.dsh` 为 `>=0.3.0-rc.4 <0.5.0`——基于 DSH `0.3.0-rc.4` 构建，并在 `0.4.0-rc.1` 上实机验证（0.4.0 的类型映射迁移只影响类型，已编译插件继续可用）。`@deepseek-ai/*` 包是由 harness 提供的 peerDependency；Node ≥ 24.22.3。DSH 会在下载前检查该范围。插件通过 bundle 的 `cordis.patch.yml` 加载（仅一行，id 为 `okf-context`）；你加到 profile 自己 patch 文件里的行可以按这个 id 覆盖其配置。包名遵循社区的 `dsh-plugin-<名字>` 约定。

## 配置

分层（深度合并；后层覆盖前层）：`~/.agents/okf.jsonc`（跨 agent 共享层——一份文件同时配置 opencode、DSH、CLI）→ `$DSH_HOME/okf.jsonc`（默认 `~/.dsh/okf.jsonc`）→ `<项目>/.agents/okf.jsonc` → `<项目>/.dsh/okf.jsonc` → 插件行的 `config`。schema 与 opencode 版相同（[`okf.schema.json`](../../okf.schema.json)）。

```jsonc
// .dsh/okf.jsonc
{
  "enabled": true,
  "scan":   { "enabled": true, "maxDepth": 4 },
  "bundles": [{ "path": "docs/knowledge", "name": "project-kb" }],
  "remotes": [{ "url": "https://git.example.com/team/wiki-kb.git", "name": "team-wiki" }],
  // L0：内联索引，让模型第一轮就能拿任务里的领域名词匹配知识库——只有计数的清单
  // （inlineIndex: false）从来带不动模型去查库。按整行降级；所有 bundle 头先于任何索引行保留。
  "disclosure": { "injectManifest": true, "maxManifestChars": 4000, "inlineIndex": true, "maxIndexConcepts": 30 },
  "unload": {
    "afterTurns": 4,          // 经过 4 轮用户消息后卸载（为大上下文窗口调校）
    "keepRecent": 2,          // 最近 2 次读取永不自动卸载
    "placeholder": "description"
  },
  "nudge":   { "threshold": 25000, "frequency": 3, "force": "soft" },
  "write":   { "enabled": true, "updateIndex": true, "appendLog": true },
  "protectedConcepts": ["tables/*"],
  "debug": false
}
```

bundle 的发现方式与 opencode 下相同：自动扫描工作目录（带 `okf_version` 的 `index.md`，或 `index.md`/`log.md` 加带 type 的 concept）以及显式声明的 `bundles` 路径。**远程知识源**（`remotes`，git）会克隆到共享缓存（`~/.cache/opencode-okf/remotes/…`，可用 `$OKF_REMOTE_CACHE` 覆盖），并且**只读**：`okf_write` 会拒绝，因为下一次 sync 会覆盖本地修改。鉴权 token 从环境变量读取（`"auth": "env:VARNAME"`），绝不写进 okf.jsonc。

### 调试

`"debug": true` 时，插件每次工具调用、每次释放通道各往 stderr 写一行（绝不给模型看）：

```
[dsh-plugin-okf-context] okf_read -> 700 chars
[dsh-plugin-okf-context] deduped=0 unloaded=1 nudged=false shadowed=1 freed=361 chars
```

`shadowed=N` 是该步骤追加的替换事件数；`freed` 是它们从模型视图里移除的字符数。

## 开发

本包位于 `opencode-okf-context` 单仓库内（`packages/dsh-plugin-okf-context`，源码在 `src/dsh/`）：

```bash
bun install
bun run build:dsh                      # tsup -> packages/dsh-plugin-okf-context/lib/index.js
bun test tests/dsh.test.ts             # 适配层测试（surface fold、工具一致性、远程库写守卫）
bunx tsc --noEmit
```

真实端到端需要一个隔离的 `DSH_HOME`，以免碰到真实的 `~/.dsh`：

```bash
export DSH_HOME=$(mktemp -d) DSH_TELEMETRY_DISABLED=1
dsh plugin --profile headless add "$PWD/packages/dsh-plugin-okf-context"
cd <含 OKF bundle + .dsh/okf.jsonc 的项目>   # 例如 unload.afterTurns: 1、debug: true
dsh --profile headless --json "okf_read tables/orders in bundle kb"   # 记下 sessionId
dsh --profile headless --session-id <id> "…"                         # 下一轮：stderr 出现 shadowed=1
```

存储的日志（`$DSH_HOME/sessions/<cwd>/session-*/session.v4.jsonl.zstd`）里，原始 `tool/result` 行保持全文长度，后面跟着替换行（`surfaceOp.op === "replace"`）。

## 许可证

MIT
