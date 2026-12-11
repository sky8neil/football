import { describe, expect, it, vi, afterEach } from "vitest";
import { MatchStatus, SettlementStatus } from "./enums.js";
import {
  DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS,
  MIN_LIVE_PROTECTION_HOURS,
  computeEffectiveFreezeBefore,
  isKickoffBeforeFreezeLine,
  isSettledTerminalMatch,
  isTerminalMatch,
  isTerminalMatchFrozen,
  resolveHistoricalFreezePolicy,
} from "./historical-match-freeze.js";

const HOUR_MS = 60 * 60_000;
const SERVER_NOW = new Date("2026-12-11T12:00:00.000Z");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveHistoricalFreezePolicy", () => {
  it("默认 48 小时且无绝对截止线", () => {
    expect(resolveHistoricalFreezePolicy({})).toEqual({
      bufferHours: DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS,
      explicitFreezeBefore: null,
    });
  });

  it("读取合法环境变量", () => {
    expect(resolveHistoricalFreezePolicy({
      FOOTBALL_HISTORICAL_FREEZE_BUFFER_HOURS: "72",
      FOOTBALL_HISTORY_FREEZE_BEFORE: "2026-12-10T00:00:00.000Z",
    })).toEqual({
      bufferHours: 72,
      explicitFreezeBefore: new Date("2026-12-10T00:00:00.000Z"),
    });
  });

  it("非法缓冲小时数 fail-closed 回退默认值", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveHistoricalFreezePolicy({ FOOTBALL_HISTORICAL_FREEZE_BUFFER_HOURS: "999" }).bufferHours)
      .toBe(DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS);
    expect(resolveHistoricalFreezePolicy({ FOOTBALL_HISTORICAL_FREEZE_BUFFER_HOURS: "abc" }).bufferHours)
      .toBe(DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS);
    expect(warn).toHaveBeenCalled();
  });

  it("非法绝对截止时间回退为 null", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveHistoricalFreezePolicy({
      FOOTBALL_HISTORY_FREEZE_BEFORE: "not-a-date",
    }).explicitFreezeBefore).toBeNull();
    expect(warn).toHaveBeenCalled();
  });
});

describe("computeEffectiveFreezeBefore", () => {
  it("仅滚动线：serverNow - bufferHours", () => {
    expect(computeEffectiveFreezeBefore(SERVER_NOW, {
      bufferHours: 48,
      explicitFreezeBefore: null,
    }).toISOString()).toBe(new Date(SERVER_NOW.getTime() - 48 * HOUR_MS).toISOString());
  });

  it("显式截止线较晚时取较晚值", () => {
    const explicit = new Date("2026-12-10T06:00:00.000Z");
    expect(computeEffectiveFreezeBefore(SERVER_NOW, {
      bufferHours: 48,
      explicitFreezeBefore: explicit,
    }).toISOString()).toBe(explicit.toISOString());
  });

  it("显式截止线过旧时仍取滚动线，不误伤更多比赛", () => {
    const rolling = new Date(SERVER_NOW.getTime() - 48 * HOUR_MS);
    expect(computeEffectiveFreezeBefore(SERVER_NOW, {
      bufferHours: 48,
      explicitFreezeBefore: new Date("2026-12-01T00:00:00.000Z"),
    }).toISOString()).toBe(rolling.toISOString());
  });

  it("近 12 小时开球保护下限会覆盖过于靠后的显式截止线", () => {
    const liveProtection = new Date(SERVER_NOW.getTime() - MIN_LIVE_PROTECTION_HOURS * HOUR_MS);
    expect(computeEffectiveFreezeBefore(SERVER_NOW, {
      bufferHours: 48,
      explicitFreezeBefore: new Date(SERVER_NOW.getTime() - HOUR_MS),
    }).toISOString()).toBe(liveProtection.toISOString());
  });
});

describe("isKickoffBeforeFreezeLine", () => {
  const policy = { bufferHours: 48, explicitFreezeBefore: null };

  it("早于冻结线为 true，晚于为 false", () => {
    expect(isKickoffBeforeFreezeLine(new Date(SERVER_NOW.getTime() - 49 * HOUR_MS), SERVER_NOW, policy)).toBe(true);
    expect(isKickoffBeforeFreezeLine(new Date(SERVER_NOW.getTime() - 47 * HOUR_MS), SERVER_NOW, policy)).toBe(false);
  });

  it("缺失或非法开球时间不触发冻结", () => {
    expect(isKickoffBeforeFreezeLine(null, SERVER_NOW, policy)).toBe(false);
    expect(isKickoffBeforeFreezeLine(undefined, SERVER_NOW, policy)).toBe(false);
    expect(isKickoffBeforeFreezeLine(new Date(Number.NaN), SERVER_NOW, policy)).toBe(false);
  });
});

describe("isTerminalMatch / isTerminalMatchFrozen", () => {
  const policy = { bufferHours: 48, explicitFreezeBefore: null };
  const base = {
    match_status: MatchStatus.Finished,
    settlement_status: SettlementStatus.Settled,
    result_version: 1,
    kickoff_at: new Date(SERVER_NOW.getTime() - 72 * HOUR_MS),
    settled_at: new Date(SERVER_NOW.getTime() - 70 * HOUR_MS),
  };

  it("已完赛 + 已结算 + 早于冻结线 → 冻结", () => {
    expect(isTerminalMatch(base)).toBe(true);
    expect(isTerminalMatchFrozen(base, SERVER_NOW, policy)).toBe(true);
  });

  it("cancelled / abandoned 视为终态", () => {
    expect(isTerminalMatch({ ...base, match_status: MatchStatus.Cancelled })).toBe(true);
    expect(isTerminalMatch({ ...base, match_status: MatchStatus.Abandoned })).toBe(true);
  });

  it("finished 但无结果且未结算/作废 → 非终态", () => {
    const waiting = {
      ...base,
      settlement_status: SettlementStatus.Waiting,
      result_version: 0,
    };
    expect(isTerminalMatch(waiting)).toBe(false);
    expect(isTerminalMatchFrozen(waiting, SERVER_NOW, policy)).toBe(false);
  });

  it("开球较近但结算已超 24 小时 → 仍按终态封存", () => {
    const recentKickoff = {
      ...base,
      kickoff_at: new Date(SERVER_NOW.getTime() - 30 * HOUR_MS),
      settled_at: new Date(SERVER_NOW.getTime() - 25 * HOUR_MS),
    };
    expect(isTerminalMatchFrozen(recentKickoff, SERVER_NOW, policy)).toBe(true);
  });

  it("scheduled 历史比赛不按终态封存", () => {
    expect(isTerminalMatchFrozen({
      ...base,
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
      result_version: 0,
      settled_at: null,
    }, SERVER_NOW, policy)).toBe(false);
  });

  it("isSettledTerminalMatch 仅认 finished + result_version > 0 + settled/voided", () => {
    expect(isSettledTerminalMatch(base)).toBe(true);
    expect(isSettledTerminalMatch({ ...base, settlement_status: SettlementStatus.Voided })).toBe(true);
    expect(isSettledTerminalMatch({ ...base, result_version: 0 })).toBe(false);
    expect(isSettledTerminalMatch({ ...base, settlement_status: SettlementStatus.Waiting })).toBe(false);
  });
});
