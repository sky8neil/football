import { describe, expect, it, vi } from "vitest";
import { minuteDelay, startJobsWorker, runJobsWorkerEntrypoint } from "./worker.js";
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
      application: {} as JobsTickHandle["application"],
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
      tickTimeoutMs: 150_000,
      setTickTimeout: tickTimers.setTimer,
      clearTickTimeout: tickTimers.clearTimer,
      onFatal,
    });

    nowMs = Date.parse("2026-12-02T00:01:00.000Z");
    timers.fire();
    await flush();
    expect(runTick).toHaveBeenCalledTimes(1);
    expect(tickTimers.delayMs).toBe(150_000);

    tickTimers.fire();
    await flush();

    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(onFatal.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(log).toHaveBeenCalledWith({
      event: "jobs_worker_tick_timeout",
      timeout_ms: 150_000,
    });
    expect(timers.clearTimer).toHaveBeenCalledTimes(1);
    expect(timers.setTimer).toHaveBeenCalledTimes(2);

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
    expect(timers.clearTimer).toHaveBeenCalledTimes(1);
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
});
