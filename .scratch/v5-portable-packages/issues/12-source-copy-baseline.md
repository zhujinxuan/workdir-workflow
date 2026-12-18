# 哪些 Source 能力已可作为双机规划的前提？

Type: task
Status: resolved
Labels: wayfinder:task

## Question

按已确认的范围，把 Source Remote Copy 已交付的能力和证据边界标入本图。区分机器本地状态、单份字节核验与尚待决定的 Package 恢复、发布和任务交接。保留原存量样本，不复查生产环境，不替后续访谈作答。

## Answer

以 [Source Blob 的定位、补传与核验](../../source-remote-copy/spec.md)及其[慢网传输与本机回收约定](../../source-remote-copy/spec.md#8-慢网传输与本机回收)为已实现前提。双机侧只引用[适用边界](../workflow-baseline.md#已实现的基础)，不重开底层机制，也不把本机配置或隔离验收当作生产可用性证明。

保留[存量清点](01-v5-inventory.md)作为当时的样本。新增的本机使用记录和传输任务不是历史 Package 的组成部分，不据此判定发布、交接或项目确认。接收端如何从 Package 线索找到恢复凭据，另见[发现问题](11-package-discovery.md)。
