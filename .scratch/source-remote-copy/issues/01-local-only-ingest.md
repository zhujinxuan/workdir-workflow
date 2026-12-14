# 01: 本流程入库只写本机

Type: task
Status: ready-for-agent
Blocked by: None (can start immediately)

**What to build:** 使用 Source blob 定位与补传流程时，用户能先把原始输入作为 Source 入库，不因此授权远端写入。即使镜像在线，也能把同一张已归档照片用于多个 Source，而不在 RustFS 新增一份照片。

## 验收条件

- [ ] 用独立配置、临时根、合成输入、测试归档和隔离在线镜像记录读写；不接触生产 Case、真实照片、生产云端或冻结树。
- [ ] 普通文件新入库、复用已有 Package 两条路径都能成功；本机 Source Blob Cache 按 SHA-256 去重，各自的 Source 输出可读，原始输入不变。
- [ ] 两个 Source 以不同包内路径引用同一张归档照片时，RustFS 仍只有原件。本流程的入库不写镜像、受管 blob、位置记录或探针，不依赖云端写权限。
- [ ] 用户能区分本流程与现有自动镜像入库行为；未选择本流程的现有镜像约定不变。位置和偏好不改变 Package Identity、Manifest 或 Input Slot，不改写封存包。
- [ ] 本机仍按配置的软预算回收，默认 10 GiB。无符合现有条件的独立镜像时，超预算保留本机字节并报告超额，不因原件在归档区就允许脱水。
