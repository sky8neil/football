import { describe, expect, it } from "vitest";
import {
  CHAMPION_POLL_BACKOFF_MS,
  CHAMPION_POLL_INTERVAL_MS,
  CHAMPION_POLL_TIMEOUT_MS,
  applyChampionPollResult,
  isChampionPollDue,
  nextChampionPollDelayMs,
  planChampionPoll,
  type ChampionPollState,
} from "./champion-poll.js";

const NOW = new Date("2026-05-24T12:00:00.000Z");

function completed(
  overrides: Partial<
    ChampionPollState & {
      champion_poll_started_at?: Date | null;
      champion_poll_attempts?: number;
    }
  > = {},
): ChampionPollState & {
  champion_poll_started_at?: Date | null;
  champion_poll_attempts?: number;
} {
  return {
    completion_status: "completed",
    champion_status: "none",
    champion_source: null,
    champion_next_poll_at: null,
    ...overrides,
  };
}

describe("planChampionPoll", () => {
  it("completion_status 为 open 时不查", () => {
    expect(
      planChampionPoll(completed({ completion_status: "open" }), NOW),
    ).toEqual({ action: "none", reason: "not_completed" });
  });

  it("champion_source 为 manual 时不查，即使 champion_status 是 none", () => {
    expect(
      planChampionPoll(
        completed({ champion_source: "manual", champion_status: "none" }),
        NOW,
      ),
    ).toEqual({ action: "none", reason: "manual_override" });
  });

  it("champion_status 为 confirmed 时不查", () => {
    expect(
      planChampionPoll(completed({ champion_status: "confirmed" }), NOW),
    ).toEqual({ action: "none", reason: "confirmed" });
  });

  it("champion_status 为 needs_review 时不查", () => {
    expect(
      planChampionPoll(completed({ champion_status: "needs_review" }), NOW),
    ).toEqual({ action: "none", reason: "needs_review" });
  });

  it("champion_next_poll_at 是未来时间时不查", () => {
    expect(
      planChampionPoll(
        completed({
          champion_status: "polling",
          champion_next_poll_at: new Date(NOW.getTime() + 1),
        }),
        NOW,
      ),
    ).toEqual({ action: "none", reason: "not_due" });
  });

  it("champion_next_poll_at 为 null 时立刻查", () => {
    expect(
      planChampionPoll(completed({ champion_next_poll_at: null }), NOW),
    ).toEqual({ action: "query" });
  });

  it("champion_next_poll_at 正好等于 now 时查", () => {
    expect(
      planChampionPoll(
        completed({
          champion_status: "polling",
          champion_next_poll_at: new Date(NOW.getTime()),
        }),
        NOW,
      ),
    ).toEqual({ action: "query" });
  });
});

describe("isChampionPollDue", () => {
  it("completed 且 champion_next_poll_at 为 null 时返回 true", () => {
    expect(isChampionPollDue(completed({ champion_next_poll_at: null }), NOW)).toBe(true);
  });

  it("completed 且 champion_next_poll_at 为到期 Date（<= now）时返回 true", () => {
    expect(
      isChampionPollDue(
        completed({
          champion_status: "polling",
          champion_next_poll_at: new Date(NOW.getTime()),
        }),
        NOW,
      ),
    ).toBe(true);
    expect(
      isChampionPollDue(
        completed({
          champion_status: "polling",
          champion_next_poll_at: new Date(NOW.getTime() - 1),
        }),
        NOW,
      ),
    ).toBe(true);
  });

  it("champion_next_poll_at 为未来 Date 时返回 false", () => {
    expect(
      isChampionPollDue(
        completed({
          champion_status: "polling",
          champion_next_poll_at: new Date(NOW.getTime() + 1),
        }),
        NOW,
      ),
    ).toBe(false);
  });

  it("champion_source 为 manual 时返回 false", () => {
    expect(
      isChampionPollDue(
        completed({ champion_source: "manual", champion_next_poll_at: null }),
        NOW,
      ),
    ).toBe(false);
  });

  it("champion_status 为 confirmed 时返回 false", () => {
    expect(
      isChampionPollDue(
        completed({ champion_status: "confirmed", champion_next_poll_at: null }),
        NOW,
      ),
    ).toBe(false);
  });

  it("champion_status 为 needs_review 时返回 false", () => {
    expect(
      isChampionPollDue(
        completed({ champion_status: "needs_review", champion_next_poll_at: null }),
        NOW,
      ),
    ).toBe(false);
  });

  it("completion_status 为 open 时返回 false", () => {
    expect(
      isChampionPollDue(
        completed({ completion_status: "open", champion_next_poll_at: null }),
        NOW,
      ),
    ).toBe(false);
  });
});

describe("applyChampionPollResult", () => {
  it("拿到队名时 confirmed，写入 wikidata，next_poll_at 为 null", () => {
    expect(
      applyChampionPollResult(
        completed({
          champion_poll_started_at: new Date("2026-05-24T10:00:00.000Z"),
          champion_poll_attempts: 4,
        }),
        "  Arsenal  ",
        NOW,
      ),
    ).toEqual({
      champion_status: "confirmed",
      champion_team_name: "Arsenal",
      champion_source: "wikidata",
      champion_next_poll_at: null,
    });
  });

  it("传入结构化冠军与 qid 时一并写入 champion_wikidata_qid (CR-V03-11)", () => {
    expect(
      applyChampionPollResult(
        completed(),
        { team_name: "  阿森纳  ", qid: "Q9617" },
        NOW,
      ),
    ).toEqual({
      champion_status: "confirmed",
      champion_team_name: "阿森纳",
      champion_source: "wikidata",
      champion_wikidata_qid: "Q9617",
      champion_next_poll_at: null,
    });
  });

  it("第一次失败时 polling，补上 poll_started_at，attempts 为 1", () => {
    expect(applyChampionPollResult(completed(), null, NOW)).toEqual({
      champion_status: "polling",
      champion_poll_started_at: NOW,
      champion_poll_attempts: 1,
      champion_next_poll_at: new Date(NOW.getTime() + CHAMPION_POLL_INTERVAL_MS),
    });
  });

  it("失败但已有 poll_started_at 且未满 72 小时：保持 started_at，attempts 递增，并按阶梯退避", () => {
    const started = new Date(NOW.getTime() - 60 * 60 * 1000);
    expect(
      applyChampionPollResult(
        completed({
          champion_status: "polling",
          champion_poll_started_at: started,
          champion_poll_attempts: 3,
        }),
        "   ",
        NOW,
      ),
    ).toEqual({
      champion_status: "polling",
      champion_poll_attempts: 4,
      champion_next_poll_at: new Date(NOW.getTime() + CHAMPION_POLL_BACKOFF_MS[3]!),
    });
  });

  it("失败且已超过 72 小时：needs_review，next_poll_at 为 null", () => {
    const started = new Date(NOW.getTime() - CHAMPION_POLL_TIMEOUT_MS);
    expect(
      applyChampionPollResult(
        completed({
          champion_status: "polling",
          champion_poll_started_at: started,
          champion_poll_attempts: 8,
        }),
        "",
        NOW,
      ),
    ).toEqual({
      champion_status: "needs_review",
      champion_next_poll_at: null,
    });
  });
});

describe("nextChampionPollDelayMs", () => {
  it("按失败次数返回 10m / 30m / 1h / 3h，之后保持 3h", () => {
    expect(nextChampionPollDelayMs(1)).toBe(10 * 60_000);
    expect(nextChampionPollDelayMs(2)).toBe(30 * 60_000);
    expect(nextChampionPollDelayMs(3)).toBe(60 * 60_000);
    expect(nextChampionPollDelayMs(4)).toBe(3 * 60 * 60_000);
    expect(nextChampionPollDelayMs(9)).toBe(3 * 60 * 60_000);
    expect(nextChampionPollDelayMs(0)).toBe(CHAMPION_POLL_BACKOFF_MS[0]);
  });
});

describe("applyChampionPollResult 连续失败退避序列", () => {
  it("连续失败依次后推 10m、30m、1h、3h", () => {
    let attempts = 0;
    const delays = [];
    for (let index = 0; index < 4; index += 1) {
      attempts += 1;
      delays.push(nextChampionPollDelayMs(attempts));
    }
    expect(delays).toEqual([10 * 60_000, 30 * 60_000, 60 * 60_000, 3 * 60 * 60_000]);
  });

  it("即使 attempts 很大，72 小时超时仍优先转 needs_review", () => {
    const started = new Date(NOW.getTime() - CHAMPION_POLL_TIMEOUT_MS - 1);
    expect(
      applyChampionPollResult(
        completed({
          champion_status: "polling",
          champion_poll_started_at: started,
          champion_poll_attempts: 100,
        }),
        null,
        NOW,
      ),
    ).toEqual({
      champion_status: "needs_review",
      champion_next_poll_at: null,
    });
  });
});
