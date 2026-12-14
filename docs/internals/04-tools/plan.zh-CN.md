# Plan：保存步骤状态，压缩时保住进度

English | [简体中文](plan.md)

计划是当前会话的控制状态。update_plan 每次提交完整列表，避免增删单个步骤时产生难以追踪的局部变更。

~~~mermaid
flowchart LR
    M["update_plan：完整有序列表"] --> V["normalize_plan"]
    V --> F[("会话 plan.json")]
    F --> S["build_plan_snapshot"]
    S --> H["压缩 handoff 附加计划快照"]
    M --> E["plan_updated / tool_result"]
    E --> UI["Surface 计划视图"]
~~~

每项包含 step 和 status；状态是 pending、in_progress、completed、cancelled（提示词建议一次保持单个焦点步骤为 in_progress，运行时校验允许多个 in_progress 以支持并行进度）。数组顺序就是显示与执行优先级；空列表清空计划。文件写入使用同目录临时文件和替换，要求会话已经持久化。

压缩时，CompactionService 读取当前 plan.json 的有界摘要并附到 handoff，因此模型不只依赖对话中很早以前的 update_plan 调用。计划描述“还要做什么”，不应承载事实研究笔记。

plan_updated 事件在 TurnRunner 解析模型调用时就会发出；它不能单独证明 plan.json 写入成功，最终要看 tool_result。这个区别也适用于 UI：声明准备更新和已提交更新是不同阶段。

## 当前轮次契约与闭环反馈

update_plan 严格用于当前轮次或其执行链中可直接执行的步骤。跨日期日程、未来的看门狗或提醒、以及等待用户或外部回复的事项都不属于 plan；它们应写进文字报告或磁盘台账。最终交付前，每个步骤都应标记为 completed 或 cancelled，或者用空列表清空计划。

工具结果返回闭环状态，而不是简单确认：空列表返回 `Plan cleared — ready to deliver.`；所有步骤进入终态时返回 `Plan updated (3/3 completed — ready to deliver).`；仍有未完成步骤时返回 `Plan updated (2/4 completed; remaining: 1 in_progress, 1 pending). Finish executable steps or cancel/clear deferred, cross-date, or user-waiting items before final delivery.`。因此模型在起草最终回复之前就能看到未完成计数。

Plan-Guard 只是兜底而非主要通道。在没有工具调用的采样轮次结束时，TurnRunner 每轮最多提醒一次，且仅当同一轮次有一次 update_plan 调用实际执行成功、plan.json 中仍有 pending 或 in_progress 步骤时才会触发。模型发起但被拒绝的调用（计划不合法、参数 JSON 被截断）不算更新，因此早先轮次遗留的 plan.json 永远不会触发守卫；resume 恢复执行的 pending 调用遵循同一规则。委派工作、待处理的 ask_user_question、任何未完成的 goal、运行中的 on_exit 任务，以及缺失或损坏的计划文件都会直接放行，不产生提醒。

## 同一个计划只有一份当前值

~~~json
{"plan":[{"step":"定位失败","status":"completed"},{"step":"修复并运行回归","status":"in_progress"}]}
~~~

这是 update_plan 的参数形状，不是 plan.json 的完整磁盘格式；磁盘文件还带 schema_version。下一次提交必须给出完整的新列表，旧步骤若不在列表中就不属于当前计划。写入时的 schema 与状态校验防止 UI 和模型各自猜测一套计划结构。

计划文件损坏时不能把它默认为“任务都完成了”。读取错误需要明确报告，压缩附加计划采用尽力读取；即使计划缺席，原始工具与消息事实仍可用于追溯，但新 handoff 不应虚构进度。

代码入口：[计划工具](../../../runtime/src/infrastructure/tools/control-tools.ts)、[计划存储](../../../runtime/src/infrastructure/persistence/session-store.ts)、[计划规范](../../../runtime/src/domain/models.ts)。验证：[计划工具](../../../runtime/test/tools.test.js)、[Plan-Guard 与闭环反馈](../../../runtime/test/plan-guard.test.js)、[会话隔离](../../../runtime/test/persistence.test.js)、[压缩摘要](../../../runtime/test/context-and-turn.test.js)。

[返回系列地图](../README.zh-CN.md)
