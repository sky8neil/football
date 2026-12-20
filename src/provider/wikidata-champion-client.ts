import { asArray, asRecord, asText } from "./adapter.js";
import { ProviderDataError, ProviderHttpError } from "./http.js";

const WIKIDATA_SPARQL_ENDPOINT = "https://query.wikidata.org/sparql";
const DEFAULT_TIMEOUT_MS = 15_000;
const USER_AGENT = "FootballPredictorBot/0.3 (https://football.803866.xyz)";

const COMPETITION_QID: Readonly<Record<string, string>> = {
  premier_league: "Q9448",
  la_liga: "Q324867",
  serie_a: "Q15804",
  bundesliga: "Q82595",
  ligue_1: "Q13394",
  chinese_super_league: "Q209318",
  champions_league: "Q18756",
  fa_cup: "Q11151",
  efl_cup: "Q11152",
  copa_del_rey: "Q483794",
  coppa_italia: "Q19184",
  dfb_pokal: "Q150880",
  coupe_de_france: "Q212412",
};

const WINNER_OPTIONAL = `
  OPTIONAL {
    ?season wdt:P1346 ?winner .
    OPTIONAL {
      ?winner rdfs:label ?winnerLabel .
      FILTER(LANG(?winnerLabel) = "zh-hans" || LANG(?winnerLabel) = "zh" || LANG(?winnerLabel) = "en")
    }
  }`;

const TRAILING_CLUB_SUFFIX = /(?:足\s*球\s*俱\s*乐\s*部|足\s*球\s*俱\s*樂\s*部|F\s*\.?\s*C\s*\.?)$/i;

export interface WikidataChampionLookup {
  league_id: string;
  season_id: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string | (() => string);
  extraHeaders?: Record<string, string> | (() => Record<string, string>);
}

const LANGUAGE_PRIORITY: Readonly<Record<string, number>> = { "zh-hans": 0, zh: 1, "zh-cn": 1, en: 2 };

export interface WikidataChampionCandidate {
  label: string;
  lang: string;
  qid?: string;
}

export interface WikidataChampionResult {
  team_name: string | null;
  raw_label: string | null;
  candidates: readonly WikidataChampionCandidate[];
  winner_qid?: string;
}

export async function fetchWikidataChampion(lookup: WikidataChampionLookup): Promise<WikidataChampionResult> {
  const fetchImpl = lookup.fetchImpl ?? fetch;
  const timeoutMs = lookup.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const rawEndpoint = typeof lookup.endpoint === "function"
    ? lookup.endpoint()
    : (lookup.endpoint ?? WIKIDATA_SPARQL_ENDPOINT);
  let endpointUrl: URL;
  try {
    endpointUrl = new URL(rawEndpoint);
  } catch {
    throw new ProviderDataError("wikidata endpoint must use https");
  }
  if (endpointUrl.protocol !== "https:") {
    throw new ProviderDataError("wikidata endpoint must use https");
  }
  const extraHeaders = typeof lookup.extraHeaders === "function"
    ? lookup.extraHeaders()
    : (lookup.extraHeaders ?? {});
  const params = new URLSearchParams({
    format: "json",
    query: buildSparql(lookup.league_id, lookup.season_id),
  });
  const url = `${endpointUrl.toString().replace(/\/$/, "")}?${params.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  try {
    const response = await fetchResponse(fetchImpl, url, controller.signal, extraHeaders);
    if (response.status < 200 || response.status >= 300) {
      throw new ProviderHttpError(response.status, httpErrorMessage(response.status, response.statusText));
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new ProviderDataError("provider response is not valid JSON");
    }
    return extractChampion(parsed);
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeTeamName(label: string): string | null {
  const stripped = label.trim().replace(TRAILING_CLUB_SUFFIX, "").trim();
  return stripped.length > 0 ? stripped : null;
}

function langOf(binding: Record<string, unknown> | null): string {
  const raw = binding === null ? null : asRecord(binding);
  const lang = raw === null ? undefined : asText(raw["xml:lang"]);
  return lang === undefined ? "" : lang.toLowerCase();
}

function rankOf(lang: string): number {
  return LANGUAGE_PRIORITY[lang] ?? 3;
}

function extractQidFromUri(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /(?:^|\/)(Q\d+)$/i.exec(value.trim());
  return match === null ? null : match[1]!.toUpperCase();
}

export function championCandidates(payload: unknown): readonly WikidataChampionCandidate[] {
  const root = asRecord(payload);
  if (root === null) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=wikidata field=results");
  }
  const results = asRecord(root.results);
  const seen = new Map<string, WikidataChampionCandidate>();
  for (const raw of results === null ? [] : asArray(results.bindings)) {
    const binding = asRecord(raw);
    const winnerEntity = binding === null ? null : asRecord(binding.winner);
    const qid = winnerEntity === null ? null : extractQidFromUri(winnerEntity.value);
    const winnerLabel = binding === null ? null : asRecord(binding.winnerLabel);
    const label = winnerLabel === null ? undefined : asText(winnerLabel.value);
    if (label === undefined) continue;
    const lang = langOf(winnerLabel);
    const key = `${qid ?? ""}|${lang}|${label}`;
    if (!seen.has(key)) {
      seen.set(key, { label, lang, ...(qid === null ? {} : { qid }) });
    }
  }
  return [...seen.values()].sort((left, right) => rankOf(left.lang) - rankOf(right.lang));
}

export interface LocalTeamName {
  name_zh?: string | null;
  name?: string | null;
}

export interface ResolvedChampionSelection {
  team_name: string | null;
  qid: string | null;
}

/** 候选按优先级遍历：先同时按本地球队 name_zh / name（忽略后缀与大小写）映射回本地 name_zh，否则取中文标签，再否则英文标签。 */
export function resolveChampionSelection(
  candidates: readonly WikidataChampionCandidate[],
  localTeams: readonly LocalTeamName[],
): ResolvedChampionSelection {
  const localByNormalizedKey = new Map<string, string>();
  for (const team of localTeams) {
    const zh = typeof team.name_zh === "string" ? normalizeTeamName(team.name_zh) : null;
    if (zh === null) continue;
    const en = typeof team.name === "string" ? normalizeTeamName(team.name) : null;
    if (!localByNormalizedKey.has(zh.toLowerCase())) {
      localByNormalizedKey.set(zh.toLowerCase(), zh);
    }
    if (en !== null && !localByNormalizedKey.has(en.toLowerCase())) {
      localByNormalizedKey.set(en.toLowerCase(), zh);
    }
  }
  for (const candidate of candidates) {
    const name = normalizeTeamName(candidate.label);
    if (name === null) continue;
    const matched = localByNormalizedKey.get(name.toLowerCase());
    if (matched !== undefined) {
      return { team_name: matched, qid: candidate.qid ?? null };
    }
  }
  for (const candidate of candidates) {
    if (candidate.lang === "zh-hans" || candidate.lang === "zh" || candidate.lang === "zh-cn") {
      const name = normalizeTeamName(candidate.label);
      if (name !== null) return { team_name: name, qid: candidate.qid ?? null };
    }
  }
  if (candidates.length === 0) return { team_name: null, qid: null };
  return {
    team_name: normalizeTeamName(candidates[0]!.label),
    qid: candidates[0]!.qid ?? null,
  };
}

/** 候选按语言优先级遍历：命中本地球队 name_zh / name 就返回本地 name_zh，否则返回最高优先级的中文标签，再否则英文标签。 */
export function resolveChampionTeamName(
  candidates: readonly WikidataChampionCandidate[],
  localTeams: readonly LocalTeamName[],
): string | null {
  return resolveChampionSelection(candidates, localTeams).team_name;
}

function buildSparql(leagueId: string, seasonId: string): string {
  const parentQid = COMPETITION_QID[leagueId];
  if (parentQid === undefined) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=wikidata field=league_id");
  }
  return competitionQuery(parentQid, seasonId);
}

// 已用真实 SPARQL 端点实测。联赛标签形如「2026–27赛季英格兰超级联赛」，结束年只有两位数，不含完整结束年；
// 杯赛标签形如「2026年至2027年英格兰足总杯」，两个完整年份都在。
// 因此不能同时要求包含起始年与结束年，改为包含起始年且不包含起始年的前一年。
function competitionQuery(parentQid: string, seasonId: string): string {
  const start = seasonYearFragments(seasonId)[0];
  if (start === undefined) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=wikidata field=season_id");
  }
  const prevYear = String(Number(start) - 1);
  const filter = `LANG(?seasonLabel) = "en" && CONTAINS(STR(?seasonLabel), "${start}") && !CONTAINS(STR(?seasonLabel), "${prevYear}")`;
  return `
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT DISTINCT ?winner ?winnerLabel WHERE {
  ?season wdt:P3450 wd:${parentQid} .
  ?season rdfs:label ?seasonLabel .
  FILTER(${filter})
  ${WINNER_OPTIONAL}
}
LIMIT 20`.trim();
}

function seasonYearFragments(seasonId: string): readonly string[] {
  const years = seasonId.split("_").map((part) => part.trim()).filter((part) => part.length > 0);
  if (years.length === 0 || years.some((part) => !/^\d{4}$/.test(part))) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=wikidata field=season_id");
  }
  return years;
}

function extractChampion(payload: unknown): WikidataChampionResult {
  const candidates = championCandidates(payload);
  const chosen = candidates[0];
  if (chosen === undefined) return { team_name: null, raw_label: null, candidates };
  return {
    team_name: normalizeTeamName(chosen.label),
    raw_label: chosen.label,
    candidates,
    ...(chosen.qid === undefined ? {} : { winner_qid: chosen.qid }),
  };
}

async function fetchResponse(
  fetchImpl: typeof fetch,
  url: string,
  signal: AbortSignal,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      method: "GET",
      headers: {
        ...extraHeaders,
        Accept: "application/sparql-results+json",
        "User-Agent": USER_AGENT,
      },
      signal,
    });
  } catch (err) {
    throw wrapTransportFailure(err);
  }
}

function httpErrorMessage(status: number, statusText: string): string {
  const text = statusText.trim();
  return text.length > 0 ? `provider HTTP ${status} ${text}` : `provider HTTP ${status}`;
}

function wrapTransportFailure(err: unknown): Error {
  const cause = err instanceof Error ? err : new Error(String(err));
  const kind = cause.name === "AbortError" || cause.name === "TimeoutError" ? "timeout" : "network";
  return new Error(`provider ${kind} error`, { cause });
}
