import { describe, expect, it } from "vitest";
import {
  championCandidates,
  fetchWikidataChampion,
  resolveChampionSelection,
  resolveChampionTeamName,
} from "./wikidata-champion-client.js";

function sparqlResponse(bindings: unknown[], status = 200): Response {
  return new Response(JSON.stringify({ head: { vars: ["winnerLabel"] }, results: { bindings } }), {
    status,
    headers: { "content-type": "application/sparql-results+json" },
  });
}

function winnerBinding(
  label: string,
  lang?: string,
): { winnerLabel: { type: string; value: string; "xml:lang"?: string } } {
  return {
    winnerLabel: {
      type: "literal",
      value: label,
      ...(lang === undefined ? {} : { "xml:lang": lang }),
    },
  };
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

describe("fetchWikidataChampion", () => {
  it("有冠军时归一化简体队名", async () => {
    const fetchImpl: typeof fetch = async () => sparqlResponse([winnerBinding("利物浦足球俱乐部")]);
    const result = await fetchWikidataChampion({
      league_id: "premier_league",
      season_id: "2026_2027",
      fetchImpl,
    });
    expect(result).toEqual({
      team_name: "利物浦",
      raw_label: "利物浦足球俱乐部",
      candidates: [{ label: "利物浦足球俱乐部", lang: "" }],
    });
  });

  it("繁体标签归一化成简称", async () => {
    const fetchImpl: typeof fetch = async () => sparqlResponse([winnerBinding("利物浦足球俱樂部")]);
    const result = await fetchWikidataChampion({
      league_id: "premier_league",
      season_id: "2026_2027",
      fetchImpl,
    });
    expect(result).toEqual({
      team_name: "利物浦",
      raw_label: "利物浦足球俱樂部",
      candidates: [{ label: "利物浦足球俱樂部", lang: "" }],
    });
  });

  it("无冠军时两个字段都是 null", async () => {
    const fetchImpl: typeof fetch = async () => sparqlResponse([]);
    const result = await fetchWikidataChampion({
      league_id: "premier_league",
      season_id: "2026_2027",
      fetchImpl,
    });
    expect(result).toEqual({ team_name: null, raw_label: null, candidates: [] });
  });

  it("非 200 拒绝", async () => {
    const fetchImpl: typeof fetch = async () => new Response("unavailable", { status: 503 });
    await expect(fetchWikidataChampion({
      league_id: "premier_league",
      season_id: "2026_2027",
      fetchImpl,
    })).rejects.toThrow(/503/);
  });

  it("英超查询包含 Q9448 与起始年过滤", async () => {
    let received = "";
    const fetchImpl: typeof fetch = async (input) => {
      received = requestUrl(input);
      return sparqlResponse([winnerBinding("利物浦足球俱乐部")]);
    };
    await fetchWikidataChampion({
      league_id: "premier_league",
      season_id: "2026_2027",
      fetchImpl,
    });
    const decoded = decodeURIComponent(received.replaceAll("+", " "));
    expect(received).toContain("format=json");
    expect(decoded).toContain("Q9448");
    expect(decoded).toContain('CONTAINS(STR(?seasonLabel), "2026")');
    expect(decoded).toContain('!CONTAINS(STR(?seasonLabel), "2025")');
  });

  it("足总杯走 P3450 且不再使用维基标题", async () => {
    let received = "";
    const fetchImpl: typeof fetch = async (input) => {
      received = requestUrl(input);
      return sparqlResponse([]);
    };
    await fetchWikidataChampion({
      league_id: "fa_cup",
      season_id: "2026_2027",
      fetchImpl,
    });
    const decoded = decodeURIComponent(received.replaceAll("+", " "));
    expect(decoded).toContain("Q11151");
    expect(decoded).not.toContain("schema:about");
    expect(decoded).not.toContain("en.wikipedia.org");
  });

  it("法国杯查询包含 Q212412", async () => {
    let received = "";
    const fetchImpl: typeof fetch = async (input) => {
      received = requestUrl(input);
      return sparqlResponse([]);
    };
    await fetchWikidataChampion({
      league_id: "coupe_de_france",
      season_id: "2026_2027",
      fetchImpl,
    });
    const decoded = decodeURIComponent(received.replaceAll("+", " "));
    expect(decoded).toContain("Q212412");
  });

  it("请求头 User-Agent 以 FootballPredictorBot/0.3 开头", async () => {
    let userAgent = "";
    const fetchImpl: typeof fetch = async (_input, init) => {
      userAgent = new Headers(init?.headers).get("user-agent") ?? "";
      return sparqlResponse([]);
    };
    await fetchWikidataChampion({
      league_id: "la_liga",
      season_id: "2026",
      fetchImpl,
    });
    expect(userAgent.startsWith("FootballPredictorBot/0.3")).toBe(true);
  });

  it("乱序多语言 binding 优先简体中文标签", async () => {
    const bindings = [
      winnerBinding("Arsenal F.C.", "en"),
      winnerBinding("阿仙奴", "zh-hant"),
      winnerBinding("阿森纳", "zh-hans"),
    ];
    const fetchImpl: typeof fetch = async () => sparqlResponse(bindings);
    const result = await fetchWikidataChampion({
      league_id: "premier_league",
      season_id: "2026_2027",
      fetchImpl,
    });
    expect(result.team_name).toBe("阿森纳");
    expect(result.raw_label).toBe("阿森纳");
    expect(championCandidates({ results: { bindings } })[0]).toEqual({
      label: "阿森纳",
      lang: "zh-hans",
    });
  });

  it("只有英文标签时回退英文并裁掉 F.C. 后缀", async () => {
    const fetchImpl: typeof fetch = async () => sparqlResponse([winnerBinding("Arsenal F.C.", "en")]);
    const result = await fetchWikidataChampion({
      league_id: "premier_league",
      season_id: "2026_2027",
      fetchImpl,
    });
    expect(result.team_name).toBe("Arsenal");
    expect(result.raw_label).toBe("Arsenal F.C.");
  });

  it("resolveChampionTeamName 优先匹配本地 name_zh，其次中文标签，最后英文", () => {
    const candidates = [
      { label: "Arsenal F.C.", lang: "en" },
      { label: "阿仙奴", lang: "zh-hant" },
      { label: "阿森纳", lang: "zh-hans" },
    ] as const;

    expect(resolveChampionTeamName(candidates, [{ name_zh: "阿森纳" }])).toBe("阿森纳");
    expect(resolveChampionTeamName(candidates, [])).toBe("阿森纳");
    expect(resolveChampionTeamName([{ label: "Arsenal F.C.", lang: "en" }], [])).toBe("Arsenal");
  });

  it("意大利杯使用 Q19184 且 SPARQL 包含 SELECT DISTINCT ?winner ?winnerLabel 与 LANG(?seasonLabel) = \"en\" (CR-V03-11)", async () => {
    let received = "";
    const fetchImpl: typeof fetch = async (input) => {
      received = requestUrl(input);
      return sparqlResponse([
        {
          winner: { type: "uri", value: "http://www.wikidata.org/entity/Q1465836" },
          winnerLabel: { type: "literal", value: "Bologna F.C. 1909", "xml:lang": "en" },
        },
      ]);
    };

    const result = await fetchWikidataChampion({
      league_id: "coppa_italia",
      season_id: "2026_2027",
      fetchImpl,
    });
    const decoded = decodeURIComponent(received.replaceAll("+", " "));
    expect(decoded).toContain("Q19184");
    expect(decoded).not.toContain("Q169918");
    expect(decoded).toContain("SELECT DISTINCT ?winner ?winnerLabel");
    expect(decoded).toContain('LANG(?seasonLabel) = "en"');
    expect(result.winner_qid).toBe("Q1465836");
    expect(result.candidates[0]).toEqual({
      label: "Bologna F.C. 1909",
      lang: "en",
      qid: "Q1465836",
    });
  });

  it("resolveChampionTeamName / resolveChampionSelection 可用英文名大小写不敏感匹配本地队并映射回 name_zh 与 qid (CR-V03-11)", () => {
    const candidates = [
      { label: "Arsenal F.C.", lang: "en", qid: "Q9617" },
    ] as const;
    const localTeams = [
      { name: "arsenal fc", name_zh: "阿森纳" },
    ];

    expect(resolveChampionTeamName(candidates, localTeams)).toBe("阿森纳");
    expect(resolveChampionSelection(candidates, localTeams)).toEqual({
      team_name: "阿森纳",
      qid: "Q9617",
    });
  });

  it("本地球队缺少 name_zh 时不收录英文名，保留 Wikidata 简体中文结果 (CR-MAIN-05)", () => {
    const candidates = [
      { label: "阿森纳足球俱乐部", lang: "zh-hans", qid: "Q9617" },
      { label: "Arsenal F.C.", lang: "en", qid: "Q9617" },
    ] as const;
    const localTeams = [
      { name: "Arsenal FC", name_zh: null },
    ];

    expect(resolveChampionTeamName(candidates, localTeams)).toBe("阿森纳");
    expect(resolveChampionSelection(candidates, localTeams)).toEqual({
      team_name: "阿森纳",
      qid: "Q9617",
    });
  });
});
