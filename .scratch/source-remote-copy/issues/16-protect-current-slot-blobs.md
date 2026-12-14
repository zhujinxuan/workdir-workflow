# 16: Current Slot 闭包内的 Source 不可回收

Type: task
Status: ready-for-agent
Blocked by: 11

**What to build:** 所有回收入口均须保护配置工作根内所有 Project 的活跃 Current Slot。以当前发布的目标为根，沿 Input Slot 解析传递闭包，按 SHA-256 保护其中全部 Source 的现有本机缓存和物化。此保护不因 Case 范围、预算压力或已有经核验的独立副本而放宽。

## 验收条件

- [ ] 用隔离的合成 Project 验证：直接指向 Source 的 Slot，以及指向 Baseline Bundle 的 Slot，均保护全部依赖 Source；包含未交付成员和跨 Case 的多层 Input Slot 依赖。
- [ ] 全局与单 Case 回收都查看所有 Project 的活跃 Slot。受保护摘要即使出现在另一个 Project 或 Case、不同 Package 或不同路径，也保留本机缓存和共享物化，不计为已回收。
- [ ] 在每次实际解除本机文件链接前重查保护状态，不能只依赖计划快照。若计划后有 Slot 新增或换代，使待删摘要变为受保护，则保留该文件。
- [ ] 当前选择或闭包缺失、歧义、损坏或无法可靠重查时，凡不能证明未受保护的文件均不移除，并报告阻塞原因。
- [ ] 只信任已发布的当前选择；不把保留的旧代或未完成的代视为活跃，不因当前选择缺失而回退、修复或重新发布旧代。回收不补拉已缺失的本机字节，也不改动 Slot 或 Package Identity。
- [ ] 独立副本、冻结和既有共享防护仍生效；无法安全达标时保留剩余字节，并报告保护量和预算差额。验收不触碰生产或冻结树。
