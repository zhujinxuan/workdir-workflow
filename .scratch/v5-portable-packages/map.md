# v5 存量安全接入与双机计算

**Labels:** wayfinder:map

## Destination

形成可写入实施规格的决策与验收、回退方案：ASUS 现有 v5 工程原地接入；点名的执行机（ThinkPad E14 或 mini PC）在委托会话断开后能用已发布的旧包完成新计算；交接后 ASUS 不依赖执行机在线，仍能取得原字节、核验并继续引用新包。两端只认一份已确认的项目口径。

## Notes

- 先读[已确认的范围与约束](workflow-baseline.md)、[v5 术语](../../CONTEXT.md)、[冻结约束](../../docs/adr/0009-permanent-freeze-no-migrate.md)和[现行实现约定](../../docs/adr/0010-v5-store-blob-cas-and-ephemeral-viewer.md)。新讨论词见[本图术语](glossary.md)，不表示现有 CLI 能力。
- 把 [Source Remote Copy](../source-remote-copy/spec.md) 当作已实现的字节层基础，不作为待办或新的阻塞项。讨论跨机恢复时，先分清「已知摘要如何取字节」与「如何知道这份历史成果需要哪些字节」。
- 按[本地 tracker](../../docs/agents/issue-tracker.md)扫描 `issues/`，选最早的 open、未被认领且前置均 resolved 的票；先改 claimed。每次只处理一个非研究决策，和用户确认后在票中追加 `## Answer`、改 resolved，并在下方按名称链接。发现新问题先判断是否能准确提问，再补票或记入迷雾。
- 每次读 `wayfinder`、`workdir-workflow`。讨论票读 `grilling` + `domain-modeling`，研究票读 `research`；涉及机器路由另读 `agent-route-home`，涉及照片读 `archive-field-survey-photos`。机器记录不是实时可用性证明。
- 这张图只规划。不得写生产工程或动远端；以后验证用隔离根、缓存和镜像。研究只读本地证据，不拉取或重算缺件。

## Decisions so far

- [现有 v5 工程中有哪些必须保真的存量形态？](issues/01-v5-inventory.md)：重复包有来源时间差异，当前样本未见输出清单分叉；验收须覆盖混合根、Slot 多代和交付历史。
- [哪些 Source 能力已可作为双机规划的前提？](issues/12-source-copy-baseline.md)：已能按摘要定位、传输和核验 Source 字节；这些证据不等同于 Package 发布、任务交接或项目确认。
- [两台机器怎样判定拿到的是同一份历史成果？](issues/02-package-evidence.md)：按生产机器分区、按需取用；以完整 ID、全部输出和实际上游区分成果，逐份保留原记录，旧引用以原位核验为基线。
- [怎样让原 v5 工程原地接入并可安全退出？](issues/03-in-place-adoption.md#answer)：按包核验，执行端每个新任务开一个本机 Case，输入齐备后整体开放；Build 默认按可重放设计；沿用 v5 寻址，冲突保留双方，退出不丢新增成果和项目事实。
- [如何将现有 Source Blob 能力扩展到 Build 和 Verify，并确定可发布副本的资格？](issues/04-replica-policy.md#answer)：远端复用原 Manifest 和逐文件 Blob，镜像按不可变对象取并集、分别核验；本机只读硬链接去重，Build 和 Verify 保持完整。
- [Cachix 怎样推送闭包、判重并让接收端验证？](issues/14-cachix-publication.md#answer)：普通 push 按路径补缺、不覆盖，逐项成功不保证整套齐备；pin 另行保护运行依赖，仍可能依赖外部缓存。
- [选定的包闭包何时算独立可取、已发布](issues/05-publish-closure.md#answer)：每个目标独立核验，按文件复用证据，按包从上游到根逐一原子提交；发布历史与当前可恢复性分开。
- [确认 Current Slot 变更应凭哪份回执？](issues/07-slot-confirmation.md#answer)：沿用现行 Registry，ASUS 单写、本机生效后同步 NAS；E14 按最后同步的选择开算，交回时比对实际输入。
- [怎样安全交接 Current Slot 确认权？](issues/08-authority-transfer.md#answer)：单写靠操作约定，换电脑不另交权；无人值守的计算机和飞书机器人不改 Slot。
- [两端如何对账发送事实与 Delivery 生命周期？](issues/09-delivery-reconciliation.md#answer)：`wpkg` 只记已发事实；E14 合查同步台账与待入账记录，ASUS 统一维护交付、对账去重。
- [另一台机器如何发现已发布的 Package 并取得恢复凭据？](issues/11-package-discovery.md#answer)：默认只查 RustFS 等镜像，按 `record_id` 定位确切记录，文件按需取；Slot 可先同步，缺包等待，不回退。
- [新计算任务从接受到交回按什么契约走完](issues/06-task-roundtrip.md#answer)：受理即锁定输入，E14 默认推送本次 Case 全部封存包；交回时比对实际输入与 ASUS 当前选择。
- [一次手动推送怎样覆盖本机所有封存包？](issues/13-default-publication.md#answer)：默认整根推 RustFS，也可只推单包及依赖；硬盘另行备份。标题只同步最新值，不进入 `record_id`。
- [已发布的原件缺失或损坏后，怎样恢复可用？](issues/15-repair-publication.md#answer)：各 Host 共享 `out/` 字节，分区保存包记录，不跨机拼补记录。原件无法恢复时按需另做新包，不替换历史。
- [交接中断后怎样查证、补办并保留凭据？](issues/16-handoff-recovery.md#answer)：Agent 交回确切包引用，RustFS 不存任务进度或清单；未完计算由用户重新委托，无关试算推送失败只提示，下次全推补缺。
- [哪些证据足以放行双机接入，哪些必须中止或回退？](issues/10-roundtrip-acceptance.md#answer)：委托可按需直推选定输入；E14 或 mini PC 上的 omp 断开 SSH 后继续执行、Seal 并推回 Blob 和 Package。先验一次冷取往返，正式使用前另过故障矩阵和退出演练。
- [RustFS 上的 Package 记录怎样存放，才能按 ID 查找、按项目浏览？](issues/17-rustfs-package-layout.md#answer)：按来源和 `record_id` 直取包记录；每轮 Push 按需经 S3 更新 JSONL，远端保留两版，本机用 SQLite 查询。
- [E14 和 mini PC 如何独立管理执行任务的 Source 缓存？](issues/18-executor-source-cache.md#answer)：按机显式开启后持续有效，拉取前和交接后按水位安全回收；ASUS 仍逐轮确认。

## Not yet specified

本图决策已齐，可据此编写实施规格。尚未执行双机验收或放行生产。

## Out of scope

- 不升级大版本，不迁移、转换或写入冻结的 v1–v4；不改写已封存的 v5 历史来消除差异。
- 不在这里重新设计 Source 文件寻址、`fsp` 登记、后台传输队列、缓存排名与水位或新增云存储驱动。是否把这些能力用于 Build、Verify，以及是否足以证明闭包可独立取回，仍属本图范围。
- 不在建图阶段写正式 SPEC、拆实施票、开发、搬运数据、部署服务或执行真实计算。
- 本轮只考虑 ASUS 点名委托 E14 或 mini PC，前文以 E14 为例的执行端约定也适用于 mini PC。Pod、自动选机、其他独立数据服务器、飞书收发、语音识别、调度平台、中断计算续办与留存期限、机器退役流程不在本图内。
- `wpkg` 不负责发件。即使将来自动发送，也另设独立接口；本图只处理已发生的外发如何登记、查询和对账。
- 本轮不回收完整 Case，也不让可见的 Build、Verify 逐文件脱水，以保持本机 v5 工具及交付入口可用。
