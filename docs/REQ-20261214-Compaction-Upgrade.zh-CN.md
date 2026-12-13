# RindTest 压缩机制升级需求（2026-12-14）——中文伴生版

> 本文件为 `REQ-20261214-Compaction-Upgrade.md` 的 `.zh-CN.md` 伴生副本（原文即中文，内容保持一致）。

# RindTest 压缩机制升级需求（2026-12-14）

## 背景与目标
生产中大量 Team Lead 会话需要长期不换新会话连续运行（15–68 次压缩、窗口常顶到 180K–300K tokens）。当前 Rind 自动压缩存在 4 个核心短板：
1. 触发过晚（`DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_PERCENT = 90`，200K 窗要到 180K 才压），且压缩前不清理陈旧大体积 tool output；
2. 扁平摘要在反复压缩后易把“当前正本 vs 已作废件”压扁，引发串版本；
3. 压缩时一刀切折叠全部历史，缺少最近 K 轮原文尾窗保留，容易在排查中途失忆。

请仅在 **`/dfs/data/research/wesley/RindTest`** 实施以下 4 项精简、高可靠、向后兼容的优化（**严禁触碰 `/home/wesley/rind`，严禁 `git push`，严禁重启生产 daemon**）。

## 具体需求

### 1. 前置 Tool-Output Pruning（微压缩 / 软瘦身）
- 在 `runtime/src/application/context-manager.ts` 组装发给 LLM 的上下文消息视图时，增加轻量级 **Tool-Output Pruning**（默认开启，可配置）：
  - 当上下文估算超过软阈值（例如 contextWindow 的 **55%**）时，将**较早轮次**（例如最近 3 个 user/turn 边界之前）中超过体积阈值（例如 `> 2000` chars）的 `role: "tool"` 消息内容，在**发送给模型的请求视图中**折叠为结构化占位摘要：保留工具名、前 ~240 字符预览、原始字符数以及 `tool_call_id` / output path 提示；
  - **绝对不修改磁盘持久化的 `messages.jsonl` / `tool_calls.jsonl`**，只作用于构造给模型的请求上下文；
  - 对被保护的近期轮次（最近 3 轮）以及本身很短的 tool 输出保持原样，不破坏任何 `tool_call_id` 对应关系与 prompt cache 前缀稳定性（尽量按确定性边界折叠，避免每步抖动破坏 KV cache！）。

### 2. 自动压缩阈值前移（`90% → 75%`）
- 将 `DEFAULT_AUTO_COMPACT_TOKEN_LIMIT_PERCENT` 从 `90` 调整为 `75`（`200K` 窗约在 `150K` 触发自动压缩），同时保留显式配置覆盖能力与既有测试兼容（同步检查并更新仅硬编码 `90` 的默认常量断言）。

### 3. 结构化 `Active Truth & Superseded Artifacts` 分层防串版本
- 升级 `buildCompactPrompt`（`runtime/src/prompts.ts`）及 `CompactionHandoffBuilder`（`runtime/src/application/context-manager.ts`）：
  - 在压缩交接模板中增加明确的结构化段落 **`## Active Truth & Superseded Artifacts`**：
    - `ACTIVE`：当前生效的正本路径/版本/SHA、核心已确认结论、用户最新拍板红线；
    - `SUPERSEDED / DO NOT USE`：明确作废的文件、旧版本、已证伪假设，严禁后续再次引用；
  - 提示模型优先锚定盘上权威文件（`manifest` / `STATE.md` / 报告路径）而不是靠多轮摘要复述零散数字；
  - **完整保留现有段结构与解析兼容**（`User's original requests (verbatim)`、`Plan state`、`Managed task references` 等既有逻辑不得回归）。

### 4. 压缩尾窗保留（Tail-Window Preservation）
- 触发自动压缩（`auto`）时，在安全前提下保留**最近一小段完整对话尾窗**（例如最近 1–2 个完整 `user → assistant` 轮次，且总 token 上限封顶在 `min(20000, contextWindow * 0.12)` 以内），仅将更早的历史压缩进 handoff；
- **强安全不变量**：
  - 绝不切开任何 `assistant(tool_calls) ↔ tool(tool_call_id)` 配对；
  - 若当前处于单轮超长 `mid_turn` 或最新轮次本身超过尾窗上限，平滑退化为现有全量折叠，绝不报错、绝不产生孤儿 `tool` 消息；
  - 手动 `/compact` 或紧迫超窗恢复（overflow recovery）可按安全策略全量折叠，确保极限超窗时一定能腾出足够空间。

## 验收与交付要求
1. 仔细阅读 `runtime/src/application/context-manager.ts`、`runtime/src/prompts.ts`、`runtime/src/infrastructure/persistence/session-store.ts` 及现有压缩相关测试，确保设计极简、不破坏 KV cache 前缀稳定性、不破坏 `messages.jsonl` / `compactions.jsonl` 持久化格式；
2. 完成编码与 `dist/` 构建（`npm run build`），确保 0 stale `dist`；
3. 跑通现有全部相关测试，并新增单测完整覆盖：
   - Tool-output pruning（阈值触发、近期 3 轮保护、持久化零改动、前缀稳定性）；
   - 默认阈值 `75%` 与显式覆盖；
   - `Active Truth & Superseded Artifacts` 提示词与 fallback 输出；
   - Tail-window 保留（正常多轮保留尾窗、超大单轮/mid_turn 安全退化、绝无孤儿 tool_call/tool_result）；
4. 保持干净的 git commit（仅在 `RindTest` 当前分支 `optimize/session-quality-v0.0.1`），**不要 push，不要动 `/home/wesley/rind`**；完成后给出简明改动摘要与测试报告，等待我做独立复验。
