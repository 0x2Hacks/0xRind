# 用户问答：工具等待由协议闭合

English | [简体中文](user-questions.md)

ask_user_question 没有自己读终端。ToolCallProcessor 把问题变成事件，ExecutionCoordinator 保存等待中的答复，Surface 通过协议把用户答案送回来。

~~~mermaid
sequenceDiagram
    participant M as 模型
    participant P as ToolCallProcessor
    participant E as ExecutionCoordinator
    participant S as Surface
    M->>P: ask_user_question
    P->>P: 校验问题与选项
    P-->>S: user_question_requested
    P->>E: 等待 responder
    S->>E: rind/user-question/respond
    E-->>P: 用户答案
    P-->>M: 持久化后的 tool 结果
~~~

每次调用传入 `questions`（1 到 4 题），每题包含非空 `question`、可选短标题 `header`、可选多选标记 `multiple` 以及可选 `options`（由 `label` 和 `description` 组成；有推荐项时放在首项并以“ (Recommended)”结尾，各端 UI 自动提炼为推荐徽标，无客观优劣的偏好题不强制要求推荐标记）。用户始终可自由输入；各端通过协议回传与题目对齐的 `answers: string[][]`，并绑定 `session_id` 与 `tool_call_id`，不能把旧会话的问题误答到新工具调用上。

schema 里只有题目本身，用户做决策所需的信息因此放在题目旁边。系统提示与工具描述用四条纪律约束模型：只问必须由用户拍板的决策（方向、预算、风险、不可逆变更、偏好），技术微决策自己定；调用前的正文最后给出一段纯文本的紧凑待裁决摘要——决策目标、正反两面的关键证据而不是只报有利数字、各选项的成本与后果、首次出现的内部代号的人话定义；每条 `question` 保持为一句话的人话；默认一次只问一题，除非几题决定的是同一件事。摘要之所以承担主要信息，是因为聊天渠道和小终端里用户能看到的基本只有摘要和选项标签。澄清段落每次请求都会重建，prompts.ts 登记了以往内置提示词的指纹（包括 2026-11-11 至 2026-11-18 发出、部署版本直到 2026-12-06 仍在沿用的那一份），所以在措辞变更前打开的会话无需重建即可拿到新段落；未被识别的存量提示词则保留原措辞。

等待者属于活跃执行，取消会释放它；这样释放的问题记为已取消，而不是空答案。跳过问题会提交空 `answers: []` 而不中断本轮，并以显式的 `{skipped: true}` 结果完成（不再返回 UserQuestionEmptyAnswer 报错），模型可以据此重问或继续推进；CLI 中第一次 Esc 只进入待确认状态，3 秒内再按一次 Esc 才确认跳过（按其他任何键会取消待确认）。缺少 responder 时返回 UserQuestionUnsupported，不能假装已经得到确认。rind run 启动 Worker 时传 --no-user-question，Team 执行委派也关闭用户问答，让无人值守调用保持明确的交互边界。

## 等待需要稳定关联，也需要退出路径

一次问答用 session_id 与 tool_call_id 定位等待者：前端重连或切换会话后，仍必须答复原来的调用，不能只发一段没有来源的“同意”。ExecutionCoordinator 检查等待是否还存在，再解除工具等待；已取消的旧问题不能恢复为新的授权。

问答工具的普通 handler 本身只返回 Unsupported，真正的交互由运行时处理器与 responder 接合。这使执行内核不需要知道用户在终端输入、点 Desktop 选项还是从消息渠道回复数字。无交互环境在装配时关闭能力，而不是执行到一半才尝试读取 stdin；此时系统提示里也不会再介绍这个工具。

代码入口：[问答声明](../../../runtime/src/infrastructure/tools/control-tools.ts)、[问答处理](../../../runtime/src/application/tool-processor.ts)、[等待者管理](../../../runtime/src/server/execution.ts)。验证：[处理器测试](../../../runtime/test/context-and-turn.test.js)、[one-shot 测试](../../../frontend-cli/test/one-shot.test.js)。

[返回系列地图](../README.zh-CN.md)
