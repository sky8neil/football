import { describe, expect, it, vi } from "vitest";
import {
  JOBS_WORKER_TICK_TIMEOUT_MS,
  WORKER_ACTIVE_INTERVAL_MS,
  WORKER_MAX_IDLE_SLEEP_MS,
  WORKER_PRE_MATCH_WINDOW_MS,
  computeNextWakePlan,
  minuteDelay,
  settlementCheckDue,
  startJobsWorker,
  runJobsWorkerEntrypoint,
} from "./worker.js";
import type { JobsTickHandle, JobsTickResult } from "./tick.js";

const ENV = {
  FOOTBALL_ENVIRONMENT: "test",
  FOOTBALL_MATCH_CURSOR_SECRET: "worker-secret",
  FOOTBALL_REPOSITORY_BACKEND: "postgres",
  FOOTBALL_DATABASE_URL: "postgres://football:secret@127.0.0.1:1/football",
  FOOTBALL_DATABASE_SCHEMA: "football_vps07_worker",
  FOOTBALL_RESOURCE_NAMESPACE: "ft",
  FOOTBALL_WECHAT_APP_ID: "wx-test",
  FOOTBALL_WECHAT_APP_SECRET: "wx-secret",
  FOOTBALL_SESSION_TTL_SECONDS: "60",
};

function handleStub(): { handle: JobsTickHandle; close: ReturnType<typeof vi.fn> } {
  const close = vi.fn(async () => undefined);
  return {
    close,
    handle: {
      application: {
        repo: {
          matches: {
            findEarliestNextPollAt: vi.fn(async (after: Date) => new Date(after.getTime() + 25 * 60_000)),
          },
          leagueSeasons: {
            findEarliestChampionPollAt: vi.fn(async () => null),
          },
        },
      } as unknown as JobsTickHandle["application"],
      counter: {
        begin: vi.fn(),
        end: vi.fn(() => ({ read: 0, write: 0, by_collection: [] })),
        get active() { return false; },
      },
      close,
    },
  };
}

function timerHarness() {
  let callback: (() => void) | undefined;
  let delayMs: number | undefined;
  const setTimer = vi.fn((next: () => void, delay: number) => {
    callback = next;
    delayMs = delay;
    return { id: 1 };
  });
  const clearTimer = vi.fn();
  return {
    setTimer,
    clearTimer,
    get delayMs() { return delayMs; },
    fire() {
      if (callback === undefined) throw new Error("no timer scheduled");
      callback();
    },
  };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("jobs worker", () => {
  it("uses a 90s default watchdog timeout", () => {
    expect(JOBS_WORKER_TICK_TIMEOUT_MS).toBe(90_000);
  });

  it("aligns ticks to the next natural minute and runs the realtime tick", async () => {
    let nowMs = Date.parse("2026-12-02T00:00:12.000Z");
    const now = () => new Date(nowMs);
    const runTick = vi.fn(async (
      _handle: JobsTickHandle,
      _serverNow: Date,
    ): Promise<JobsTickResult> => ({ exitCode: 0 }));
    const stub = handleStub();
    const timers = timerHarness();
    const worker = await startJobsWorker({
      env: ENV,
      now,
      log: vi.fn(),
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    expect(timers.delayMs).toBe(48_050);
    nowMs = Date.parse("2026-12-02T00:01:00.050Z");
    timers.fire();
    await flush();

    expect(runTick).toHaveBeenCalledTimes(1);
    expect(runTick.mock.calls[0]?.[0]).toBe(stub.handle);
    expect(runTick.mock.calls[0]?.[1].toISOString()).toBe("2026-12-02T00:01:00.050Z");
    expect(timers.delayMs).toBe(60_000);

    await worker.stop();
  });

  it("defers to the next full minute instead of 1ms rescheduling when woken up at xx:xx:59.999", async () => {
    expect(minuteDelay(Date.parse("2026-12-02T00:00:59.999Z"))).toBe(60_051);
    expect(minuteDelay(Date.parse("2026-12-02T00:00:59.000Z"))).toBe(61_050);
    expect(minuteDelay(Date.parse("2026-12-02T00:00:58.999Z"))).toBe(1_051);
    expect(minuteDelay(Date.parse("2026-12-02T00:01:00.000Z"))).toBe(60_050);
    expect(minuteDelay(Date.parse("2026-12-02T00:01:00.049Z"))).toBe(60_001);
    expect(minuteDelay(Date.parse("2026-12-02T00:01:00.050Z"))).toBe(60_000);

    let nowMs = Date.parse("2026-12-02T00:00:12.000Z");
    const runTick = vi.fn(async (
      _handle: JobsTickHandle,
      _serverNow: Date,
    ): Promise<JobsTickResult> => ({ exitCode: 0 }));
    const stub = handleStub();
    const timers = timerHarness();
    const log = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    expect(timers.delayMs).toBe(48_050);

    // 模拟极端提前唤醒到 xx:xx:59.999：不得算出 1ms 重复调度，顺延到下下个整分 (+50ms)。
    nowMs = Date.parse("2026-12-02T00:00:59.999Z");
    timers.fire();
    await flush();

    expect(runTick).toHaveBeenCalledTimes(1);
    expect(timers.delayMs).toBe(60_051);
    expect(log).not.toHaveBeenCalledWith({
      event: "jobs_worker_tick_skipped",
      reason: "previous_tick_running",
    });

    // 常规提前 1ms 唤醒（相对于 +50ms 目标落在 00:02:00.049）：仍跨过 00.000 边界且对齐到 00:03:00.050。
    nowMs = Date.parse("2026-12-02T00:02:00.049Z");
    timers.fire();
    await flush();

    expect(runTick).toHaveBeenCalledTimes(2);
    expect(runTick.mock.calls[1]?.[1].toISOString()).toBe("2026-12-02T00:02:00.049Z");
    expect(timers.delayMs).toBe(60_001);

    await worker.stop();
  });

  it("skips a due minute while the previous tick is still running", async () => {
    let nowMs = Date.parse("2026-12-02T00:00:50.000Z");
    let resolveTick: ((result: JobsTickResult) => void) | undefined;
    const runTick = vi.fn(() => new Promise<JobsTickResult>((resolve) => {
      resolveTick = resolve;
    }));
    const stub = handleStub();
    const timers = timerHarness();
    const log = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    nowMs = Date.parse("2026-12-02T00:01:00.000Z");
    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(1);

    nowMs = Date.parse("2026-12-02T00:02:00.000Z");
    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      event: "jobs_worker_tick_skipped",
      reason: "previous_tick_running",
    });

    resolveTick?.({ exitCode: 0 });
    await flush();
    await worker.stop();
  });

  it("reschedules after a timer tick overlaps a manual runOnce", async () => {
    let nowMs = Date.parse("2026-12-02T00:00:50.000Z");
    let resolveTick: ((result: JobsTickResult) => void) | undefined;
    const runTick = vi.fn()
      .mockImplementationOnce(() => new Promise<JobsTickResult>((resolve) => {
        resolveTick = resolve;
      }))
      .mockResolvedValue({ exitCode: 0 });
    const stub = handleStub();
    const timers = timerHarness();
    const log = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    const manual = worker.runOnce(new Date(nowMs));
    await flush();
    expect(runTick).toHaveBeenCalledTimes(1);

    nowMs = Date.parse("2026-12-02T00:01:00.000Z");
    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      event: "jobs_worker_tick_skipped",
      reason: "previous_tick_running",
    });
    expect(timers.setTimer).toHaveBeenCalledTimes(2);
    expect(timers.delayMs).toBe(minuteDelay(nowMs));

    resolveTick?.({ exitCode: 0 });
    await manual;
    await flush();

    nowMs = Date.parse("2026-12-02T00:02:00.000Z");
    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(2);

    await worker.stop();
  });

  it("fails the process when a tick hangs past the timeout instead of skipping forever", async () => {
    let nowMs = Date.parse("2026-12-02T00:00:50.000Z");
    let resolveTick: ((result: JobsTickResult) => void) | undefined;
    const runTick = vi.fn(() => new Promise<JobsTickResult>((resolve) => {
      resolveTick = resolve;
    }));
    const stub = handleStub();
    const timers = timerHarness();
    const tickTimers = timerHarness();
    const log = vi.fn();
    const onFatal = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      tickTimeoutMs: 90_000,
      setTickTimeout: tickTimers.setTimer,
      clearTickTimeout: tickTimers.clearTimer,
      onFatal,
    });

    nowMs = Date.parse("2026-12-02T00:01:00.000Z");
    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(1);
    expect(tickTimers.delayMs).toBe(90_000);

    tickTimers.fire();
    await flush();

    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(onFatal.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(log).toHaveBeenCalledWith({
      event: "jobs_worker_tick_timeout",
      timeout_ms: 90_000,
    });
    expect(timers.clearTimer).not.toHaveBeenCalled();
    expect(timers.setTimer).toHaveBeenCalledTimes(1);

    resolveTick?.({ exitCode: 0 });
    await flush();
    await worker.stop();
    expect(stub.close).toHaveBeenCalledTimes(1);
  });

  it("clears the tick timeout after a normal tick so a stale deadline cannot fail the worker", async () => {
    let nowMs = Date.parse("2026-12-02T00:00:50.000Z");
    const runTick = vi.fn(async (): Promise<JobsTickResult> => ({ exitCode: 0 }));
    const stub = handleStub();
    const timers = timerHarness();
    const tickTimers = timerHarness();
    const onFatal = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log: vi.fn(),
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      tickTimeoutMs: 5_000,
      setTickTimeout: tickTimers.setTimer,
      clearTickTimeout: tickTimers.clearTimer,
      onFatal,
    });

    nowMs = Date.parse("2026-12-02T00:01:00.000Z");
    timers.fire();
    await flush();

    expect(runTick).toHaveBeenCalledTimes(1);
    expect(tickTimers.delayMs).toBe(5_000);
    expect(tickTimers.clearTimer).toHaveBeenCalledTimes(1);

    tickTimers.fire();
    await flush();
    expect(onFatal).not.toHaveBeenCalled();

    await worker.stop();
  });

  it("keeps the minute loop alive after a tick throws", async () => {
    let nowMs = Date.parse("2026-12-02T00:00:30.000Z");
    const runTick = vi.fn()
      .mockRejectedValueOnce(new Error("provider exploded"))
      .mockResolvedValueOnce({ exitCode: 0 });
    const stub = handleStub();
    const timers = timerHarness();
    const log = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    nowMs = Date.parse("2026-12-02T00:01:00.000Z");
    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      event: "jobs_worker_tick_error",
      message: "provider exploded",
    });

    nowMs = Date.parse("2026-12-02T00:02:00.000Z");
    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(2);

    await worker.stop();
  });

  it("waits for the active tick and closes the pool once on stop", async () => {
    let resolveTick: ((result: JobsTickResult) => void) | undefined;
    const runTick = vi.fn(() => new Promise<JobsTickResult>((resolve) => {
      resolveTick = resolve;
    }));
    const stub = handleStub();
    const timers = timerHarness();
    const log = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date("2026-12-02T00:00:50.000Z"),
      log,
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(1);

    const stopping = worker.stop();
    await flush();
    expect(timers.clearTimer).not.toHaveBeenCalled();
    expect(stub.close).not.toHaveBeenCalled();

    resolveTick?.({ exitCode: 0 });
    await stopping;
    expect(stub.close).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({ event: "jobs_worker_stopped" });
  });

  it("turns SIGTERM into a graceful stop and exit code 0", async () => {
    const stop = vi.fn(async () => undefined);
    const signals = new Map<NodeJS.Signals, () => void>();
    const exit = vi.fn();
    const logError = vi.fn();
    runJobsWorkerEntrypoint({
      start: async () => ({ runOnce: vi.fn(), stop }),
      onceSignal: (signal, listener) => {
        signals.set(signal, listener);
      },
      exit,
      logError,
    });
    await flush();

    signals.get("SIGTERM")?.();
    await flush();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(logError).not.toHaveBeenCalled();
  });
describe("computeNextWakePlan", () => {
  const NOW_MS = Date.parse("2026-12-02T03:00:00.050Z");
  const activeDelay = minuteDelay(NOW_MS);

  function plan(overrides: Parameters<typeof computeNextWakePlan>[0] extends infer T ? Partial<T> : never = {}) {
    return computeNextWakePlan({ nowMs: NOW_MS, ...overrides });
  }

  it("无未来比赛、无封冠、无结算时睡满 30 分钟", () => {
    expect(plan()).toMatchObject({
      mode: "idle",
      delayMs: WORKER_MAX_IDLE_SLEEP_MS,
    });
    expect(plan({ nextMatchPollAt: new Date(NOW_MS + 3 * 60 * 60_000) })).toMatchObject({
      mode: "idle",
      delayMs: WORKER_MAX_IDLE_SLEEP_MS,
    });
  });

  it("下一场比赛在 38 分钟后时睡 8 分钟，卡在赛前 30 分钟切高频", () => {
    expect(plan({ nextMatchPollAt: new Date(NOW_MS + 38 * 60_000) })).toEqual({
      mode: "idle",
      delayMs: 8 * 60_000,
      wakeAtMs: NOW_MS + 8 * 60_000,
    });
    expect(WORKER_PRE_MATCH_WINDOW_MS).toBe(30 * 60_000);
  });

  it("下一场比赛在 25 分钟内时进入 1 分钟活跃档", () => {
    expect(plan({ nextMatchPollAt: new Date(NOW_MS + 25 * 60_000) })).toMatchObject({
      mode: "active",
      delayMs: activeDelay,
    });
    expect(WORKER_ACTIVE_INTERVAL_MS).toBe(60_000);
  });

  it("10 分钟后的封冠重试按点醒来，不睡满 30 分钟", () => {
    expect(plan({ nextChampionPollAt: new Date(NOW_MS + 10 * 60_000) })).toMatchObject({
      mode: "idle",
      delayMs: 10 * 60_000,
    });
  });

  it("已到期或立即到期的封冠轮询进入 1 分钟活跃档", () => {
    expect(plan({ nextChampionPollAt: new Date(NOW_MS - 60_000) })).toMatchObject({
      mode: "active",
      delayMs: activeDelay,
    });
    expect(plan({ nextChampionPollAt: new Date(NOW_MS) })).toMatchObject({
      mode: "active",
      delayMs: activeDelay,
    });
  });

  it("本轮报错、待结算或查询失败时保持 1 分钟活跃档", () => {
    expect(plan({ exitCode: 1 })).toMatchObject({ mode: "active", delayMs: activeDelay });
    expect(plan({ settlementPending: true })).toMatchObject({ mode: "active", delayMs: activeDelay });
    expect(plan({ forceActive: true })).toMatchObject({ mode: "active", delayMs: activeDelay });
  });

  it("下一比赛为空但仍有封冠重试时取两者最早值", () => {
    expect(plan({
      nextMatchPollAt: null,
      nextChampionPollAt: new Date(NOW_MS + 45 * 60_000),
    })).toMatchObject({ mode: "idle", delayMs: WORKER_MAX_IDLE_SLEEP_MS });
  });

  it("结算兜底截止时间参与最小候选，不越过 30 分钟检查窗口", () => {
    const lastSettlementCheckAt = NOW_MS - 29 * 60_000;
    expect(plan({
      settlementDueAt: lastSettlementCheckAt + WORKER_MAX_IDLE_SLEEP_MS,
    })).toMatchObject({ mode: "idle", delayMs: 60_000 });
  });
});

describe("settlementCheckDue", () => {
  const LAST_MS = Date.parse("2026-12-02T03:00:00.200Z");

  it("上次结算结束晚于整分 200ms 时，下一次整分唤醒仍会触发结算检查", () => {
    expect(settlementCheckDue(LAST_MS, Date.parse("2026-12-02T03:29:00.199Z"))).toBe(false);
    expect(settlementCheckDue(LAST_MS, Date.parse("2026-12-02T03:29:00.200Z"))).toBe(true);
    expect(settlementCheckDue(LAST_MS, Date.parse("2026-12-02T03:30:00.050Z"))).toBe(true);
  });

  it("首次检查、待结算或时钟异常时立即检查", () => {
    expect(settlementCheckDue(null, LAST_MS)).toBe(true);
    expect(settlementCheckDue(LAST_MS, LAST_MS, true)).toBe(true);
    expect(settlementCheckDue(Number.NaN, LAST_MS)).toBe(true);
  });
});

describe("jobs worker heartbeat", () => {
  function result(overrides: Partial<JobsTickResult> = {}): JobsTickResult {
    return {
      exitCode: 0,
      worker: {
        didWork: false,
        settlementChecked: true,
        settlementHadWork: false,
      },
      summary: {
        ran: [],
        failed: [],
        settlements: { attempted: 0 },
        db_ops: { read: 1, write: 1 },
        duration_ms: 4,
        error_categories: {},
      },
      ...overrides,
    };
  }

  async function runOneTick(tickResult: JobsTickResult, options: { idle?: boolean } = {}) {
    let nowMs = Date.parse("2026-12-02T03:00:12.000Z");
    const timers = timerHarness();
    const log = vi.fn();
    const stub = handleStub();
    if (options.idle === true) {
      (stub.handle.application.repo.matches as { findEarliestNextPollAt: unknown }).findEarliestNextPollAt =
        vi.fn(async () => null);
    }
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick: vi.fn(async () => tickResult),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    nowMs = Date.parse("2026-12-02T03:01:00.050Z");
    timers.fire();
    await flush();
    return { log, timers, worker };
  }

  it("空闲唤醒只打印 1 行心跳，不打印 timer_summary", async () => {
    const { log, worker } = await runOneTick(result(), { idle: true });
    const heartbeats = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .filter((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeats).toHaveLength(1);
    expect(heartbeats[0]).toMatchObject({
      event: "jobs_worker_heartbeat",
      mode: "idle",
      worked: false,
      db_ops: 2,
      duration_ms: 4,
      next_wake_in_ms: WORKER_MAX_IDLE_SLEEP_MS,
    });
    expect(log.mock.calls.some(([entry]) => (entry as Record<string, unknown>).event === "timer_summary")).toBe(false);
    await worker.stop();
  });

  it("有活唤醒标记 worked=true 并保持动态唤醒", async () => {
    const { log, worker } = await runOneTick(result({
      worker: {
        didWork: true,
        settlementChecked: true,
        settlementHadWork: true,
        dueMatchPoll: { bucket: "ran", due: 1, polled: 1, updated: 1, frozen: 1, deferred: 0, recheckChecked: 0, errors: 0 },
      },
    }));
    const heartbeat = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeat).toMatchObject({
      mode: "active",
      worked: true,
      next_wake_in_ms: minuteDelay(Date.parse("2026-12-02T03:01:00.050Z")),
    });
    await worker.stop();
  });

  it("到期复查失败时即使本轮无其它错误也按一分钟重试", async () => {
    const { log, timers, worker } = await runOneTick(result({
      exitCode: 0,
      worker: {
        didWork: true,
        settlementChecked: false,
        settlementHadWork: false,
        dueMatchPoll: {
          bucket: "ran",
          due: 1,
          polled: 0,
          updated: 0,
          frozen: 0,
          deferred: 0,
          recheckChecked: 1,
          recheckErrors: 1,
          errors: 0,
        },
      },
    }), { idle: true });
    const heartbeat = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeat).toMatchObject({
      mode: "active",
      worked: true,
      next_wake_in_ms: minuteDelay(Date.parse("2026-12-02T03:01:00.050Z")),
    });
    expect(timers.delayMs).toBe(minuteDelay(Date.parse("2026-12-02T03:01:00.050Z")));
    await worker.stop();
  });

  it("二次确认失败时即使本轮无其它错误也按一分钟重试", async () => {
    const { log, timers, worker } = await runOneTick(result({
      exitCode: 0,
      worker: {
        didWork: true,
        settlementChecked: false,
        settlementHadWork: false,
        dueMatchPoll: {
          bucket: "ran",
          due: 1,
          polled: 1,
          updated: 1,
          frozen: 1,
          deferred: 0,
          recheckChecked: 0,
          recheckErrors: 0,
          secondConfirmChecked: 0,
          secondConfirmErrors: 1,
          errors: 0,
        },
      },
    }), { idle: true });
    const heartbeat = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeat).toMatchObject({
      mode: "active",
      worked: true,
      next_wake_in_ms: minuteDelay(Date.parse("2026-12-02T03:01:00.050Z")),
    });
    expect(timers.delayMs).toBe(minuteDelay(Date.parse("2026-12-02T03:01:00.050Z")));
    await worker.stop();
  });

  it("纯空闲场景睡满 30 分钟（:00 -> :30）且唤醒时触发结算兜底检查", async () => {
    const firstTickAt = Date.parse("2026-12-02T03:00:00.050Z");
    const secondTickAt = Date.parse("2026-12-02T03:30:00.050Z");
    let nowMs = Date.parse("2026-12-02T02:59:12.000Z");
    const timers = timerHarness();
    const log = vi.fn();
    const findSettlementTodos = vi.fn(async () => []);
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "ft",
      repo: {
        matches: {
          findDueByNextPollAt: vi.fn(async () => []),
          findEarliestNextPollAt: vi.fn(async () => null),
          findSettlementTodos,
          findById: vi.fn(async () => null),
        },
        leagueSeasons: {
          findEarliestChampionPollAt: vi.fn(async () => null),
        },
        settlements: {
          findByStatus: vi.fn(async () => []),
          findByMatch: vi.fn(async () => []),
        },
        rankings: { findAll: vi.fn(async () => []) },
        jobLocks: {
          acquire: vi.fn(async () => true),
          release: vi.fn(async () => undefined),
          renew: vi.fn(async () => true),
          isHeldBy: vi.fn(async () => true),
        },
      },
      log,
      providerSources: { sources: [], sync_leagues: new Set<string>(), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
      },
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as JobsTickHandle["application"];
    const stub = handleStub();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => ({
        application: runtime,
        counter: stub.handle.counter,
        close: stub.close,
      }),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    nowMs = firstTickAt;
    timers.fire();
    await flush();

    expect(findSettlementTodos).toHaveBeenCalledTimes(1);
    expect(timers.delayMs).toBe(WORKER_MAX_IDLE_SLEEP_MS);
    const heartbeats1 = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .filter((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeats1[0]).toMatchObject({
      mode: "idle",
      worked: false,
      next_wake_in_ms: WORKER_MAX_IDLE_SLEEP_MS,
      next_wake_at: new Date(secondTickAt).toISOString(),
    });

    expect(settlementCheckDue(firstTickAt, secondTickAt)).toBe(true);
    nowMs = secondTickAt;
    timers.fire();
    await flush();

    expect(findSettlementTodos).toHaveBeenCalledTimes(2);
    expect(timers.delayMs).toBe(WORKER_MAX_IDLE_SLEEP_MS);
    const heartbeats2 = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .filter((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeats2[1]).toMatchObject({
      mode: "idle",
      worked: false,
      next_wake_in_ms: WORKER_MAX_IDLE_SLEEP_MS,
      next_wake_at: new Date(secondTickAt + WORKER_MAX_IDLE_SLEEP_MS).toISOString(),
    });
    await worker.stop();
  });

  it("异步唤醒查询结束后再读取当前时间计算心跳和延迟", async () => {
    let nowMs = Date.parse("2026-12-02T03:00:12.000Z");
    const queryDoneAt = Date.parse("2026-12-02T03:01:07.000Z");
    const timers = timerHarness();
    const log = vi.fn();
    const stub = handleStub();
    (stub.handle.application.repo.matches as { findEarliestNextPollAt: unknown }).findEarliestNextPollAt =
      vi.fn(async () => {
        nowMs = queryDoneAt;
        return null;
      });
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick: vi.fn(async () => result()),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    nowMs = Date.parse("2026-12-02T03:01:00.050Z");
    timers.fire();
    await flush();

    const expectedWakeAt = Date.parse("2026-12-02T03:31:00.050Z");
    const heartbeat = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeat).toMatchObject({
      at: new Date(queryDoneAt).toISOString(),
      next_wake_in_ms: expectedWakeAt - queryDoneAt,
      next_wake_at: new Date(expectedWakeAt).toISOString(),
    });
    expect(timers.delayMs).toBe(expectedWakeAt - queryDoneAt);
    await worker.stop();
  });

  it("tick 执行期间到期的比赛不会被严格未来查询排除，仍立即活跃", async () => {
    const tickStartedAt = Date.parse("2026-12-02T03:01:00.050Z");
    const queryDoneAt = Date.parse("2026-12-02T03:05:00.000Z");
    const dueAt = new Date("2026-12-02T03:02:00.000Z");
    let nowMs = Date.parse("2026-12-02T03:00:12.000Z");
    const timers = timerHarness();
    const log = vi.fn();
    const stub = handleStub();
    const findAfter: Date[] = [];
    (stub.handle.application.repo.matches as { findEarliestNextPollAt: unknown }).findEarliestNextPollAt =
      vi.fn(async (after: Date) => {
        findAfter.push(after);
        return dueAt.getTime() > after.getTime() ? dueAt : null;
      });
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick: vi.fn(async () => {
        nowMs = queryDoneAt;
        return result();
      }),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    nowMs = tickStartedAt;
    timers.fire();
    await flush();

    expect(findAfter[0]?.getTime()).toBeLessThanOrEqual(tickStartedAt);
    const heartbeat = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeat).toMatchObject({
      mode: "active",
      next_wake_in_ms: minuteDelay(queryDoneAt),
    });
    expect(timers.delayMs).toBe(minuteDelay(queryDoneAt));
    await worker.stop();
  });

  it("唤醒查询永久卡住时复用 tick 超时失败退出并停止排程", async () => {
    let nowMs = Date.parse("2026-12-02T03:00:12.000Z");
    const timers = timerHarness();
    const tickTimers = timerHarness();
    const log = vi.fn();
    const onFatal = vi.fn();
    const stub = handleStub();
    (stub.handle.application.repo.matches as { findEarliestNextPollAt: unknown }).findEarliestNextPollAt =
      vi.fn(() => new Promise<Date | null>(() => undefined));
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick: vi.fn(async () => result()),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      tickTimeoutMs: 90_000,
      setTickTimeout: tickTimers.setTimer,
      clearTickTimeout: tickTimers.clearTimer,
      onFatal,
    });

    nowMs = Date.parse("2026-12-02T03:01:00.050Z");
    timers.fire();
    await flush();

    expect(tickTimers.delayMs).toBe(90_000);
    tickTimers.fire();
    await flush();

    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      event: "jobs_worker_tick_timeout",
      timeout_ms: 90_000,
    });
    expect(timers.setTimer).toHaveBeenCalledTimes(1);
    expect(timers.clearTimer).not.toHaveBeenCalled();
    await worker.stop();
    expect(stub.close).toHaveBeenCalledTimes(1);
  });

  it("长 due poll 也不会把两次实际结算检查推到超过 30 分钟", async () => {
    const firstTickAt = Date.parse("2026-12-02T03:01:00.050Z");
    let nowMs = Date.parse("2026-12-02T03:00:12.000Z");
    const timers = timerHarness();
    const log = vi.fn();
    const order: string[] = [];
    const settlementCheckTimes: number[] = [];
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "ft",
      repo: {
        matches: {
          findDueByNextPollAt: vi.fn(async () => {
            // 模拟一次耗时 5 分钟的长比赛轮询。
            nowMs += 5 * 60_000;
            order.push("due_poll");
            return [];
          }),
          findEarliestNextPollAt: vi.fn(async () => null),
          findSettlementTodos: vi.fn(async () => {
            settlementCheckTimes.push(nowMs);
            order.push("settlement");
            return [];
          }),
          findById: vi.fn(async () => null),
        },
        settlements: {
          findByStatus: vi.fn(async () => []),
          findByMatch: vi.fn(async () => []),
        },
        rankings: { findAll: vi.fn(async () => []) },
        jobLocks: {
          acquire: vi.fn(async () => true),
          release: vi.fn(async () => undefined),
          renew: vi.fn(async () => true),
          isHeldBy: vi.fn(async () => true),
        },
      },
      log,
      providerSources: { sources: [], sync_leagues: new Set<string>(), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
      },
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as JobsTickHandle["application"];
    const stub = handleStub();
    const handle: JobsTickHandle = {
      application: runtime,
      counter: stub.handle.counter,
      close: stub.close,
    };
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => handle,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    nowMs = firstTickAt;
    timers.fire();
    await flush();

    expect(order.slice(0, 2)).toEqual(["settlement", "due_poll"]);
    expect(settlementCheckTimes).toHaveLength(1);

    nowMs += timers.delayMs!;
    timers.fire();
    await flush();

    expect(settlementCheckTimes).toHaveLength(2);
    expect(order.slice(2, 4)).toEqual(["settlement", "due_poll"]);
    expect(settlementCheckTimes[1]! - settlementCheckTimes[0]!).toBeLessThanOrEqual(
      WORKER_MAX_IDLE_SLEEP_MS,
    );

    await worker.stop();
  });

  it("长 provider 场景下按需结算兜底仍在 provider 之前执行", async () => {
    const firstTickAt = Date.parse("2026-12-02T03:01:00.050Z");
    let nowMs = Date.parse("2026-12-02T03:00:12.000Z");
    const timers = timerHarness();
    const log = vi.fn();
    const order: string[] = [];
    const settlementCheckTimes: number[] = [];
    let providerDelayApplied = false;
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "ft",
      repo: {
        matches: {
          findDueByNextPollAt: vi.fn(async () => {
            // 模拟一次耗时 5 分钟的长比赛轮询。
            nowMs += 5 * 60_000;
            order.push("due_poll");
            return [];
          }),
          findEarliestNextPollAt: vi.fn(async () => null),
          findSettlementTodos: vi.fn(async () => {
            settlementCheckTimes.push(nowMs);
            order.push("settlement");
            return [];
          }),
          findById: vi.fn(async () => null),
        },
        settlements: {
          findByStatus: vi.fn(async () => []),
          findByMatch: vi.fn(async () => []),
        },
        rankings: { findAll: vi.fn(async () => []) },
        jobLocks: {
          acquire: vi.fn(async () => true),
          release: vi.fn(async () => undefined),
          renew: vi.fn(async () => true),
          isHeldBy: vi.fn(async () => true),
        },
      },
      log,
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
      },
      providerDispatcher: {
        run: vi.fn(async () => {
          if (!providerDelayApplied) {
            // 模拟一次耗时 20 分钟的 provider 同步。
            providerDelayApplied = true;
            nowMs += 20 * 60_000;
          }
          order.push("provider");
          return { kind: "completed" };
        }),
      },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as JobsTickHandle["application"];
    const stub = handleStub();
    const handle: JobsTickHandle = {
      application: runtime,
      counter: stub.handle.counter,
      close: stub.close,
    };
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => handle,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    nowMs = firstTickAt;
    timers.fire();
    await flush();

    expect(order.slice(0, 2)).toEqual(["settlement", "provider"]);
    expect(settlementCheckTimes).toHaveLength(1);

    nowMs += timers.delayMs!;
    timers.fire();
    await flush();

    expect(settlementCheckTimes).toHaveLength(2);
    expect(settlementCheckTimes[1]! - settlementCheckTimes[0]!).toBeLessThanOrEqual(
      WORKER_MAX_IDLE_SLEEP_MS,
    );

    await worker.stop();
  });

  it("长 tick 后从 tick 开始时间记录结算检查，避免超过 30 分钟窗口", async () => {
    const tickStartedAt = Date.parse("2026-12-02T03:01:00.050Z");
    const tickEndAt = Date.parse("2026-12-02T03:11:00.000Z");
    let nowMs = Date.parse("2026-12-02T03:00:12.000Z");
    const timers = timerHarness();
    const log = vi.fn();
    const stub = handleStub();
    (stub.handle.application.repo.matches as { findEarliestNextPollAt: unknown }).findEarliestNextPollAt =
      vi.fn(async () => null);
    (stub.handle.application.repo.leagueSeasons as { findEarliestChampionPollAt: unknown }).findEarliestChampionPollAt =
      vi.fn(async () => null);
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date(nowMs),
      log,
      assemble: async () => stub.handle,
      runTick: vi.fn(async () => {
        nowMs = tickEndAt;
        return result();
      }),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    nowMs = tickStartedAt;
    timers.fire();
    await flush();

    const expectedDueAt = tickStartedAt + WORKER_MAX_IDLE_SLEEP_MS;
    const heartbeat = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "jobs_worker_heartbeat");
    expect(heartbeat).toMatchObject({
      mode: "idle",
      next_wake_in_ms: expectedDueAt - tickEndAt,
    });
    expect(timers.delayMs).toBe(expectedDueAt - tickEndAt);
    await worker.stop();
  });
});


  it("fails stop with non-zero semantics when active tick exceeds the stop budget and still closes resources", async () => {
    const runTick = vi.fn(() => new Promise<JobsTickResult>(() => undefined));
    const stub = handleStub();
    const timers = timerHarness();
    const log = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date("2026-12-02T00:00:50.000Z"),
      log,
      assemble: async () => stub.handle,
      runTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      stopTimeoutMs: 30,
    });
    timers.fire();
    await flush();
    await expect(worker.stop()).rejects.toThrow("worker shutdown timed out");
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "worker_shutdown_timeout", timeout_ms: 30 }));
    expect(stub.close).toHaveBeenCalledTimes(1);
    await expect(worker.stop()).rejects.toThrow("worker shutdown timed out");
    expect(log.mock.calls.filter(([entry]) => (entry as Record<string, unknown>).event === "jobs_worker_stopped")).toHaveLength(1);
  });

  it("emits worker_tick_summary and debug schedule decisions through the dedup downstream", async () => {
    const timers = timerHarness();
    const log = vi.fn();
    const stub = handleStub();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date("2026-12-02T00:00:50.000Z"),
      log,
      assemble: async () => stub.handle,
      runTick: vi.fn(async () => ({ exitCode: 0 })),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    timers.fire();
    await flush();
    const events = log.mock.calls.map(([entry]) => (entry as Record<string, unknown>).event);
    expect(events).toContain("worker_tick_summary");
    expect(events).toContain("worker_schedule_decision");
    await worker.stop();
  });

  it("MA-R06 bounds hung closeHandle and combined hung tick+closeHandle within single stopTimeoutMs budget", async () => {
    const hungTick = vi.fn(() => new Promise<JobsTickResult>(() => undefined));
    const stub = handleStub();
    stub.close.mockImplementation(() => new Promise<void>(() => undefined));
    const timers = timerHarness();
    const log = vi.fn();
    const worker = await startJobsWorker({
      env: ENV,
      now: () => new Date("2026-12-02T00:00:50.000Z"),
      log,
      assemble: async () => stub.handle,
      runTick: hungTick,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      stopTimeoutMs: 50,
    });
    timers.fire();
    await flush();
    const started = Date.now();
    await expect(worker.stop()).rejects.toThrow(/timed out/i);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(stub.close).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "worker_shutdown_timeout", stage: expect.any(String) }));

    // 仅 closeHandle 挂起也必须在 stopTimeoutMs 内超时退出且不重复 close
    const stub2 = handleStub();
    stub2.close.mockImplementation(() => new Promise<void>(() => undefined));
    const worker2 = await startJobsWorker({
      env: ENV,
      now: () => new Date("2026-12-02T00:00:50.000Z"),
      log: vi.fn(),
      assemble: async () => stub2.handle,
      runTick: vi.fn(async () => ({ exitCode: 0 })),
      setTimer: timerHarness().setTimer,
      clearTimer: timerHarness().clearTimer,
      stopTimeoutMs: 50,
    });
    const started2 = Date.now();
    await expect(worker2.stop()).rejects.toThrow(/timed out/i);
    expect(Date.now() - started2).toBeLessThan(1_000);
    expect(stub2.close).toHaveBeenCalledTimes(1);
  });
});
