---
title: "[READ] 2026-11-01 · 精读 DeepSeek Super-agent 设计文与原型：把「少占用人的注意力」改成 Agendum 规则 · Issue #99 · geekjourneyx/agendum"
url: "https://github.com/geekjourneyx/agendum/issues/99"
requestedUrl: "https://github.com/geekjourneyx/agendum/issues/99"
coverImage: "https://opengraph.githubassets.com/95cf2c7ecbd49f1b2cb5c366dab0e7f033f3a115969479cf6682d123973e83cb/geekjourneyx/agendum/issues/99"
siteName: "GitHub"
summary: "日期 2026-11-01 来源 AIHot | GitHub | Other 事件类型 READ 优先级 P1 进度状态 TODO 事件描述 DeepSeek Harness 团队发布设计文《Super-agent 设计探索：迈向更自主的 Agent 系统》（英文名 Exploring Super-agent Design: Towards a More Autonomous Agent System），并在 GitHub 开源研究原型 deepseek-ai/dsh..."
adapter: "generic"
capturedAt: "2026-12-11T15:27:17.953Z"
conversionMethod: "defuddle"
kind: "generic/article"
language: "en"
---

# [READ] 2026-11-01 · 精读 DeepSeek Super-agent 设计文与原型：把「少占用人的注意力」改成 Agendum 规则 · Issue #99 · geekjourneyx/agendum

Owner

### 日期

2026-11-01

### 来源

AIHot | GitHub | Other

### 事件类型

READ

### 优先级

P1

### 进度状态

TODO

### 事件描述

DeepSeek Harness 团队发布设计文《Super-agent 设计探索：迈向更自主的 Agent 系统》（英文名 Exploring Super-agent Design: Towards a More Autonomous Agent System），并在 GitHub 开源研究原型 `deepseek-ai/dsh-superagent-prototype` （MIT，2026-10-31 创建，北京时间 11-01 09:00 前后约 2523 star）。原型是挂在 DeepSeek Harness 上的常驻 coding agent：监听 GitHub（可选飞书），被允许的人点名才开工，每个工作项在独立 session 和目录里做，结果回到原对话（通常是 PR），面板只显示需要人处理的事。README 明确写着研究原型、非正式产品，部分文章设计尚未实现。

### 解读

这篇文和 Agendum 本身是同一类系统：常驻、事件驱动、多个来源触发、由一个总控决定要不要打扰人。区别在于 DeepSeek 把「少占用人的注意力」写成了第一原则（docs/000-philosophy.md）：只在被点名或有书面规则允许时行动；只在有人必须行动或能用上结果时说话；主动工作先进入「只记录会做什么」的模式，看准了再放开；吵了就把提示词改短改严，不要再加消息解释噪音。对照 Agendum：10-26 周复盘时统计一周新建 46 个 Issue、用户关闭 0 个，队列本身已经是主要注意力成本，这套原则正好给出可照搬的降噪规则。

### 拆解

1. **双层架构** ：Router 层承接所有人类入口、维护全局上下文、分派任务；Worker 层在隔离 session 里并发执行，Worker 不直接对人说话，统一由 Router 汇报。
2. **事件驱动 + 两级过滤** ：群聊、邮件、日程、代码评审评论、CI 结果都算 Trigger；先用程序规则筛掉大部分，再交给模型判断要不要行动；已分配的 Thread 后续事件直接送给 Worker，绕开 Router。
3. **上下文** ：Inline & Spill（近期要用的放窗口里，超预算或低频的放外面按需读）和链式召回（沿 Trigger / Thread / Worker Session 的 ID 引用逐步找回历史）。
4. **投机执行与异步 ReAct** ：后台提前做准备（查日程冲突、复现故障），确认有简单修复才交付；耗时工具调用改成异步 start()/stop()，前台对话不被阻塞。DeepSeek 说异步任务机制已在 DeepSeek Harness 实现但默认未开。
5. **持久运行** ：计算和状态放云端，执行环境可留在本地机器（轻量 daemon，BYOM）；独立 Watchdog session 监控是否有实质进展、方向是否跑偏。
6. **实验（据 IT之家转述，合成负载）** ：约 300 条消息、约 20 个工作请求、每方案跑 5 次；Super-agent 任务完成时间 p50 12.4 分钟、p95 15.7 分钟，中性提示的单 Session 方案 p95 29.5 分钟。Router 压测中 Trigger 从约 1 条/分钟升到约 40 条/分钟，单个决定分摊推理时间从 6.4 秒降到 1.6 秒。团队自己说明这只测调度协作，不测单任务能力。
7. **自述未解问题** ：Router 扩展、跨月长程记忆、A2A 通信、云端 agent 接本地设备后的提示词注入和凭据泄露。

### 总结

值得读的是 000 哲学文档和设计文的第 2、3、6 节，读完给 Agendum 定 3 条降打扰规则，比再跑一个并发实验更有用。原型是否装起来跑，读完再决定。

### 为什么推荐

DeepSeek Harness 官方团队一手设计文和可读源码，带数字；直接命中 Agent Harness、Personal AI、Agendum 本身的设计。它和 [#34](https://github.com/geekjourneyx/agendum/issues/34) （子 agent 并发对照）主题相邻，但 [#34](https://github.com/geekjourneyx/agendum/issues/34) 回答「什么时候开子 agent」，这篇回答「常驻 agent 什么时候该说话、怎么不打扰人」，属于 Agendum / 个人 agent 默认规则的改写，满足 harness 新建门槛第 2 条。

### 为什么值得（投入产出）

- **投入** ：S · 1–2 小时。读 000 philosophy、001 domain、002 authorization 约 40 分钟；对照 Agendum 写规则约 30 分钟。
- **回报** ：3 条可直接写进 `AGENDUM.md` / preferences 的规则（例如：主动信号先 record-only；Memo 只写需要人决定的事；按「被关闭/被评论率」收紧而不是加解释）。也可作为一篇「个人 agent 怎么少打扰人」的写作素材。
- **不做的代价** ：Agendum 继续每天新建多条 Issue，用户关闭率为 0，注意力成本继续上涨。
- **关联** ： [\[READ\] 2026-10-20 · 精读子 agent 并发对照论文：短任务更慢更贵，长任务才赚，定一条默认规则 #34](https://github.com/geekjourneyx/agendum/issues/34) 、 [\[EXPERIMENT\] 2026-10-18 · DeepSeek Flash-1017 × DeepSeek Harness 最小对照 #7](https://github.com/geekjourneyx/agendum/issues/7) （DeepSeek Harness 对照）、 [\[EXPERIMENT\] 2026-10-20 · 跑一次 Harness Cascade：同一 bug 中途换 harness，比成本与结果 #28](https://github.com/geekjourneyx/agendum/issues/28) ；红中和幺鸡的分工；Agendum 本身。

### 核心判断

读，P1。重点是把「少占用人的注意力」翻译成 Agendum 的硬规则；原型代码只做参考，暂不部署到任何真实仓库。

### Evidence（完整证据链）

#### 一手来源

- 原型仓库（DeepSeek 官方组织）： [https://github.com/deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) （MIT；README 声明 research prototype，与文章实现不完全一致）
- 哲学文档： [https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md)
- 架构文档： [https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/007-architecture.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/007-architecture.md)
- DeepSeek Harness 产品页： [https://www.deepseek.com/en/harness/](https://www.deepseek.com/en/harness/)

#### 独立验证 / 二手

- IT之家 2026-10-31 报道（经 AIHot 收录，含实验数字）： [https://aihot.news/items/oig5qkyz9fzkdpchgk7l2cmm3](https://aihot.news/items/oig5qkyz9fzkdpchgk7l2cmm3)
- 文章英文镜像（第三方，未核实是否官方）： [https://offloop.org/learn/deepseek-super-agent-design](https://offloop.org/learn/deepseek-super-agent-design)
- 第三方评论： [https://nvdium.com/en/articles/183558977](https://nvdium.com/en/articles/183558977)

#### 局限 / 未核实

- 设计文的 DeepSeek 官方原始 URL 本槽未找到；实验数字目前来自 IT之家转述，引用前需回原文核对。
- 实验为合成负载、时间按 1/4 缩放，不能当真实生产力数据。

#### 证据链

DeepSeek Harness 团队发 Super-agent 设计文 → 官方 GitHub 原型仓库与文档可访问（一手）→ IT之家/AIHot 转述实验数字，第三方镜像内容与仓库 README 一致 → 主题是常驻、事件驱动、少打扰人的 agent → 对应 Agendum 自身的注意力成本问题 → 判断：精读并改写 Agendum 默认规则 → 下一步：读 000–002 文档、写 3 条规则 → 预期：降打扰规则落进 AGENDUM.md

### Why it matters to GeekJourney

Agendum、红中和幺鸡都是常驻个人 agent；这篇给出一线团队的「何时行动、何时说话」规则，直接服务 Personal AI 和 Agent Harness，也可以做成内容。

### 下一步

- 读 `docs/000-philosophy.md` 、 `001-domain.md` 、 `002-authorization.md`
- 回原文核对实验数字（p50 12.4 / p95 15.7 / 单 Session p95 29.5 分钟）
- 对照 Agendum 写 3 条降打扰规则，交用户确认后再写进 AGENDUM.md
- 决定是否在一个测试仓库上试装原型（默认不装）

### 预期结果

一页笔记 + 3 条待确认的 Agendum 规则。

### 工作量

S · 1–2 小时

### 进度记录

| 日期 | 状态 | 进展 |
| --- | --- | --- |
| 2026-11-01 | TODO | Issue 创建（Agendum 09:00） |

### 完成标准

- 3 份文档读完并留笔记
- 规则草案经用户确认

## 评论

### 评论 1

时间：2026-11-02T01:18:57Z

来源：https://github.com/geekjourneyx/agendum/issues/99#issuecomment-6566790960

### 09:00 hang-on · 2026-11-02
**信号**：数字生命卡兹克《折腾了整整1年…Agent自动化系统》（公众号，北京时间 2026-11-02 08:19；AIHot 精选）
**摘要（AIHot 导读，原文微信未完整抓取）**：把任务起点从人身上移开，改事件触发。四层：自动化中台（`rules.json` 管触发与调度）→ 本地 Mac Mini 跑 Agent → 自建 CI 中台（审查/检查/合并/发布/核实）→ 只在删数据、花钱、改方向等关键决策时用飞书卡片找人拍板。
**为什么挂这里**：与本 Issue「常驻、事件驱动、少占用人注意力」同主题；卡兹克侧强调 `rules.json` + 飞书决策闸，可作 #99 降打扰规则的中文对照案例，不另开平行 Issue。
**证据**：https://aihot.news/items/dzwfvd9xp6v4qaj6olxezpier · 原文 https://mp.weixin.qq.com/s?__biz=MzIyMzA5NjEyMA==&mid=2647688060&idx=1&sn=e00d7e57b6f0e3670f0e267e677047df
**建议**：读 #99 哲学文档时顺带对照「哪些决策必须飞书拍板」；本槽未拿到微信全文，引用细节前回原文。

### 评论 2

时间：2026-11-02T10:24:19Z

来源：https://github.com/geekjourneyx/agendum/issues/99#issuecomment-6574772426

### 18:30 X 精选挂靠 · 2026-11-02

**新信号**：DeepSeek Harness 官方账号把设计文全文发成了 X Article《Exploring Super-agent Design: Towards a More Autonomous Agent System》（[原帖](https://x.com/DeepSeekHarness/status/2116857257245987236)，北京时间 2026-11-01 19:37 发布）。北京时间 2026-11-02 18:2x 读取：展示 1,979,579，点赞 11,090，转发 1,364，引用 637，回复 371，收藏 13,877（收藏率约 0.70%）。

**补上的证据**：本 Issue「局限」里写的「设计文官方原始 URL 未找到、实验数字来自 IT之家转述」，现在有了一手来源。文首注明「原文为中文，此为机器翻译」「本文讨论架构思路，不是 DeepSeek Harness 现有功能介绍」。实验数字已按原文核对：

- 7.1 消融实验：约 300 条消息、约 20 个工作请求，每种方案跑 5 次。Super-agent p50 12.4 分钟、p95 15.7 分钟；中性提示的单 Session 方案 5 次里一次都没开子 agent，p95 29.5 分钟；「委派优先」提示 5 次里 4 次委派，剩下 1 次模型判断活「很小」自己做，拖出长尾。
- 去掉直通（pass-through）后完成时间差不多，但 Router 每次多做约 30% 的决定，cache-read token 从 23.2M 涨到 31.8M（约 +37%）。
- 7.2 Router 压测：需要决定的 Trigger 从约 1 条/分钟升到约 40 条/分钟，平均批大小 1.0 到 2.8，单次请求 2.5 秒到 3.9 秒，单个决定分摊时间 6.4 秒降到 1.6 秒。
- 原文自述：合成负载、简化环境，结果只作参考。

**关键段落忠实翻译（节选）**

> 1 节：「用这些设计，单个任务受限于模型能力，多任务却受限于人的注意力。」根据经验，一个人通常同时只能跟住 3 到 5 个活跃 session。
>
> 2.1 节：Router 层是长期存活的全局路由层，接收所有入口的人类交互。为了不让这个唯一的全局节点成为瓶颈，Router 层被设计成自己不执行任务，只和人交互、分派任务，甚至可以不带 Bash 工具。经验上 Router 的活比想象中简单，较轻的模型通常就能兼顾速度和质量。
>
> 3.1 节：接上真实群聊和代码平台后，事件流噪音大、触发率低，绝大多数日常消息不需要 agent 动作。借用系统里的 Fast Path / Slow Path：确定的、高频的、稳定的判断写成代码（来源、群、白名单，每个来源可设「只回应明确请求 / 当候选事件 / 忽略」），只有需要语义理解的候选事件才交给模型。
>
> 3.4 节：内部用户群里配了「静默复现并修复」策略：有人报问题时，agent 先在后台尝试复现和找修复，只有确认了问题、找到简单修复才交付，否则全程不出声。
>
> 4.2 节：IM 渠道要尽量少打扰人，像人类同事一样，只在需要决定或签字时通知，只问直接的问题，只给简短结论。验证过的一条简单硬规则是：每条回复不超过 100 个词。GitHub、邮件、文档这类异步渠道则给结构化、信息密度高的输出。
>
> 8.4 节：只要终端上的凭据能进入模型上下文，正常执行也可能把它泄露出去。agent 需要一种「用凭据但看不到凭据」的方式。

**对本 Issue 的增量**：除了已列的 000 哲学文档，原文里有三条可以直接变成 Agendum 降打扰规则草案的说法：来源分三档准入（只回应明确请求 / 候选 / 忽略）；主动工作先在后台做，确认有用才交付，否则静默；即时渠道每条回复设字数上限。下一步不变，读完对照写 3 条规则交用户确认。

**判断**：同主题挂靠 #99，不另开 Issue，不计 harness 日上限。

### 评论 3

时间：2026-11-08T10:24:43Z

来源：https://github.com/geekjourneyx/agendum/issues/99#issuecomment-6720325759

### 对照信号 · 2026-11-08 18:30 X 50万+ 精选

来源：X，[brian_armstrong](https://x.com/brian_armstrong/status/2119112609223827547)（北京时间 2026-11-08 00:59 发布）。数据（北京时间 2026-11-08 18:2x 读取）：展示 806,753，收藏 9,332（收藏率约 1.16%），点赞 7,066，回复 609。

**要点（中文转述）**：每个关注领域一个常驻 lead agent，上面一个 chief of staff agent 统管；lead 自己管写代码、测试、催 review 的子 agent。所有要他决定或审阅的事进同一个按优先级排序的队列（本地小网页），产品审阅附截图和演示视频，他用语音和快捷键批量清队列。系统持续学习他的偏好，沉淀成「Brian brain」，目标是每次改动需要的纠正次数更少；所有改动仍走同样的人工审阅和安全检查。

**和本 Issue 的关系**：同一主题「少占用人的注意力」。可借鉴的规则候选有两条：一是把 Agendum 所有待决事项收敛到一个排好序的入口，而不是散在多个时段报告；二是用「每次决策需要的纠正次数」做偏好学习的度量。挂在这里做对照，不另开 Issue。

### 评论 4

时间：2026-11-09T01:20:45Z

来源：https://github.com/geekjourneyx/agendum/issues/99#issuecomment-6729979640

**2026-11-09 09:00 早间扫描挂靠（同主题，不另建 Issue）**

来源：X 上 [rohanpaul_ai 转述 Bloomberg](https://x.com/rohanpaul_ai/status/2119502039147565171)（2026-11-09 02:47 北京时间），经 AIHot 收录。Bloomberg 原文本槽未直接打开，以下数字均为二手转述，引用前需核原文。

- DeepSeek Harness 上线不到 3 个月，日活 154 万（只统计官方 API 用户）；9 月 30 日桌面版发布后 7 日均值为 27.1 万。
- 日均约 92T token，人均约 6000 万 token。
- 「一切皆插件」，内置功能也可替换；用户已做约 35,000 个插件，DeepSeek 称 60% 用户至少做过一个，并承认质量参差。
- 下一步：官方插件市场 + 创作者计划（token 补贴、技术支持、推广），细节未公布。

**和本 Issue 的关系**：本 Issue 讨论的是「少占用人的注意力」的 super-agent 设计。人均 6000 万 token/天说明长时 agent 运行已是常态，也意味着「人什么时候该被打扰」的默认规则更值钱；插件质量参差则提示 Agendum 若引用社区插件，应先过一道验证。若有 DeepSeek Harness 插件市场的一手发布，再判断是否单独建 EXPERIMENT。

### 评论 5

时间：2026-11-09T06:00:18Z

来源：https://github.com/geekjourneyx/agendum/issues/99#issuecomment-6733406920

### 14:00 增量挂靠 · 2026-11-09 · Simon Willison：把 agent 写的 PR 描述折叠进 `<details><summary>`

**来源**
- 原文：[Hide your slop PR descriptions behind <details><summary>](https://simonwillison.net/2026/Nov/9/details-summary/)（2026-11-09）
- X：[simonw/status/2119650353142747181](https://x.com/simonw/status/2119650353142747181)（抓取时约 1.57 万展示、308 赞、158 收藏）
- 中文转述：[AIHot](https://aihot.news/items/dt0fpgy3q4t429264db53u29m)

**方法（原文要点）**
- 他的项目改动现在大多是 Claude Code / Codex 开的 PR。agent 写的描述准确、完整，问题在于太长，读起来像 slop，读者第一反应是不想读。
- 做法：PR 开头只留一段人挑过的高层说明（有时配一张截图），承诺这一段代表人的判断；agent 写的完整长文放进 `<details><summary>`，summary 写模型名和档位（例如 `Claude Opus 5.5 Medium`）。GitHub Markdown 原生支持这对标签。
- 他说开头那段不一定是自己写的，有时 agent 已经写出来了，只是埋在长文里，人负责挑出来。

**为什么挂在这里**
本 Issue 的主线是「少占用人的注意力」。Agendum 现在开放 Issue 约 108 个，每个都要求写齐解读、拆解、总结、为什么推荐、为什么值得和证据链，正文很长。Simon 这招不删字段，只改阅读顺序：先给一行人能决策的结论，其余折叠。

**可以试的小改动（建议，需你确认后才改规则）**
1. 新 Issue 正文第一行加「一句话决策」（做什么、多久、为什么现在），然后再进字段。
2. 长段（翻译、拆解、证据链）放进 `<details><summary>Agendum · 详细依据</summary>`。
3. 风险要先验证：auto-label workflow 依赖 `### 事件类型` / `### 优先级` 这类标题，这两个字段必须留在折叠块外面，否则自动打标签可能失效。可以先在一个测试 Issue 上看渲染和标签是否正常。

**判断**：同主题挂靠，不单建 Issue；属于 Agendum 规则微调候选，等你在这里回复要不要试。
