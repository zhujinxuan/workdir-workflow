# 确认 Current Slot 变更应凭哪份回执？

Type: grilling
Status: resolved
Labels: wayfinder:grilling
Blocked by: 02

## Question

每个 Current Slot 只有一个正式值，两端都可提议，由当前确认角色确认，不等所有设备在线。一次确认须核对哪些证据、何时推进确认版本并签发新回执？提议应怎样引用预期的前一份回执；若另一份提议先获确认，或 Slot 改走后又指回同一 Package ID，旧提议是否须基于新回执重提？离线端怎样区分「最后已知」与「现已确认」，避免把本地可用误当成正式值仍未改变？

例如，E14 离线时本机活跃 Slot 仍指向 P1，而 ASUS 已确认 P2。[本机 Slot 的回收保护](../../source-remote-copy/spec.md#8-慢网传输与本机回收)可以按 E14 本机记录保留 P1 的 Source 字节；本机保留与否不证明哪个值是跨机正式口径，也不能代替确认回执。

例如，E14 依旧回执提议用新测风包替换 Baseline Bundle 的 `survey`，ASUS 同时确认另一个 Slot 使用旧测风包。确认时应展示哪些按成员名比对的变更（增、删、换及对应 Package ID），按哪组已确认 Slot 做包内和跨 Slot 的一致性检查？若有意保留分歧，谁须明确接受哪些发现、留下何种理由；被比较的 Slot 再变时，原理由是否仍有效？

## Answer

2026-12-16 · 用户确认。**沿用现行 Current Slot 和 Project Registry。ASUS 单写，本机更新生效后单向同步到 NAS；E14 只读。** 不另签跨机确认回执。题面预想的双端提议、审批和分布式锁都不需要。以下只规划跨机行为，不表示现有 CLI 已支持同步。

### 什么算选定

- ASUS 按用户决定执行[现行 Slot 操作](../../../references/project-delivery.md#deliver-from-a-project)。以[本机活动选择切换成功](../../../docs/adr/0010-v5-store-blob-cas-and-ephemeral-viewer.md)为生效点，不等 NAS 或 E14。沿用 `slot.yaml`、选包理由、前一 Package ID 和既有代目录，不把旧代当作完整决策日志，不新增历史系统。`timeline.md` 仍只写用户提供的叙事。
- Baseline Bundle、成员和跨 Slot 一致性检查照旧。ASUS 上的 `slot set` 或带 `--slot` 的 `slot bundle` 仍检查候选及其他活动 Slot；有意保留分歧仍须显式允许并说明理由。沿用现有理由、时间和发现数，不新增逐项审批、成员差异清单或跨机重提流程。

### 另一台机器按什么算

- NAS 保存已同步的选择，不是第二个决策端。同步中读者只能见到完整选择，迟到的旧推送不能覆盖新选择；同步失败不撤销 ASUS 的本机决定。同步选择不等于[发布包](05-publish-closure.md#answer)，也不授权自动上传包。
- E14 收到「按 Slot 算」时，开算前读取 NAS 最后完整同步的选择，不等 ASUS 上线或加锁。NAS 不可达就等，不拿本机缓存顶替。若明确要求「保证最新」，须能核实 ASUS 的正式选择，否则不能承诺。直接指定历史输入不依赖 Slot。
- 按[确切绑定](02-package-evidence.md#answer)解析所选 Package 和实际依赖，不照搬 ASUS 的文件系统 Link，也不只按同 ID 就近找包。材料未就绪就报告并等待，不悄悄回退到别的包。开算时固定实际输入，之后 Slot 变化不改写计算依赖。

例如 ASUS 已选 P2，NAS 仍为 P1，E14 可以按 P1 开算。接受偶尔白算一次。交回时 ASUS 对比实际输入与当前选定的历史成果，指出差异，保留产物，不自动采纳。若期间曾改走又选回同一份成果，无须仅因切换过就重算。换机时如何移交单写职责见[怎样安全交接 Current Slot 确认权？](08-authority-transfer.md)。
