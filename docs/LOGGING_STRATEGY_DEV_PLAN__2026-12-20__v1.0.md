# 主服务日志策略开发文档（v1.0）

- **日期**：2026-12-20
- **目标分支 / 仓库**：`/home/football`（`main` 分支）
- **适用范围**：主服务 3 个运行入口（`gateway/http.ts`、`jobs/worker.ts`、`jobs/tick.ts`）及其调用链（`gateway/assemble.ts`、`runtime/vps-runtime.ts`、`infrastructure/postgres-document-db.ts`、`provider/`、`ops/vps/`）
- **已确认产品与运维口径（不可自行修改）**：
  1. 日志档位分 `info` 和 `debug` 两档，通过 `football.env` 配置，修改后**重启服务生效**。
  2. 两档所有日志必须统一带**北京时间（UTC+8）时间戳**；`debug` 档输出所有日志细节且关闭去重折叠。
  3. **应用内**实现单文件上限 **20MB**，超过后按北京时间时间戳立即切割并 gzip 打包压缩。
  4. 归档压缩包**最多保留 10 天**，按文件名中的时间戳判断并自动清理过期文件。
  5. 默认线上日志目录为 `/var/log/football`（支持环境变量覆盖）；配了日志目录时**只写文件**，不重复输出到 stdout/stderr。

---

## 1. 配置项与环境变量口径

所有配置均在 `football.env`（`ops/vps/football.env.example`）中维护，重启对应 systemd 服务生效：

| 环境变量 | 合法值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `FOOTBALL_LOG_LEVEL` | `info` \| `debug`（不区分大小写，自动 trim + lowercase） | `info` | 日志档位。非法值**不得导致进程崩溃**，自动回退 `info` 并打一条 `warn`（`event: "log_config_invalid"`） |
| `FOOTBALL_LOG_DIR` | 目录绝对路径，或留空 | 未设置（空） | **线上 `football.env` 设为 `/var/log/football`**；留空/未设置时走终端 stdout/stderr（兼容本地开发与单测） |
| `FOOTBALL_LOG_SERVICE` | 仅限 `[a-z0-9_-]+` | 各入口自带默认值 | 决定日志文件名 `<service>.log`：<br>- `src/gateway/http.ts` → `football-api`<br>- `src/jobs/worker.ts` → `football-worker`<br>- `src/jobs/tick.ts` → `football-jobs` |
| `FOOTBALL_LOG_MAX_BYTES` | 正整数（字节），最小值 `1024` | `20971520`（20MB） | 单文件最大字节数，主要用于单测或特殊环境调小阈值；非法值回退默认值 |
| `FOOTBALL_LOG_RETENTION_DAYS` | 正整数（天），最小值 `1` | `10` | 归档压缩包保留天数；非法值回退默认值 |

---

## 2. 日志格式与时间戳口径

### 2.1 北京时间格式
- 统一采用 **UTC+8 固定偏移**（不依赖宿主系统/容器 TZ 环境变量，直接基于 `date.getTime() + 8 * 3600_000` 用 UTC getter 格式化）：
  - 日志行内 `ts` 字段：`YYYY-MM-DDTHH:mm:ss.SSS+08:00`（例：`2026-12-20T17:18:39.123+08:00`）
  - 归档文件名时间戳：`YYYYMMDD-HHmmss`（例：`20261220-171839`）

### 2.2 日志行结构（NDJSON）
每条日志占一行（以 `\n` 结尾），必须是合法 JSON 对象，固定前缀字段顺序：
```json
{"ts":"2026-12-20T17:18:39.123+08:00","level":"info","service":"football-api","event":"gateway_request","request_id":"req_xxx","method":"GET","path":"/v1/matches","status":200,"code":null,"duration_ms":12}
```
- `ts`：北京时间字符串（必填，若业务 payload 自带旧 `ts` 则保留或以统一 `ts` 覆盖，确保一定符合 `+08:00` 格式）
- `level`：`"debug" | "info" | "warn" | "error"`
- `service`：`"football-api" | "football-worker" | "football-jobs"`（或自定义值）
- 其余业务字段展开在顶层，统一经过脱敏器处理。

---

## 3. 档位边界（`info` vs `debug`）

| 能力 | `info` 档（线上默认） | `debug` 档（排障开启） |
| :--- | :--- | :--- |
| 输出级别 | `info`、`warn`、`error`（丢弃所有 `debug`） | `debug`、`info`、`warn`、`error` 全部输出 |
| 后台去重折叠（`createDedupLog`） | **开启**（保持现有 10 分钟窗口折叠重复日志） | **关闭**（所有 tick / worker 日志逐条原样落盘） |
| Gateway HTTP 日志 | 保留 `gateway_request`（新增 `method`、`duration_ms`）与 `gateway_error` | 额外输出 `gateway_request_debug`（脱敏后的 `query`、`body`、`client_ip`、`status`、`duration_ms`、`response_code`） |
| Provider 上游调用 | 保留现有告警/错误/熔断/预算日志 | 额外输出 `provider_http_debug`（上游 `provider`、`method`、`url` 脱敏、`status`、`duration_ms`、`proxy_node`） |
| PostgreSQL 查询 | 保留现有 `pg_pool_error` / `pg_client_error` / 错误日志 | 额外输出 `pg_query_debug`（SQL 摘要前 200 字符、`param_count`、**禁止打印原始参数值**、`duration_ms`、`row_count`） |
| Worker / Tick 调度 | 保留现有启动/停止/policy/summary/error 日志 | 额外输出 `worker_wake_debug`（唤醒模式 `mode`、`delay_ms`、`wake_at`）与 `tick_step_debug`（单次 tick 耗时与模式） |

---

## 4. 强制脱敏与长度保护（两档统一生效）

新建纯函数 `sanitizeLogValue(value)`，所有日志在 `JSON.stringify` 前**必须**经过该函数：

1. **敏感 Key 脱敏**（键名转小写并去掉 `-`/`_` 后匹配，命中则值替换为 `"[REDACTED]"`）：
   - `authorization`、`xfootballproxytoken`、`xauthtoken`、`xapikey`、`cookie`、`setcookie`
   - `password`、`passwd`、`secret`、`token`、`accesstoken`、`refreshtoken`、`sessiontoken`、`passcode`、`apikey`、`appsecret`、`databaseurl`
   - 任何以 `secret`、`token`、`password`、`apikey` 结尾的字段名（例外：`token_count`、`max_tokens` 这类明显计数数值字段不误伤，或限定值为 string 时脱敏）。
2. **字符串内敏感模式脱敏**：
   - PostgreSQL 连接串：`postgres(ql)?://[^:@\s]+:[^@\s]+@` → `postgresql://[REDACTED]@`
   - Bearer Token：`Bearer\s+[A-Za-z0-9._~+/=-]+` → `Bearer [REDACTED]`
   - Telegram Bot Path：`/bot[^/?#\s]+` → `/bot[REDACTED]`
   - URL Query 敏感参数：`([?&](?:token|api_key|apikey|key|secret|password|code)=)[^&\s]+` → `$1[REDACTED]`
3. **防超大字段撑爆 & 循环引用保护**：
   - 单字符串超过 `4096` 字符时截断为前 `4096` 字符 + `"...[truncated]"`。
   - 嵌套深度超过 `8` 层替换为 `"[MaxDepth]"`；循环引用替换为 `"[Circular]"`；`Error` 对象序列化为 `{ name, message, stack }`（`stack` 仅在 `debug` 档或 `error` 级别保留，其余略过）。

---

## 5. 应用内切割、压缩与 10 天清理机制

### 5.1 文件路径与命名规则
- 活跃日志文件：`<FOOTBALL_LOG_DIR>/<service>.log`
- 归档压缩文件：`<FOOTBALL_LOG_DIR>/<service>-<YYYYMMDD-HHmmss>.log.gz`
- 同秒内发生多次切割（例如压测或单测小阈值）：依次追加 `-1`、`-2` 后缀：`<service>-<YYYYMMDD-HHmmss>-1.log.gz`

### 5.2 写入与 20MB 切割流程
1. **初始化**：
   - 若 `FOOTBALL_LOG_DIR` 为空：进入 **Console 模式**（`info`/`debug` 写 `process.stdout`，`warn`/`error` 写 `process.stderr`）。
   - 若 `FOOTBALL_LOG_DIR` 非空：执行 `mkdirSync(logDir, { recursive: true })` 并打开/探测 `<service>.log` 写入权限，获取当前文件字节数 `currentBytes`（不存在则为 0）。
   - **权限/IO 降级兜底**：若 `logDir` 创建或打开失败，向原始 `process.stderr` 打一条明确 JSON 错误（`event: "log_file_init_failed"`），自动降级为 Console 模式，**禁止导致主服务启动失败**。
   - 文件模式启用成功后，**只写文件，不写 stdout/stderr**。
   - 初始化完成后立即触发一次过期归档清理（异步/不阻塞启动）。
2. **写入与切割判定**：
   - 计算当前待写入行的 UTF-8 字节长度 `lineBytes = Buffer.byteLength(line, "utf8")`。
   - 若 `currentBytes > 0 && currentBytes + lineBytes > maxBytes`（默认 20MB）：
     1. 关闭当前文件描述符 `fd`；
     2. 计算北京时间归档基名 `<service>-<YYYYMMDD-HHmmss>`，检查目标 `.log` 和 `.log.gz` 是否已存在，存在则递增 `-1`、`-2`；
     3. 同步 `renameSync(activePath, rotatedLogPath)`；
     4. 立即以 `a` 模式重新打开 `activePath`，`currentBytes = 0`；
     5. 后台启动异步流式 gzip 压缩：`createReadStream(rotatedLogPath) -> createGzip() -> createWriteStream(gzTmpPath)`，完成后 `renameSync(gzTmpPath, gzFinalPath)` 并 `unlinkSync(rotatedLogPath)`；压缩任务登记到 `pendingCompressions: Set<Promise<void>>`；
     6. 压缩完成后触发一次过期归档清理。
   - 使用同步 `writeSync(fd, line)` 写入单行并累加 `currentBytes += lineBytes`（确保进程崩溃/退出前不丢最后几行日志；单行日志几十到几百字节写入耗时微秒级）。
3. **10 天过期清理规则**：
   - 扫描 `logDir` 下所有文件名，只处理严格匹配当前服务前缀的归档文件：
     `^<escapedService>-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.log\.gz$`
   - 按文件名中的北京时间（UTC+8）还原为毫秒时间戳 `fileTsMs = Date.UTC(y, m - 1, d, H, M, S) - 8 * 3600_000`。
   - 若 `nowMs - fileTsMs > retentionDays * 86_400_000`（默认 `10 * 86_400_000`），调用 `unlinkSync` 删除；单个文件删除异常捕获忽略，不影响主流程。
   - **绝不删除**活跃文件 `<service>.log`、其他服务的文件或无关文件。
4. **优雅关闭（`close()`）**：
   - `close()` 会先等待所有 `pendingCompressions` 完成（带 `5000ms` 超时保护），再关闭 `fd`。
   - `http.ts` 的 `shutdownGatewayServer`、`worker.ts` 的 `stop()`、`tick.ts` 的 `finally` 均需在收尾阶段调用 `close()`（或 `flushProcessLogger()`）。

---

## 6. 进程级统一接入方案（覆盖所有历史 `console.*`）

### 6.1 核心模块：`src/infrastructure/logger.ts`
需要导出以下接口与函数：
- `type LogLevel = "debug" | "info" | "warn" | "error"`
- `type LogConfigLevel = "info" | "debug"`
- `export interface AppLogger`:
  - `readonly level: LogConfigLevel`
  - `isDebugEnabled(): boolean`
  - `debug(entry: Record<string, unknown> | string): void`
  - `info(entry: Record<string, unknown> | string): void`
  - `warn(entry: Record<string, unknown> | string): void`
  - `error(entry: Record<string, unknown> | string): void`
  - `emit(level: LogLevel, entry: Record<string, unknown> | string): void`
  - `close(): Promise<void>`
- `export function formatBeijingTimestamp(date?: Date): string`
- `export function formatBeijingFileTimestamp(date?: Date): string`
- `export function sanitizeLogValue(value: unknown, options?: { keepStack?: boolean }): unknown`
- `export function parseLogConfig(env: Record<string, string | undefined>, defaultService: string): LogConfig`
- `export function createAppLogger(options: CreateAppLoggerOptions): AppLogger`
- `export function getProcessLogger(): AppLogger`（默认返回基于 `process.env` 的懒初始化/Console 实例；单测中不接管 `console`）
- `export function initProcessLogging(options: { defaultService: string; env?: Record<string, string | undefined> }): AppLogger`
  - 仅在各入口真正以独立进程运行（`isDirectRun()` 为 `true`）时调用。
  - 初始化 `AppLogger` 为全局进程 logger，并**桥接 `console.log` / `console.info` / `console.warn` / `console.error` / `console.debug`**：
    - `console.log` / `console.info` → `logger.info(...)`
    - `console.warn` → `logger.warn(...)`
    - `console.error` → `logger.error(...)`
    - `console.debug` → `logger.debug(...)`
    - 若传入单个字符串且以 `{` 开头并可 `JSON.parse` 为普通对象，则解析后直接作为结构化字段输出；否则拼装为 `{ message: util.format(...args) }`。
    - 返回的 `close()` 恢复原始 `console` 方法并等待压缩落盘。

> **为什么只在 `isDirectRun()` 中调用 `initProcessLogging`？**
> 这样既保证线上进程内所有 30+ 处历史 `console.log/warn/error` 100% 走文件、带北京时间、脱敏、20MB 切割，又**完全不破坏现有 4800+ 个 vitest 单测**中对 `console.log` / `console.error` 的 spy/mock 和输出断言！

### 6.2 各文件改造清单

| 文件 | 改造内容 |
| :--- | :--- |
| **`src/infrastructure/logger.ts`（新增）** | 完整实现配置解析、北京时间格式化、脱敏、20MB 切割 + 异步 gzip + 10 天按文件名时间戳清理、`AppLogger`、`initProcessLogging` |
| **`src/gateway/http.ts`** | 1. 在 `isDirectRun()` 分支最顶部调用 `const processLogger = initProcessLogging({ defaultService: "football-api" })`；<br>2. 在 `shutdownGatewayServer` / 退出路径 `finish()` 前调用 `await processLogger.close()`（确保不丢归档）；<br>3. HTTP 请求处理记录 `startedAt = Date.now()` 并传给 `handleGatewayRequest` 或在完成时记录 `debug` 细节（`gateway_request_debug`）。 |
| **`src/gateway/assemble.ts`** | 1. `logGateway` 增加 `method` 和 `duration_ms` 字段（保留原有 `event`/`request_id`/`path`/`status`/`code` 兼容既有单测）；<br>2. 当 `getProcessLogger().isDebugEnabled()` 时，额外打一条 `gateway_request_debug`（包含脱敏后的 `query`、`body`、`client_ip`、`method`、`path`、`status`、`duration_ms`、`response_code`）。 |
| **`src/jobs/worker.ts`** | 1. 在 `isDirectRun()` 分支最顶部调用 `const processLogger = initProcessLogging({ defaultService: "football-worker" })`；退出前 `await processLogger.close()`；<br>2. 仅在 `options.log === undefined` 且**非 `debug` 档**时启用 `createDedupLog`；**`debug` 档直接透传不折叠**；<br>3. 在 `debug` 档记录 `worker_wake_debug`（`mode`、`delay_ms`、`wake_at`）。 |
| **`src/jobs/tick.ts`** | 1. 在 `isDirectRun()` 分支最顶部调用 `const processLogger = initProcessLogging({ defaultService: "football-jobs" })`；`runJobsTick()` 结束前 `await processLogger.close()`；<br>2. 仅在 `options.log === undefined` 且**非 `debug` 档**时启用 `createDedupLog`；**`debug` 档不折叠**；<br>3. 在 `debug` 档记录 `tick_step_debug`（`mode`、`dry_run`、`duration_ms`、`exit_code`）。 |
| **`src/infrastructure/postgres-document-db.ts`** | 在 `createPostgresQueryFn` 执行 SQL 处，若 `getProcessLogger().isDebugEnabled()`，记录 `pg_query_debug`（`sql` 截断前 200 字、`param_count`、`duration_ms`、`row_count`；**绝不输出参数原始值**）。 |
| **`src/provider/registry.ts` / `src/provider/proxy-router.ts`（或上游 fetch 出口）** | 若 `getProcessLogger().isDebugEnabled()`，在向上游发请求完成后记录 `provider_http_debug`（`provider`、`method`、`url` 脱敏、`status`、`duration_ms`、`proxy_node`）。 |
| **`ops/vps/football.env.example`** | 增加日志策略配置段：`FOOTBALL_LOG_LEVEL=info`、`FOOTBALL_LOG_DIR=/var/log/football` 及可选参数注释。 |
| **`ops/vps/football.logrotate`** | 顶部注释标明已切换为应用内 20MB 实时切割 + gzip + 10 天清理，避免与系统 logrotate 双重切割冲突（若系统已部署 `/etc/logrotate.d/football`，运维需移除）。 |
| **`ops/vps/README.md`** | 补充 `/var/log/football` 建目录与属主赋权命令（`sudo mkdir -p /var/log/football && sudo chown neilxu:neilxu /var/log/football`）及切换 `debug`/`info` 重启说明。 |

---

## 7. 测试与验收标准

### 7.1 必须新增的单测（`src/infrastructure/logger.test.ts`）
1. **北京时间时间戳**：验证 `formatBeijingTimestamp` 与 `formatBeijingFileTimestamp` 固定按 UTC+8 输出，不受 `TZ=UTC` 影响。
2. **档位过滤**：
   - `info` 档：输出 `info`/`warn`/`error`，丢弃 `debug`；
   - `debug` 档：输出全部 4 个级别；
   - 非法 `FOOTBALL_LOG_LEVEL`：回退 `info` 并打一条 `warn`，不抛异常。
3. **强制脱敏**：验证 `Authorization`、`X-Football-Proxy-Token`、`password`、`api_key`、`database_url`、`Bearer ...`、`/bot123:abc/`、URL `?token=xxx`、循环引用与超长字符串截断。
4. **应用内 20MB（测试用小阈值）切割 + gzip 压缩**：
   - 写入超过 `maxBytes` 的日志，验证原文件被切割重命名为 `<service>-YYYYMMDD-HHmmss.log.gz`（合法 gzip，解压后内容完整无丢失），新活跃文件 `<service>.log` 继续写入；
   - 同秒多次切割验证 `-1`、`-2` 序号防覆盖；
   - 验证配置了 `logDir` 时**不向 stdout/stderr 输出**。
5. **10 天过期清理（按文件名时间戳）**：
   - 预置 11 天前的 `<service>-YYYYMMDD-HHmmss.log.gz`、9 天前的归档、活跃文件 `<service>.log` 以及其他服务的旧归档；
   - 触发启动/切割后，验证 **仅 11 天前的当前服务归档被删除**，其余文件完好。
6. **目录不可写降级**：传入只读/非法路径，验证不抛异常、自动降级到终端输出并打印 `log_file_init_failed`。
7. **Worker/Tick `debug` 档不去重**：验证 `FOOTBALL_LOG_LEVEL=debug` 时连续相同日志不再被 `createDedupLog` 折叠，`info` 档仍折叠。
8. **Console 桥接**：验证 `initProcessLogging` 接管 `console.log`/`console.warn`/`console.error` 后，旧调用自动带 `ts`/`level`/`service` 写入文件，且 `close()` 后正确还原 `console`。

### 7.2 验收命令
在 `/home/football` 下全部通过：
1. `npm run typecheck`
2. `npm run build`
3. `npm test`（全量测试通过，无回归）
4. 实测验证：临时目录模拟 `FOOTBALL_LOG_DIR=<tmp>` + `FOOTBALL_LOG_LEVEL=debug` + `FOOTBALL_LOG_MAX_BYTES=4096` 运行入口，确认只写文件、带北京时间、超阈值生成 `.log.gz` 且不打印到 stdout。

### 7.3 约束提醒
- **不要修改与日志策略无关的业务逻辑**。
- **不要改动任何已有的 `docs/` 文件或其他未跟踪目录**。
- **开发完成后不要 `git commit` 或 `git push`**，等待主 Agent 做 Code Review 审核。

---

## 8. Code Review 发现问题与修复方案（2026-12-20）

整体实现符合 v1.0 开发文档口径，单测与冒烟验证完整。审核发现 **2 个中低优先级缺陷（P2）**，请按以下口径直接修复并补齐对应单测：

### 问题 1（P2）：`src/gateway/http.ts` 关机异常时错误日志会绕过文件 logger
- **位置**：`src/gateway/http.ts`（`isDirectRun()` 中 `runGatewayEntrypoint` 的 `shutdown` 回调）
- **原因**：当前在 `shutdown` 的 `finally` 中提前调用了 `await processLogger.close()`（会还原 `console` 并关闭文件 `fd`）。当 `shutdownGatewayServer(server)` 抛错时，`runGatewayEntrypoint` 的错误处理路径会在 `shutdown` 返回后才调用 `deps.logError(...)`，导致 `gateway_entrypoint_error` 打到 stderr 而未写入 `football-api.log`。
- **修复方案**：
  - 将 `runGatewayEntrypoint` 的 `shutdown` 参数还原为直接传入 `shutdownGatewayServer`（不再在 `shutdown` 内部提前关闭 `processLogger`）；
  - 统一由 `exit` 回调在 `deps.logError` 之后执行 `void processLogger.close().finally(() => { process.exit(code); })` 负责收尾落盘。

### 问题 2（P2）：`src/infrastructure/logger.ts` 10 天清理未覆盖强杀遗留的未压缩归档
- **位置**：`src/infrastructure/logger.ts`（`cleanupExpiredArchives` 文件名匹配正则）
- **原因**：当前正则仅匹配 `\.log\.gz$`。若进程在 `renameSync` 切割后、异步 gzip 完成前被 `SIGKILL` 强杀，会遗留 `<service>-YYYYMMDD-HHmmss.log` 或 `.log.gz.tmp`，后续永远不会被 10 天清理回收。
- **修复方案**：
  - 将 `cleanupExpiredArchives` 中的归档正则修改为：
    `^${escapeRegExp(service)}-(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})(?:-\\d+)?\\.log(?:\\.gz(?:\\.tmp)?)?$`
  - 保持活跃文件 `<service>.log`（无时间戳后缀）与其他服务文件绝对不被删除；
  - 在 `src/infrastructure/logger.test.ts` 的 10 天清理用例中补充验证：超过 10 天的 `<service>-YYYYMMDD-HHmmss.log` 和 `.log.gz.tmp` 也会被正确清理。
