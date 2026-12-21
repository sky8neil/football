import { describe, expect, it, vi } from "vitest";
import type { CloudBaseDb, CloudBaseDocument } from "./cloudbase-db.js";
import {
  CloudBaseTelegramAlertStateStore,
  InMemoryTelegramAlertStateStore,
  TELEGRAM_ALERT_STATE_ID,
  TelegramAlertService,
  formatCstDate,
  formatCstMonthDayTime,
  formatDurationMinutesZh,
  formatDurationMsZh,
  resolveMatchDisplayLabel,
  type TelegramAlertSender,
} from "./telegram-alert.js";
import { createProxyRouter } from "../provider/proxy-router.js";
import { InMemoryProviderUsageStore, ProviderBudget } from "../provider/budget.js";
import { loadProviderSources } from "../provider/sources.js";

const FAKE_BOT_TOKEN = "123456:FAKE-BOT-TOKEN-TEST";
const FAKE_PROXY_TOKEN = "fake-proxy-token-1234567890";
const FAKE_API_KEY = "fake-provider-api-key-xyz";
const FAKE_DB_URL = "postgres://user:fakepass@127.0.0.1:5432/football";

function createMockSender(options: {
  configured?: boolean;
  sendImpl?: (text: string, opts?: { timeoutMs?: number | undefined }) => Promise<boolean>;
} = {}): {
  sender: TelegramAlertSender;
  messages: string[];
  timeouts: Array<number | undefined>;
} {
  const messages: string[] = [];
  const timeouts: Array<number | undefined> = [];
  const configured = options.configured ?? true;
  const sender: TelegramAlertSender = {
    hasTelegramConfig: () => configured,
    sendTelegramText: vi.fn(async (text: string, opts?: { timeoutMs?: number | undefined }) => {
      timeouts.push(opts?.timeoutMs);
      if (options.sendImpl !== undefined) {
        const result = await options.sendImpl(text, opts);
        if (result) messages.push(text);
        return result;
      }
      messages.push(text);
      return true;
    }),
  };
  return { sender, messages, timeouts };
}

class MemoryCloudBaseDb implements CloudBaseDb {
  readonly docs = new Map<string, CloudBaseDocument>();
  readonly ops: Array<{ op: "get" | "add" | "update"; collection: string; id: string }> = [];

  async get(collection: string, id: string): Promise<CloudBaseDocument | null> {
    this.ops.push({ op: "get", collection, id });
    const row = this.docs.get(`${collection}/${id}`);
    return row === undefined ? null : structuredClone(row);
  }

  async add(collection: string, id: string, document: CloudBaseDocument): Promise<void> {
    this.ops.push({ op: "add", collection, id });
    this.docs.set(`${collection}/${id}`, structuredClone({ ...document, _id: id }));
  }

  async update(collection: string, id: string, document: CloudBaseDocument): Promise<void> {
    this.ops.push({ op: "update", collection, id });
    const key = `${collection}/${id}`;
    const existing = this.docs.get(key) ?? { _id: id };
    this.docs.set(key, structuredClone({ ...existing, ...document, _id: id }));
  }

  async query(): Promise<CloudBaseDocument[]> {
    return [];
  }

  async count(): Promise<number> {
    return 0;
  }

  async transaction<T>(work: (transactionDb: CloudBaseDb) => Promise<T>): Promise<T> {
    return work(this);
  }
}

function assertPureChineseAndNoUtcLeak(text: string): void {
  expect(text).not.toMatch(/\b(scheduled|live|finished|postponed|cancelled|abandoned|post_finish_verify|stale_recovery|prod|staging|preprod)\b/i);
  expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  expect(text).not.toMatch(/Z\b/);
  expect(text).not.toContain("+08:00");
}

describe("TelegramAlertService formatting helpers", () => {
  it("formats Beijing time and human durations in Simplified Chinese", () => {
    expect(formatCstDate(new Date("2026-12-20T16:30:00.000Z"))).toBe("2026-12-21");
    expect(formatCstMonthDayTime(new Date("2026-12-19T17:00:00.000Z"))).toBe("12-20 01:00");
    expect(formatCstMonthDayTime(new Date("2026-12-22T00:00:00.000Z"))).toBe("12-22 08:00");
    expect(formatDurationMsZh(90_000)).toBe("1 分钟");
    expect(formatDurationMsZh(45_000)).toBe("45 秒");
    expect(formatDurationMinutesZh(25)).toBe("25 分钟");
    expect(formatDurationMinutesZh(260)).toBe("4 小时 20 分钟");
    expect(formatDurationMinutesZh(120)).toBe("2 小时");
  });

  it("formats all 5 alert categories and recoveries in Simplified Chinese without English status or UTC suffixes", async () => {
    const mock = createMockSender();
    const service = new TelegramAlertService({
      sender: mock.sender,
      stateStore: new InMemoryTelegramAlertStateStore(),
      env: { FOOTBALL_ENVIRONMENT: "staging" },
    });

    await service.notifyMatchManualNeeded({
      matchId: "m-1",
      leagueId: "coupe_de_france",
      matchLabel: "科斯讷 vs 欧塞尔",
      kickoffAt: new Date("2026-12-19T17:00:00.000Z"),
      matchStatus: "finished_no_score",
      serverNow: new Date("2026-12-20T01:00:00.000Z"),
    });
    await service.notifyMatchResolved({
      matchId: "m-1",
      homeScore: 0,
      awayScore: 0,
      serverNow: new Date("2026-12-20T02:00:00.000Z"),
    });
    await service.notifySettlementHealth({
      waitingOver30m: 6,
      openBlockingAnomalies: 10,
      blockingMatchIds: ["b-1", "b-2"],
      matchLabels: { "b-1": "巴列卡诺 vs 马拉加", "b-2": "诺丁汉森林 vs 埃弗顿" },
      oldestWaitingMinutes: 260,
      alert: true,
      serverNow: new Date("2026-12-20T02:15:00.000Z"),
    });
    await service.notifySettlementHealth({
      waitingOver30m: 0,
      openBlockingAnomalies: 0,
      blockingMatchIds: [],
      oldestWaitingMinutes: null,
      alert: false,
      serverNow: new Date("2026-12-20T03:00:00.000Z"),
    });
    await service.notifyWorkerDegraded({
      consecutiveDegradedTicks: 3,
      skippedProxyAllDown: 1,
      serverNow: new Date("2026-12-20T03:10:00.000Z"),
    });
    await service.notifyWorkerRecovered({
      previousDegradedTicks: 12,
      serverNow: new Date("2026-12-20T03:20:00.000Z"),
    });
    await service.notifyProviderQuotaExhausted({
      sourceId: "af",
      resetAt: new Date("2026-12-22T00:00:00.000Z"),
      serverNow: new Date("2026-12-21T02:00:00.000Z"),
    });
    await service.notifyWorkerTickTimeout({
      timeoutMs: 90_000,
      serverNow: new Date("2026-12-21T02:30:00.000Z"),
    });

    expect(mock.messages).toHaveLength(8);
    for (const msg of mock.messages) {
      assertPureChineseAndNoUtcLeak(msg);
      expect(msg).toContain("预生产");
    }

    expect(mock.messages[0]).toContain("【需人工录比分】法国杯");
    expect(mock.messages[0]).toContain("12-20 01:00 开球");
    expect(mock.messages[0]).toContain("已完赛缺比分");
    expect(mock.messages[1]).toContain("【已自动补齐】法国杯");
    expect(mock.messages[1]).toContain("0-0");
    expect(mock.messages[2]).toContain("【结算阻塞提醒】");
    expect(mock.messages[2]).toContain("巴列卡诺 vs 马拉加、诺丁汉森林 vs 埃弗顿");
    expect(mock.messages[2]).toContain("4 小时 20 分钟");
    expect(mock.messages[3]).toContain("【结算阻塞已清空】");
    expect(mock.messages[4]).toContain("【抓取服务降级】");
    expect(mock.messages[4]).toContain("海外代理不可用");
    expect(mock.messages[5]).toContain("【抓取服务已恢复】");
    expect(mock.messages[5]).toContain("12 轮");
    expect(mock.messages[6]).toContain("【数据源额度用光】");
    expect(mock.messages[6]).toContain("API-Football 兜底");
    expect(mock.messages[6]).toContain("12-22 08:00（北京时间）");
    expect(mock.messages[7]).toContain("【后台任务卡死重启】");
    expect(mock.messages[7]).toContain("超过 90 秒");
    expect(mock.timeouts[7]).toBe(2_000);
  });
});

describe("TelegramAlertService dedupe and daily 09:00 CST reminders", () => {
  it("sends immediately once, skips 08:59 next day, sends one merged reminder at 09:00, skips 09:30, and clears on resolve", async () => {
    const mock = createMockSender();
    const stateStore = new InMemoryTelegramAlertStateStore();
    const service = new TelegramAlertService({
      sender: mock.sender,
      stateStore,
      env: { FOOTBALL_ENVIRONMENT: "staging" },
    });

    const day1AlertTime = new Date("2026-12-20T00:15:00.000Z"); // 12-20 08:15 CST
    await expect(service.notifyMatchManualNeeded({
      matchId: "m-1",
      leagueId: "coupe_de_france",
      matchLabel: "科斯讷 vs 欧塞尔",
      kickoffAt: new Date("2026-12-19T17:00:00.000Z"),
      matchStatus: "finished_no_score",
      serverNow: day1AlertTime,
    })).resolves.toBe(true);

    // Same match triggered again on Day 1 -> suppressed
    await expect(service.notifyMatchManualNeeded({
      matchId: "m-1",
      leagueId: "coupe_de_france",
      matchLabel: "科斯讷 vs 欧塞尔",
      kickoffAt: new Date("2026-12-19T17:00:00.000Z"),
      matchStatus: "finished_no_score",
      serverNow: new Date("2026-12-20T00:45:00.000Z"),
    })).resolves.toBe(false);

    // Second unresolved match discovered on Day 1
    await expect(service.notifyMatchManualNeeded({
      matchId: "m-2",
      leagueId: "copa_del_rey",
      matchLabel: "巴列卡诺 vs 马拉加",
      kickoffAt: new Date("2026-12-19T19:00:00.000Z"),
      matchStatus: "provider_result_pending",
      serverNow: new Date("2026-12-20T00:50:00.000Z"),
    })).resolves.toBe(true);

    // Day 1 09:30 CST -> already alerted on Day 1, do not remind
    await expect(service.maybeSendDailyMatchReminders(new Date("2026-12-20T01:30:00.000Z"))).resolves.toBe(false);

    // Day 2 08:59 CST -> before 09:00, do not send
    await expect(service.maybeSendDailyMatchReminders(new Date("2026-12-21T00:59:00.000Z"))).resolves.toBe(false);

    // Day 2 09:00 CST -> sends ONE merged reminder containing both matches
    await expect(service.maybeSendDailyMatchReminders(new Date("2026-12-21T01:00:00.000Z"))).resolves.toBe(true);
    expect(mock.messages).toHaveLength(3);
    expect(mock.messages[2]).toContain("【每日 09:00 未解决比赛提醒】共 2 场");
    expect(mock.messages[2]).toContain("科斯讷 vs 欧塞尔");
    expect(mock.messages[2]).toContain("巴列卡诺 vs 马拉加");

    // Day 2 09:30 CST -> must NOT resend on same CST date
    await expect(service.maybeSendDailyMatchReminders(new Date("2026-12-21T01:30:00.000Z"))).resolves.toBe(false);

    // Resolve m-1 -> sends recovery; unalerted m-999 stays silent
    await expect(service.notifyMatchResolved({
      matchId: "m-999",
      homeScore: 1,
      awayScore: 0,
      serverNow: new Date("2026-12-21T02:00:00.000Z"),
    })).resolves.toBe(false);
    await expect(service.notifyMatchResolved({
      matchId: "m-1",
      homeScore: 2,
      awayScore: 1,
      serverNow: new Date("2026-12-21T02:00:00.000Z"),
    })).resolves.toBe(true);
    expect(mock.messages).toHaveLength(4);
    expect(mock.messages[3]).toContain("2-1");

    // Day 3 09:00 CST -> only m-2 remains
    await expect(service.maybeSendDailyMatchReminders(new Date("2026-12-22T01:00:00.000Z"))).resolves.toBe(true);
    expect(mock.messages).toHaveLength(5);
    expect(mock.messages[4]).toContain("共 1 场");
    expect(mock.messages[4]).not.toContain("科斯讷 vs 欧塞尔");
    expect(mock.messages[4]).toContain("巴列卡诺 vs 马拉加");
  });

  it("deduplicates settlement_health by blocking_match_ids and waiting_over_30m, and notifies on clear", async () => {
    const mock = createMockSender();
    const service = new TelegramAlertService({
      sender: mock.sender,
      stateStore: new InMemoryTelegramAlertStateStore(),
      env: { FOOTBALL_ENVIRONMENT: "prod" },
    });

    // First alert
    await expect(service.notifySettlementHealth({
      waitingOver30m: 2,
      openBlockingAnomalies: 2,
      blockingMatchIds: ["m-1", "m-2"],
      matchLabels: { "m-1": "甲队 vs 乙队", "m-2": "丙队 vs 丁队" },
      oldestWaitingMinutes: 45,
      alert: true,
    })).resolves.toBe(true);

    // Same snapshot repeated 2 more times -> silent
    await expect(service.notifySettlementHealth({
      waitingOver30m: 2,
      openBlockingAnomalies: 2,
      blockingMatchIds: ["m-2", "m-1"],
      oldestWaitingMinutes: 60,
      alert: true,
    })).resolves.toBe(false);
    await expect(service.notifySettlementHealth({
      waitingOver30m: 2,
      openBlockingAnomalies: 2,
      blockingMatchIds: ["m-1", "m-2"],
      oldestWaitingMinutes: 75,
      alert: true,
    })).resolves.toBe(false);

    // New blocking ID added -> sends follow-up
    await expect(service.notifySettlementHealth({
      waitingOver30m: 2,
      openBlockingAnomalies: 3,
      blockingMatchIds: ["m-1", "m-2", "m-3"],
      matchLabels: { "m-3": "戊队 vs 己队" },
      oldestWaitingMinutes: 80,
      alert: true,
    })).resolves.toBe(true);
    expect(mock.messages[1]).toContain("本次新增阻塞：1 场（戊队 vs 己队）");

    // Partial shrink -> silent, updates snapshot
    await expect(service.notifySettlementHealth({
      waitingOver30m: 1,
      openBlockingAnomalies: 1,
      blockingMatchIds: ["m-1"],
      oldestWaitingMinutes: 85,
      alert: true,
    })).resolves.toBe(false);

    // Full clear -> sends recovery once
    await expect(service.notifySettlementHealth({
      waitingOver30m: 0,
      openBlockingAnomalies: 0,
      blockingMatchIds: [],
      oldestWaitingMinutes: null,
      alert: false,
    })).resolves.toBe(true);
    expect(mock.messages[2]).toContain("【结算阻塞已清空】");

    // Second clean call -> silent
    await expect(service.notifySettlementHealth({
      waitingOver30m: 0,
      openBlockingAnomalies: 0,
      blockingMatchIds: [],
      oldestWaitingMinutes: null,
      alert: false,
    })).resolves.toBe(false);
    expect(mock.messages).toHaveLength(3);
  });

  it("deduplicates quota exhaustion per (sourceId, utcDate), prunes keys older than 7 days, and respects MUTE_QUOTA_SOURCES", async () => {
    const mock = createMockSender();
    const stateStore = new InMemoryTelegramAlertStateStore();
    await stateStore.save({
      active_matches: {},
      settlement_health: null,
      quota_sent_days: {
        "oldsrc:2026-12-01": "2026-12-01T00:00:00.000Z",
        "recent:2026-12-19": "2026-12-19T00:00:00.000Z",
      },
    });
    const service = new TelegramAlertService({
      sender: mock.sender,
      stateStore,
      env: {
        FOOTBALL_ENVIRONMENT: "staging",
        FOOTBALL_TELEGRAM_ALERT_MUTE_QUOTA_SOURCES: "bsd, FD",
      },
    });

    const day1 = new Date("2026-12-20T05:00:00.000Z");
    const resetAt = new Date("2026-12-21T00:00:00.000Z");

    // Muted sources stay silent
    await expect(service.notifyProviderQuotaExhausted({ sourceId: "bsd", resetAt, serverNow: day1 })).resolves.toBe(false);
    await expect(service.notifyProviderQuotaExhausted({ sourceId: "fd", resetAt, serverNow: day1 })).resolves.toBe(false);

    // Non-muted source sends once per UTC day
    await expect(service.notifyProviderQuotaExhausted({ sourceId: "af", resetAt, serverNow: day1 })).resolves.toBe(true);
    await expect(service.notifyProviderQuotaExhausted({ sourceId: "af", resetAt, serverNow: new Date("2026-12-20T18:00:00.000Z") })).resolves.toBe(false);

    const saved = await stateStore.load();
    expect(saved?.quota_sent_days["oldsrc:2026-12-01"]).toBeUndefined();
    expect(saved?.quota_sent_days["recent:2026-12-19"]).toBeDefined();
    expect(saved?.quota_sent_days["af:2026-12-20"]).toBeDefined();

    // Next UTC day sends again
    await expect(service.notifyProviderQuotaExhausted({
      sourceId: "af",
      resetAt: new Date("2026-12-22T00:00:00.000Z"),
      serverNow: new Date("2026-12-21T01:00:00.000Z"),
    })).resolves.toBe(true);
    expect(mock.messages).toHaveLength(2);
  });
});

describe("TelegramAlertService safety, isolation, and redaction", () => {
  it("is 100% silent no-op when unconfigured or explicitly disabled", async () => {
    const unconfigured = createMockSender({ configured: false });
    const load = vi.fn(async () => null);
    const save = vi.fn(async () => undefined);
    const service1 = new TelegramAlertService({
      sender: unconfigured.sender,
      stateStore: { load, save },
    });
    expect(service1.isEnabled()).toBe(false);
    await expect(service1.notifyMatchManualNeeded({
      matchId: "m-1",
      leagueId: "premier_league",
      matchLabel: "A vs B",
      kickoffAt: new Date(),
    })).resolves.toBe(false);
    await expect(service1.maybeSendDailyMatchReminders(new Date("2026-12-21T02:00:00.000Z"))).resolves.toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(unconfigured.messages).toHaveLength(0);

    const configured = createMockSender({ configured: true });
    const service2 = new TelegramAlertService({
      sender: configured.sender,
      stateStore: { load, save },
      env: { FOOTBALL_TELEGRAM_BIZ_ALERTS_ENABLED: "false" },
    });
    expect(service2.isEnabled()).toBe(false);
    await expect(service2.notifyWorkerDegraded({ consecutiveDegradedTicks: 3 })).resolves.toBe(false);
    expect(configured.messages).toHaveLength(0);
  });

  it("isolates send timeout, send exception, and state store failure without throwing", async () => {
    const log = vi.fn();
    const throwingSender: TelegramAlertSender = {
      hasTelegramConfig: () => true,
      sendTelegramText: vi.fn(async () => {
        throw new Error(`network down with ${FAKE_BOT_TOKEN}`);
      }),
    };
    const brokenStore = {
      load: vi.fn(async () => {
        throw new Error("db read error");
      }),
      save: vi.fn(async () => {
        throw new Error("db write error");
      }),
    };
    const s1 = new TelegramAlertService({
      sender: throwingSender,
      stateStore: brokenStore,
      env: { FOOTBALL_TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN },
      log,
    });
    await expect(s1.notifyWorkerDegraded({ consecutiveDegradedTicks: 3 })).resolves.toBe(false);
    const serializedLogs = JSON.stringify(log.mock.calls);
    expect(serializedLogs).not.toContain(FAKE_BOT_TOKEN);

    const hangingSender: TelegramAlertSender = {
      hasTelegramConfig: () => true,
      sendTelegramText: () => new Promise<boolean>(() => undefined),
    };
    const s2 = new TelegramAlertService({
      sender: hangingSender,
      sendTimeoutMs: 30,
      tickTimeoutAlertMs: 25,
    });
    const started = Date.now();
    await expect(s2.notifyWorkerTickTimeout({ timeoutMs: 90_000 })).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("redacts bot token, proxy token, provider API key, and DB URL before sending", async () => {
    const mock = createMockSender();
    const service = new TelegramAlertService({
      sender: mock.sender,
      stateStore: new InMemoryTelegramAlertStateStore(),
      env: {
        FOOTBALL_ENVIRONMENT: "staging",
        FOOTBALL_TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN,
        FOOTBALL_PROVIDER_PROXY_TOKEN: FAKE_PROXY_TOKEN,
        FOOTBALL_PROVIDER_KEY_AF: FAKE_API_KEY,
        FOOTBALL_DATABASE_URL: FAKE_DB_URL,
      },
    });

    await service.notifyMatchManualNeeded({
      matchId: "m-sec",
      leagueId: "premier_league",
      matchLabel: `甲 ${FAKE_BOT_TOKEN} ${FAKE_PROXY_TOKEN} ${FAKE_API_KEY} ${FAKE_DB_URL}`,
      kickoffAt: new Date("2026-12-20T00:00:00.000Z"),
      reason: `错误 X-Football-Proxy-Token: ${FAKE_PROXY_TOKEN}`,
    });

    expect(mock.messages).toHaveLength(1);
    const sent = mock.messages[0]!;
    expect(sent).not.toContain(FAKE_BOT_TOKEN);
    expect(sent).not.toContain(FAKE_PROXY_TOKEN);
    expect(sent).not.toContain(FAKE_API_KEY);
    expect(sent).not.toContain(FAKE_DB_URL);
    expect(sent).toContain("[REDACTED]");
  });

  it("persists state in CloudBase scheduler_state under telegram_alert_state:v1", async () => {
    const db = new MemoryCloudBaseDb();
    const store = new CloudBaseTelegramAlertStateStore(db, "ft-stg");
    await expect(store.load()).resolves.toBeNull();

    await store.save({
      active_matches: {
        "m-1": {
          first_sent_at: "2026-12-20T01:00:00.000Z",
          last_sent_at: "2026-12-20T01:00:00.000Z",
          last_reminded_cst_date: "2026-12-20",
          league_id: "coupe_de_france",
          match_label: "科斯讷 vs 欧塞尔",
          kickoff_label: "12-20 01:00",
          status_label: "已完赛缺比分",
        },
      },
      settlement_health: null,
      quota_sent_days: { "af:2026-12-20": "2026-12-20T02:00:00.000Z" },
    });
    expect(db.ops.some((op) => op.op === "add" && op.id === TELEGRAM_ALERT_STATE_ID)).toBe(true);

    const loaded = await store.load();
    expect(loaded?.active_matches["m-1"]?.last_reminded_cst_date).toBe("2026-12-20");
    expect(loaded?.quota_sent_days["af:2026-12-20"]).toBe("2026-12-20T02:00:00.000Z");

    await store.save({
      active_matches: {},
      settlement_health: {
        active: true,
        waiting_over_30m: 1,
        blocking_match_ids: ["m-9"],
        last_sent_at: "2026-12-20T03:00:00.000Z",
      },
      quota_sent_days: {},
    });
    expect(db.ops.some((op) => op.op === "update" && op.id === TELEGRAM_ALERT_STATE_ID)).toBe(true);
  });

  it("exposes ProxyRouter.hasTelegramConfig and redacted sendTelegramText", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const router = createProxyRouter({
      env: {
        FOOTBALL_TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN,
        FOOTBALL_TELEGRAM_CHAT_ID: "-10099999",
        FOOTBALL_PROVIDER_KEY_AF: FAKE_API_KEY,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(router.hasTelegramConfig()).toBe(true);
    await expect(router.sendTelegramText(`测试消息 ${FAKE_BOT_TOKEN} ${FAKE_API_KEY}`)).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
      chat_id: string;
      text: string;
    };
    expect(body.chat_id).toBe("-10099999");
    expect(body.text).not.toContain(FAKE_BOT_TOKEN);
    expect(body.text).not.toContain(FAKE_API_KEY);
    expect(body.text).toContain("[REDACTED]");
  });

  it("invokes ProviderBudget onSourcePaused callback and isolates callback exceptions", () => {
    const source = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "af",
      FOOTBALL_PROVIDER_KEY_AF: "fake-af-key",
    }).sources[0]!;
    const onSourcePaused = vi.fn(() => {
      throw new Error("boom");
    });
    const budget = new ProviderBudget([source], new InMemoryProviderUsageStore(), vi.fn(), {
      onSourcePaused,
    });
    const resetAt = new Date("2026-12-22T00:00:00.000Z");
    expect(() => budget.pauseSource("af", resetAt, "429", "af#1")).not.toThrow();
    expect(onSourcePaused).toHaveBeenCalledWith("af", resetAt, "429", "af#1");
  });

  it("resolves match display labels safely with Chinese names preferred", async () => {
    const label = await resolveMatchDisplayLabel(
      {
        teams: {
          findById: async (id: string) =>
            id === "t1"
              ? ({ name: "Auxerre", name_zh: "欧塞尔" } as never)
              : ({ name: "Cosne", name_zh: null } as never),
          insert: async () => undefined,
        },
      },
      { home_team_id: "t2", away_team_id: "t1" },
    );
    expect(label).toBe("Cosne vs 欧塞尔");
  });
});
