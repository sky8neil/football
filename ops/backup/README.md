# 独立备份与恢复手册（方案二 P5）

部署边界：仓库包和身份迁移备份不能替代数据库备份。A 本机 PostgreSQL 物理基线 + 连续 WAL；异机通过 A 上独立 restic 仓库加密复制到国内对象存储或 C 的隔离 SFTP 账户。

## 目标开关

- `BACKUP_CN_ENABLED=false`、`BACKUP_C_ENABLED=false` 默认关闭；未启用目标不校验凭据、不告警。
- 两者都关闭：本地备份继续，显示“保护不足”告警，业务 API/Worker/采集/结算照常。
- 备份单元不是业务 systemd `Requires`、启动前置、readiness 条件或配置必填项。

## 数据链

1. 每天北京时间 03:15：`pg_basebackup -D <tmp> -Fp -X stream`，`pg_verifybackup` 通过后同卷原子发布；保留最近两个验证通过基线。
2. 独立 `pg_receivewal` 异步接收 WAL 到备份卷，不启用同步提交或永久复制槽；每 3 分钟写 UTC 恢复标记并 `pg_switch_wal()`，只发布已关闭且连续段，排除 `.partial`；缺段立即报断链并重做基线。
3. 每分钟每个启用目标独立上传不可变文件，先数据后清单；清单包含 base_id、timeline、起止 LSN、段名、校验值。校验远端存在与摘要后才推进该目标 `recoverable_at`（基线后连续覆盖的最后提交标记时间）。
4. 每目标年龄 >5 分钟预警、>15 分钟严重；无基线/断链立即严重。本地每日 05:30 清理前确认新链可恢复；卷使用率 80% 告警、90% 暂停新基线、95% 停止本地接收并报保护中断。
5. 每周日 04:00 隔离目录、独立端口离线验证每个启用目标，恢复基线 + WAL + recovery_target_time 到选定标记，核验预测唯一性、已应用结算、积分抽样与运维表权限；记录实际 RPO、耗时、失败段。

## 脚本与单元

- `ops/backup/football-backup-base.sh`：物理基线（由 `football-backup-base.timer` 03:15 触发）。
- `ops/backup/football-backup-wal.service`：`pg_receivewal` 常驻。
- `ops/backup/football-backup-upload.sh`：每目标独立 restic 上传（`football-backup-upload-base@` 与 `football-backup-upload-wal@`）。
- `ops/backup/football-backup-verify.sh`：每周隔离恢复验证。
- `ops/backup/football-backup-status.mjs`：把状态写入 `backup_status` 表供后台显示。
- 解密密钥仅保存在 A 受限配置和独立离线恢复介质，不得与仓库同放。

## 真实灾难恢复

先隔离旧主和写入，保留现场；人工核准恢复点；在隔离目录/端口恢复校验；只开放一个写主；先核对任务/额度/预测/结算记录，再恢复调度与通知。禁止用生产数据卷做验证演练。
