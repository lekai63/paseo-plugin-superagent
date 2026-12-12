# Superagent 可靠性首批实施计划

目标：[PRD R1–R3](../prd/superagent-reliability.md) 与已批准的对话工作台 UX。方案：[设计](../design/superagent-reliability.md)。技术栈：TypeScript、Zod、Node.js test runner、JSON 原子替换文件。用户已批准提交、推送和安装。

## 现场与编码预检

| 字段 | 证据 |
|---|---|
| 仓库/分支 | `paseo-plugin-superagent` / `fix/superagent-reliability` |
| 工作树 | `zcs/.worktrees/paseo-plugin-superagent-reliability` |
| 基线 | fetch 后 `origin/main@3ed201f`；原目录两篇未提交资料保持不变 |
| 当前路径 | `dispatch → intake → store.update → deliverDirect/scheduleEval`；`runEval → action loop → store.update → startTicket` |
| 目标与保护范围 | PRD 首批验收与保护范围；正常派发/审批/白名单不改 |
| 复用 | 现有 `ignore`、`SuperagentStateSchema`、临时目录测试和原子文件替换 |
| 产物预算 | 三份用户指定文档；引擎、存储、模型、server entry；三个既有测试文件（增加 server entry 初始化契约回归）；必要文档入口更新及两篇参考原文副本 |
| 不做 | 无新依赖、数据库、R4 主动策略实现、真实 IM/provider 验收；不删除旧 Worker、日志或工作区 |
| 验证 | 先红后绿的聚焦测试、全量 `npm test`、`npm run typecheck`、`npm run pack:check`、文档链接和 diff 检查、独立审查 |

状态：`PLAN_READY`。编码前完成工作树及看板登记；预检证据由本节与设计表共同提供。

## 执行顺序

| ID | 动作与文件 | 完成标准 | 状态 |
|---|---|---|---|
| T1 | 三类文档与入口；工作树/Topic/Canvas 登记 | 需求、设计、计划链接有效，原文件保留 | 已完成；链接与 Canvas ID 检查通过 |
| T2 | `tests/lifecycle.test.mjs`：关闭投机派发、混合裁决；`server/engine.ts` 最小门禁 | 新断言先失败，修复后开启/关闭/混合都通过 | 已完成；聚焦覆盖通过 |
| T3 | `tests/im-store.test.mjs`：损坏/结构/读取错误；`server/store.ts`、`index.server.ts`；`tests/state-events.test.mjs` 初始化契约 | 错误安全、原文件不变、加载失败禁止更新，入口无启动副作用 | 已完成；聚焦覆盖与 typecheck 通过 |
| T4 | 模型、存储和引擎的持久化入站去重；两份测试 | 并发/重启/裁剪/不同身份/无 ID/命令/卡片/失败重投通过 | 已完成；竞态红测后修复，聚焦覆盖通过 |
| T5 | 全量检查、独立审查、文档事实回填、资源清理 | 检查结果与未验证项均有证据，差异限本批 | 自动化与合成浏览器验证完成；等待独立审查 |

每个修复先修改行为测试，运行以下聚焦命令确认目标断言失败，再写最小实现，重跑确认通过。禁止删除范围内的失败断言。

```bash
node --import ./tests/register-typescript.mjs --test tests/im-store.test.mjs tests/lifecycle.test.mjs
npm run typecheck
npm test
npm run pack:check
git diff --check
```

失败处理：保留本轮日志，修复失败分支；发现范围外行为只记录。回退只撤销本任务改动，不清空状态、不丢弃原目录资料或其他工作区修改。不创建提交检查点。

## 后续路线

| 批次 | 范围 | 放行条件 |
|---|---|---|
| 后续 A | R4、R5：主动授权/只记录、Agent 结果发送记录 | 结构化策略与宿主发送语义设计批准 |
| 后续 B | R6、R7：消费确认与待决事项 | 宿主确认能力有证据，UI 方案批准 |
| 后续 C | R8：证据验收 | 各任务类型验收标准批准 |
| 候选 | R9、R10：原文档案与执行预算 | 数据保留与真实资源证据齐备 |

## 验证记录

基线：`npm test` 404 通过、0 失败。运行日志：`/home/fenghaolin/.cache/tmp/opencode/superagent-baseline-test.log`。依赖按锁文件使用 `npm ci --ignore-scripts --no-audit --no-fund`，未修改 manifest/lockfile。

R1/R2 红灯：新增两项行为测试均失败，原因分别是投机任务被转普通、非法状态没有拒绝。证据：`/home/fenghaolin/.cache/tmp/opencode/superagent-red-r1-r2.log`。首轮聚焦与类型检查通过后，独立审查发现 async entry 不符合固定 SDK 的同步返回 cleanup 契约。同步入口断言复现失败；测试未清理的临时监听随测试进程终止释放。已改为 store 构造同步校验、入口同步返回 cleanup，并增加 `PluginServerContribution` 类型约束。

R3 红灯：初版持久化去重在真实文件竞态中失败，失败入站的 receipt 被排队普通写带入状态文件。证据：`/home/fenghaolin/.cache/tmp/opencode/superagent-race-red.log`。修复：IM 入站使用独立深拷贝候选状态，持久化成功后才发布；普通更新保留旧的内存先发布语义。修复后 R3 聚焦 179 项通过，最终三组聚焦测试 181 项通过、0 失败。

最终验证（2026-12-12）：`npm test` 432/432 通过、0 失败、0 跳过；`tests/lifecycle.test.mjs` 178/178 通过；MCP/入口聚焦 16/16 通过；`npm run typecheck`、`npm run pack:check`、`git diff --check` 通过。客户端合成浏览器 runner 通过，Console、Page、Network 错误均为 0；截图在 `_sandbox/superagent-ux/`。日志：`/home/fenghaolin/.cache/tmp/opencode/ux-full-test2.log`、`ux-lifecycle2.log`、`ux-lifecycle-mcp.log`、`ux-typecheck-final.log`、`ux-pack-final.log`、`ux-browser-final.log`。未执行真实 IM/provider、真实宿主插件重载；不把合成宿主验证当作真实集成证据。

自动化与合成客户端验证已完成。真实 provider、IM 平台和真实 Paseo 宿主重载未验证；本批不执行真实 IM/provider 验收。R4 `off / record-only / execute` 只保留设计，未实现。
