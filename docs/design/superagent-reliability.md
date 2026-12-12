# Superagent 可靠性优化设计

## 设计边界

需求真源：[PRD](../prd/superagent-reliability.md)。R1–R3 与生命周期清理、对话工作台 UX 已实现；R4 仍只保留设计。沿用 Router/Worker、JSON 状态文件、Zod、现有 `ignore` 裁决与 Node.js 测试运行器。数据库和独立队列会扩大迁移与运维成本；只改提示词无法形成硬门禁，均不采用。

## 首批模块与契约

| 模块 | 改动 | 来源 |
|---|---|---|
| `server/engine.ts` | 投机派发硬拒绝；串行 IM 准入及重复早返回 | R1、R3 |
| `server/store.ts` | 异常加载拒绝；写入等待加载；去重记录裁剪 | R2、R3 |
| `index.server.ts` | 同步贡献入口先构造并加载 store；类型约束固定宿主契约 | R2 |
| `shared/model.ts` | `imReceipts` 默认空数组；不新增 RPC 返回字段 | R3 |
| `shared/chat-tabs.ts`、`client/chat-*.tsx` | 标签页自定义标题、消息重发和终态 attempt 历史展示 | UX 需求 |
| `server/engine.ts`、`server/workers.ts`、`shared/model.ts`、`shared/rpc.ts` | 同线程重发和保留旧 Worker 的全新 attempt | UX 需求 |
| `tests/lifecycle.test.mjs`、`tests/im-store.test.mjs`、`tests/chat-tabs.test.mjs` | 公共入口、失败、恢复和 UX 行为回归 | R1–R3、UX 需求 |

### 投机派发

模型动作是提议。`speculative: true` 且执行时设置关闭，写入 `ignore` 与固定原因，不创建 Ticket。开启时沿用现有并发上限。数组中的每个动作保持与裁决、待执行动作的索引对齐，避免拒绝一项影响同批其他项。

此门禁不等于完整主动授权：普通 `dispatch`、旁听策略和结构化授权仍属于后续 R4。

### 状态加载

`ENOENT` 是唯一允许空状态的读取结果。其他读取错误、JSON 解析失败和 Schema 失败抛出固定安全错误，错误类别不包含原始状态或解析异常详情。store 构造期间执行一次同步读取及校验，失败不产生可用实例；成功实例保留 `ready` Promise 接口供既有引擎消费者使用。

插件 server entry 保持同步，并使用 `PluginServerContribution` 类型约束。固定 SDK 0.20.3 要求入口同步返回 cleanup，异步的是 cleanup 的执行，不是贡献函数。store 构造失败先于引擎构建和其余注册，错误经同步加载通道传播；真实宿主错误展示未验收。无自创恢复界面，无自动修复。恢复操作：停止插件、备份原状态文件、由操作者修复文件及权限、重载插件；禁止通过删除状态文件掩盖故障。测试只操作隔离目录。

### 入站去重

新增状态字段：`imReceipts: { key: string; threadId: string; triggerId: string }[]`。旧状态默认 `[]`，版本仍为 1。`key` 为 SHA-256 摘要，不重复保存消息正文和原始身份字段。保留最近 2000 个引擎接收事件，不按日期重置，不随 Trigger/Thread 历史裁剪删除。

普通消息键输入为 `[channel, accountId ?? "", chatId, messageId]`。卡片的 `messageId` 可能是机器人卡片而非事件；键追加操作者和提交对象，区别普通文本与不同动作/答案。缺少或空白消息 ID 不去重。

IM `dispatch` 与 `dispatchFiltered` 共享一条引擎内串行链。查重位于引用解析、线程重开、命令执行和直通之前。重复返回原 `threadId/triggerId`、`directDelivered: false` 和重复说明；不重放动作。无新的公共返回字段。历史记录被裁剪不代表重复事件重新获得执行资格。

首次准入在同次 `store.update` 中写 Trigger 和 receipt。因为现有 store 在持久化前发布内存变更，入站写盘失败必须删除该次未确认的 Trigger/receipt，并恢复线程准入变更；不能让失败留下“已处理”凭据。失败传回调用者，串行链继续允许后续重投。

现有连接器 `SeenSet` 继续保留，避免不必要的连接器重构。它不提供持久性；引擎去重不保证附件只下载一次，也不修正连接器在引擎写盘前确认事件的既有窗口。

### 生命周期与对话工作台

插件贡献入口保持同步返回 cleanup；cleanup 返回幂等 Promise，并等待 MCP 启动竞态、IM 队列和 engine 完整停止。MCP 在 cleanup 开始后完成监听时立即关闭，防止重载遗留端口。

标签页继续使用 `open` 和 `last`，新增 `titles` 显示名映射。旧状态缺少该字段时按空对象读取；清空标题删除映射，Thread、Trigger、Ticket 和 IM 身份不变。

用户消息重发只接受无上下文、无权限请求的 UI manual trigger。服务端从原 Trigger 读取文本，在同一 Thread 新建 Trigger 并写入 `resendOf`；不复用 IM receipt，不删除原消息，重新按当前订阅状态路由。

终态 Ticket 才能重试。旧 Worker 归档但不删除，当前快照写入 `attemptHistory`，新 attempt 创建新的 Worker；旧回调不能更新新 attempt。首次 worktree attempt 保持原分支名，后续 attempt 追加 `-aN` 防止分支冲突。R4 的 `off / record-only / execute` 尚未实现。

## 后续设计方向（未批准实施）

| 需求 | 最小方向 | 前置证据 |
|---|---|---|
| R4 主动授权 | 结构化策略、来源准入、record-only 不创建 Worker；程序裁决动作 | 核对现有设置迁移、策略与人工授权范围 |
| R5 Agent 回复可靠性 | 扩展现有持久化发送记录，不另造第二个队列 | 核对宿主 send 幂等和重投语义 |
| R6 消费确认 | 按 Trigger × Worker 保存投递与消费状态，结束时收回未消费消息 | 确认固定 SDK 版本支持的 disposition/事件；没有依据不称已读 |
| R7 注意力管理 | 复用权限、问题、失败，构成统一待决视图；IM 摘要与详情分开 | 实际通知样本、逐页跨端 UI 验证 |
| R8 验收 | Ticket 生命周期之外保存证据、结论、确认者；闲置回收不代表验收 | 文档/代码/高风险任务的证据标准 |
| R9 原文保留 | 提示词使用摘要，原文和结果作为可引用记录保留 | 存储保留、敏感信息和归档预算 |
| R10 执行预算 | 普通 Worker 并发及无人介入轮数限制，耗尽暂停并说明 | 真实资源与任务链数据；不将单轮上限当总预算 |

后续不承诺性能百分比、不引入组织树或完整 DAG。首批验证和剩余限制见[计划](../plan/superagent-reliability.md)。
