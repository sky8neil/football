import { describe, expect, it } from "vitest";
import { createDedupLog, logSignature, type DedupLogEntry } from "./log-dedup.js";

function entry(overrides: Partial<DedupLogEntry> = {}): DedupLogEntry {
  return {
    event: "jobs_worker_tick_error",
    message: "database is down",
    at: "2026-12-03T12:00:00.000Z",
    duration_ms: 12,
    ...overrides,
  };
}

describe("logSignature", () => {
  it("忽略时间戳与耗时字段，键顺序不影响签名", () => {
    expect(logSignature(entry({ duration_ms: 1, at: "2026-12-03T12:00:01.000Z" })))
      .toBe(logSignature(entry({ duration_ms: 999, at: "2026-12-03T12:10:01.000Z" })));
    expect(logSignature({ event: "x", a: 1 })).toBe(logSignature({ a: 1, event: "x" }));
  });

  it("保留业务字段差异", () => {
    expect(logSignature(entry({ message: "a" }))).not.toBe(logSignature(entry({ message: "b" })));
  });
});

describe("createDedupLog", () => {
  it("连续 5 条同签名只输出前 2 条，flush 时补发汇总", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), { now: () => nowMs });

    for (let index = 0; index < 5; index += 1) {
      nowMs += 1_000;
      log(entry({ at: new Date(nowMs).toISOString(), duration_ms: index }));
    }
    expect(output).toHaveLength(2);

    log.flush();
    expect(output).toHaveLength(3);
    expect(output[2]).toEqual({
      event: "log_suppressed",
      suppressed_count: 3,
      window_ms: 10 * 60_000,
      last_at: new Date(nowMs).toISOString(),
      sample: { event: "jobs_worker_tick_error", message: "database is down" },
    });
  });

  it("出现不同签名时先补发汇总，再输出新日志", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), { now: () => nowMs });

    log(entry());
    log(entry());
    log(entry());
    log({ event: "jobs_worker_heartbeat", mode: "idle" });

    expect(output.map((item) => item.event)).toEqual([
      "jobs_worker_tick_error",
      "jobs_worker_tick_error",
      "log_suppressed",
      "jobs_worker_heartbeat",
    ]);
    expect(output[2]).toMatchObject({ event: "log_suppressed", suppressed_count: 1 });
  });

  it("同签名超过 10 分钟窗口时补发汇总并输出当前条", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), { now: () => nowMs });

    log(entry());
    log(entry());
    nowMs += 11 * 60_000;
    log(entry({ at: new Date(nowMs).toISOString() }));

    expect(output.map((item) => item.event)).toEqual([
      "jobs_worker_tick_error",
      "jobs_worker_tick_error",
      "log_suppressed",
      "jobs_worker_tick_error",
    ]);
    expect(output[2]).toMatchObject({ event: "log_suppressed", suppressed_count: 1 });
  });

  it("flush 后重复调用不会重复输出汇总", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), { now: () => nowMs });

    log(entry());
    log(entry());
    log(entry());
    log.flush();
    log.flush();

    expect(output.filter((item) => item.event === "log_suppressed")).toHaveLength(1);
  });

  it("生命周期事件不被折叠，并会先冲刷未输出的汇总", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), { now: () => nowMs });

    log(entry());
    log(entry());
    log(entry());
    log({ event: "jobs_worker_started", mode: "realtime" });
    log({ event: "jobs_worker_stopped" });
    log({ event: "jobs_worker_stopped" });

    expect(output.map((item) => item.event)).toEqual([
      "jobs_worker_tick_error",
      "jobs_worker_tick_error",
      "log_suppressed",
      "jobs_worker_started",
      "jobs_worker_stopped",
      "jobs_worker_stopped",
    ]);
  });
});
