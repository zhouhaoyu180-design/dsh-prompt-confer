# dsh-prompt-confer

> 帮助使用者在跨领域时，更好地输入提示词。
> Better prompts when you switch domains.

[中文](#中文) · [English](#english)

---

## 中文

`dsh-prompt-confer` 是 DeepSeek Harness 的「命令会诊」插件：命令先不执行——自动识别涉及领域，从本机专家库路由 2~5 位专家并行会诊，汇总一份结构化简报（目标理解 / 专家意见 / 盲区与风险 / 推荐做法 / 待拍板）；你回复「开始」后才执行。

**适合**：跨领域提问（法律、运维、产品、设计……）不确定该怎么下命令时，先让专家把问题拆开。
**不适合**：一句话就能说清的小事——它会多花一次会诊的 token 和时间。

### 安装

- **插件市场（发布后，推荐）**：在 DSH「插件 → 发现」中搜索 `dsh-prompt-confer` 安装。
- **GitHub（当前开发版）**：在 DSH 里执行 `plugin_manager install_bundle github:zhouhaoyu180-design/dsh-prompt-confer`；或在 profile 的 `package.json` 依赖中加：

```json
"dsh-prompt-confer": "github:zhouhaoyu180-design/dsh-prompt-confer"
```

专家数据来自本机已安装的 [dsh-expert](https://github.com/jiuaiwo/dsh-expert) 与 [dsh-expert-orchestrator](https://github.com/mario841859784/dsh-expert-orchestrator)；未安装时使用通用分析席位。

### 用法

| 命令 | 作用 |
| --- | --- |
| `/pc <命令>` | 单次会诊这条命令（命令不会被执行） |
| `/pc on` / `/pc off` | 开启 / 关闭会话级常开 |
| `/pc status` | 状态、专家库、轮次与席位 |

回复 `开始` 执行；`算了` 取消；补充条件进入下一轮（默认最多 5 轮）。

### 多轮收敛（v0.4.2）

- 第 2 轮起默认续任上一轮专家：保留 N-1 位，换 1 位新专家（B′，缓解自我确认）；席位只收到「已定清单 + ≤600 字上轮结论」，不再贴整段简报。
- 用户补充引入全新领域时才整体重新路由；「嗯 / 继续」这类低信息反馈不算一轮，会提示你补充具体条件。
- 想回滚成每轮重新路由：`discuss.config.json` 里设 `"reuseSeats": false`。

主要配置项（`discuss.config.json`）：`seats`、`maxSeats`、`maxRounds`、`reuseSeats`、`seatTimeoutMs`、`totalTimeoutMs`、`provider`、`agentOptions`。

## English

`dsh-prompt-confer` is a DeepSeek Harness plugin for **better cross-domain prompts**. It routes a rough command to 2–5 domain experts for a read-only consultation, produces a structured brief, and executes only after you approve.

Install (after release) from the DSH plugin market, or from GitHub:

```json
"dsh-prompt-confer": "github:zhouhaoyu180-design/dsh-prompt-confer"
```

Commands: `/pc <command>`, `/pc on|off`, `/pc status`.

Since 0.4.2, experts persist across rounds (keep N-1, swap one in) unless feedback brings a new domain; low-information replies don't start a new round. Set `"reuseSeats": false` to fall back to re-routing every round.

## Credits / 数据来源

本插件的专家数据引用自以下两个开源项目（均 MIT），特此致谢：

- [dsh-expert](https://github.com/jiuaiwo/dsh-expert) — T专家，636 位专家
- [dsh-expert-orchestrator](https://github.com/mario841859784/dsh-expert-orchestrator) — 专家编排

插件本身的编排逻辑、会诊流程与实现均为原创。运行时只读取本机已安装版本的专家花名册与人格数据，不捆绑、不重新分发其数据或代码。

## License

MIT
