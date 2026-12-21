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
  it("忽略时间戳、耗时与 sync_job_id/request_id 字段，键顺序不影响签名", () => {
    expect(logSignature(entry({
      duration_ms: 1,
      at: "2026-12-03T12:00:01.000Z",
      sync_job_id: "job-1",
      request_id: "req-1",
    }))).toBe(logSignature(entry({
      duration_ms: 999,
      at: "2026-12-03T12:10:01.000Z",
      sync_job_id: "job-2",
      request_id: "req-2",
    })));
    expect(logSignature({ event: "x", a: 1 })).toBe(logSignature({ a: 1, event: "x" }));
  });

  it("保留 match_id 与业务字段差异，不同比赛不会互相折叠", () => {
    expect(logSignature(entry({ message: "a" }))).not.toBe(logSignature(entry({ message: "b" })));
    expect(logSignature(entry({ match_id: "m-1" }))).not.toBe(logSignature(entry({ match_id: "m-2" })));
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

  it("交错事件（A -> B -> A -> B -> A -> B）可分别折叠，flush 时补发汇总", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), { now: () => nowMs });

    for (let i = 0; i < 4; i += 1) {
      nowMs += 1_000;
      log(entry({ event: "event_a", match_id: "m1", at: new Date(nowMs).toISOString() }));
      nowMs += 1_000;
      log(entry({ event: "event_b", match_id: "m2", at: new Date(nowMs).toISOString() }));
    }

    expect(output.map((item) => item.event)).toEqual([
      "event_a",
      "event_b",
      "event_a",
      "event_b",
    ]);

    log.flush();
    const summaries = output.filter((item) => item.event === "log_suppressed");
    expect(summaries).toHaveLength(2);
    expect(summaries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: "log_suppressed",
        suppressed_count: 2,
        sample: expect.objectContaining({ event: "event_a", match_id: "m1" }),
      }),
      expect.objectContaining({
        event: "log_suppressed",
        suppressed_count: 2,
        sample: expect.objectContaining({ event: "event_b", match_id: "m2" }),
      }),
    ]));
  });

  it("同签名超过 10 分钟窗口时补发汇总并输出新窗口第一条", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), { now: () => nowMs });

    log(entry());
    log(entry());
    log(entry({ at: new Date(nowMs + 1_000).toISOString() }));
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

  it("超过 maxKeys 时按 lastSeenMs 淘汰最旧键并先 flush 其汇总", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), { now: () => nowMs, maxKeys: 2 });

    nowMs += 1_000;
    log({ event: "evt", match_id: "m1" });
    log({ event: "evt", match_id: "m1" });
    log({ event: "evt", match_id: "m1" }); // suppressed 1, lastSeen = t+1s

    nowMs += 5_000;
    log({ event: "evt", match_id: "m2" }); // lastSeen = t+6s

    nowMs += 5_000;
    log({ event: "evt", match_id: "m3" }); // triggers LRU eviction of m1

    expect(output).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: "log_suppressed",
        suppressed_count: 1,
        sample: expect.objectContaining({ event: "evt", match_id: "m1" }),
      }),
    ]));
    expect(output[output.length - 1]).toEqual({ event: "evt", match_id: "m3" });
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

  it("shouldDrop 过滤 level:debug 后不占用 maxKeys 槽位且不产生 info 级 log_suppressed", () => {
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item), {
      now: () => nowMs,
      maxKeys: 2,
      shouldDrop: (item) => item.level === "debug",
    });

    log({ event: "info_event", match_id: "m1" });
    log({ event: "info_event", match_id: "m1" });
    log({ event: "info_event", match_id: "m1" }); // suppressed 1 in bucket m1

    // 大量不同 match_id 的 debug 事件被前置丢弃，不会把 m1 挤出 2 槽 LRU
    for (let i = 0; i < 10; i += 1) {
      nowMs += 1_000;
      log({ event: "due_match_poll_observe_failed", level: "debug", match_id: `dbg-${i}` });
      log({ event: "due_match_poll_observe_failed", level: "debug", match_id: `dbg-${i}` });
      log({ event: "due_match_poll_observe_failed", level: "debug", match_id: `dbg-${i}` });
    }

    // 确认 m1 仍在桶内（未被淘汰），因此此时尚未提前 flush
    expect(output.filter((item) => item.event === "log_suppressed")).toHaveLength(0);
    expect(output.filter((item) => item.event === "due_match_poll_observe_failed")).toHaveLength(0);

    log.flush();
    const summaries = output.filter((item) => item.event === "log_suppressed");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      event: "log_suppressed",
      suppressed_count: 1,
      sample: { event: "info_event", match_id: "m1" },
    });
  });

  it("未配置 shouldDrop 时，debug 样本折叠后的 log_suppressed 仍保留 level:debug 兜底", () => {
    const output: DedupLogEntry[] = [];
    const log = createDedupLog((item) => output.push(item));

    log({ event: "provider_quota_observed", level: "debug", source_id: "bsd" });
    log({ event: "provider_quota_observed", level: "debug", source_id: "bsd" });
    log({ event: "provider_quota_observed", level: "debug", source_id: "bsd" });
    log.flush();

    const summary = output.find((item) => item.event === "log_suppressed");
    expect(summary).toMatchObject({
      event: "log_suppressed",
      level: "debug",
      suppressed_count: 1,
    });
  });
});
