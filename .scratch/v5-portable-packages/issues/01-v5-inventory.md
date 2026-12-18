# 现有 v5 工程中有哪些必须保真的存量形态？

Type: research
Status: resolved
Labels: wayfinder:research

## Question

只读清点本机现有 v5 的清单、角色与重复包、可见依赖关系、项目指针和交付记录的分布。是否已有同 ID 不同输出清单、仅说明文字或来源差异、未物化条目或混合旧树等会影响原地接入的实例？区分清单事实、文件存在与字节验证，给出匿名化统计、代表性相对路径及检查盲区，作为兼容和回退验收选样依据。跳过冻结树、链接和大文件内容，不验证远端。

## Answer

2026-12-12 · [现有 v5 工程清点报告](../../../../../../worktrees/v5-portable-inventory/.scratch/v5-portable-packages/research/inventory.md)（独立分支 `research/v5-portable-inventory`，提交 `78cb2fa675`，分支内 `.scratch/v5-portable-packages/research/inventory.md`）。

- 5 个 Project、24 个 Case 的 276 份清单对应 181 个不同包 ID。39 组重复 ID 的输出清单和 README 未见差异；其中 3 组跨项目 Source 仅 `meta.created_at` 不同。不能将完整 Manifest 字节相同视为包复用的必要条件，也不能从当前样本推断 ID 永远足以证明输出一致。
- 同 Case 声明依赖未见缺项，2,507 个声明输出文件均存在且长度相符。未复算文件哈希、未验证远端；脱水、损坏和同 ID 异输出须另用隔离样例覆盖。
- 3 个项目与 31 棵冻结树共存。13 个 Slot 名对应 19 份代记录，未跟随链接判断活动代；30 份 Delivery 有 18 次发送记录。保留混合根、旧代、多次引用和实际发件证据这些验收形态，不能按目录时间猜现行口径。
