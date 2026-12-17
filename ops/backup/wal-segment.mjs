/**
 * WAL 段名计算与时间线历史核验。
 *
 * 段大小不写死 16MiB：所有函数都接受实际 `wal_segment_size`（字节），
 * 默认值只用于兼容旧调用。WAL 段名由 timeline/log/seg 三个 8 位十六进制字段组成，
 * 每个 log 包含 4GiB / wal_segment_size 个段。
 */
import { readFileSync } from "node:fs";

const DEFAULT_SEGMENT_SIZE = 16 * 1024 * 1024;
const LSN_SPACE = 0x100000000n;

export function normalizeSegmentSize(value) {
  const size = value === undefined || value === null || value === "" ? DEFAULT_SEGMENT_SIZE : Number(value);
  if (!Number.isSafeInteger(size) || size < 64 * 1024) throw new Error("invalid WAL segment size");
  if (size % 1024 !== 0) throw new Error("WAL segment size must be 1KiB aligned");
  if (LSN_SPACE % BigInt(size) !== 0n) throw new Error("WAL segment size must divide 4GiB");
  return size;
}

export function segmentsPerLog(value) {
  return Number(LSN_SPACE / BigInt(normalizeSegmentSize(value)));
}

function formatSegment(timeline, log, segNo) {
  const part = (value, name) => {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`${name} out of range`);
    return value.toString(16).toUpperCase().padStart(8, "0");
  };
  return `${part(timeline, "timeline")}${part(log, "log")}${part(segNo, "segment")}`;
}

export function parseWalSegment(seg) {
  const text = String(seg ?? "").toUpperCase();
  if (!/^[0-9A-F]{24}$/.test(text)) throw new Error("invalid WAL segment");
  return {
    text,
    timeline: parseInt(text.slice(0, 8), 16),
    log: parseInt(text.slice(8, 16), 16),
    segNo: parseInt(text.slice(16, 24), 16),
  };
}

export function parseLsn(lsn) {
  const match = /^([0-9A-F]+)\/([0-9A-F]+)$/i.exec(String(lsn ?? ""));
  if (match === null) throw new Error("invalid LSN");
  const high = BigInt(`0x${match[1]}`);
  const low = BigInt(`0x${match[2]}`);
  if (high > 0xffffffffn || low > 0xffffffffn) throw new Error("invalid LSN");
  return (high << 32n) | low;
}

/** 段名中 timeline 进位不依赖段大小，但 log 内的段号按实际段大小回绕。 */
export function nextWalSegment(seg, segmentSize = DEFAULT_SEGMENT_SIZE) {
  const size = normalizeSegmentSize(segmentSize);
  const perLog = Number(LSN_SPACE / BigInt(size));
  const current = parseWalSegment(seg);
  if (current.segNo >= perLog) throw new Error("WAL segment index out of range for segment size");
  let log = current.log;
  let segNo = current.segNo + 1;
  if (segNo >= perLog) {
    segNo = 0;
    log += 1;
  }
  let timeline = current.timeline;
  if (log > 0xffffffff) {
    log = 0;
    timeline += 1;
  }
  return formatSegment(timeline, log, segNo);
}

export function walSegmentNameForLsn(timeline, lsn, segmentSize = DEFAULT_SEGMENT_SIZE) {
  const size = normalizeSegmentSize(segmentSize);
  const tl = Number(timeline);
  if (!Number.isInteger(tl) || tl < 0 || tl > 0xffffffff) throw new Error("invalid WAL timeline");
  const offset = parseLsn(lsn);
  const perLog = LSN_SPACE / BigInt(size);
  const total = offset / BigInt(size);
  const log = total / perLog;
  const segNo = total % perLog;
  if (log > 0xffffffffn) throw new Error("WAL log out of range");
  return formatSegment(tl, Number(log), Number(segNo));
}

export function walSegmentsBetween(start, end, segmentSize = DEFAULT_SEGMENT_SIZE) {
  const size = normalizeSegmentSize(segmentSize);
  const perLog = Number(LSN_SPACE / BigInt(size));
  const first = parseWalSegment(start);
  const last = parseWalSegment(end);
  if (first.segNo >= perLog || last.segNo >= perLog) throw new Error("WAL segment index out of range for segment size");
  if (first.timeline !== last.timeline) throw new Error("WAL segment range crosses timeline");
  const ordinal = (item) => item.log * perLog + item.segNo;
  const from = ordinal(first);
  const to = ordinal(last);
  if (from > to) throw new Error("WAL segment range reversed");
  if (to - from > 100000) throw new Error("WAL segment range too large");
  const list = [];
  let current = first.text;
  for (;;) {
    list.push(current);
    if (current === last.text) break;
    current = nextWalSegment(current, size);
  }
  return list;
}

/** 解析 `<parent timeline>\t<switchpoint LSN>` 行；跳过空行与 `#` 注释，PostgreSQL `.history` 按时间顺序排列，最后一行为直接父时间线。 */
export function parseTimelineHistory(text) {
  const entries = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) throw new Error("invalid timeline history line");
    const parentTimeline = Number(parts[0]);
    if (!Number.isInteger(parentTimeline) || parentTimeline < 0) throw new Error("invalid timeline history parent");
    parseLsn(parts[1]);
    entries.push({ parentTimeline, switchpointLsn: parts[1].toUpperCase() });
  }
  if (entries.length === 0) throw new Error("timeline history empty");
  return entries;
}

export function directParentTimeline(text) {
  const entries = parseTimelineHistory(text);
  return entries[entries.length - 1].parentTimeline;
}

export function isAncestorTimeline(text, timeline) {
  const target = Number(timeline);
  return parseTimelineHistory(text).some((entry) => entry.parentTimeline === target);
}

/**
 * 按 history 分叉位置计算父时间线之后的第一段（新时间线首段）与分叉前父时间线的最后一段。
 * 父时间线必须是直接父级（history 最后一行）。
 */
export function forkSegments(historyText, timeline, parentTimeline, segmentSize = DEFAULT_SEGMENT_SIZE) {
  const tl = Number(timeline);
  const parent = Number(parentTimeline);
  const entries = parseTimelineHistory(historyText);
  const direct = entries[entries.length - 1];
  if (!entries.some((item) => item.parentTimeline === parent)) {
    throw new Error("parent timeline not listed in history");
  }
  if (direct.parentTimeline !== parent) {
    throw new Error("parent timeline is not the direct parent");
  }
  return {
    parentLastSegment: walSegmentNameForLsn(parent, direct.switchpointLsn, segmentSize),
    childFirstSegment: walSegmentNameForLsn(tl, direct.switchpointLsn, segmentSize),
    switchpointLsn: direct.switchpointLsn,
  };
}

export function firstSegmentAfterFork(historyText, timeline, parentTimeline, segmentSize = DEFAULT_SEGMENT_SIZE) {
  return forkSegments(historyText, timeline, parentTimeline, segmentSize).childFirstSegment;
}

function main(argv) {
  const [mode, ...rest] = argv;
  const segmentSize = (value) => normalizeSegmentSize(value);
  const isSegment = (value) => /^[0-9A-F]{24}$/i.test(String(value ?? ""));
  if (mode === undefined) throw new Error("usage: wal-segment.mjs next <segment> [segmentSizeBytes]");
  if (isSegment(mode)) {
    process.stdout.write(nextWalSegment(mode, segmentSize(rest[0])));
    return;
  }
  if (mode === "next") {
    process.stdout.write(nextWalSegment(rest[0], segmentSize(rest[1])));
    return;
  }
  if (mode === "name") {
    process.stdout.write(walSegmentNameForLsn(rest[0], rest[1], segmentSize(rest[2])));
    return;
  }
  if (mode === "list") {
    process.stdout.write(walSegmentsBetween(rest[0], rest[1], segmentSize(rest[2])).join("\n"));
    return;
  }
  if (mode === "switchpoint") {
    const text = readFileSync(rest[0], "utf8");
    process.stdout.write(firstSegmentAfterFork(text, rest[1], rest[2], segmentSize(rest[3])));
    return;
  }
  if (mode === "fork-pair") {
    const text = readFileSync(rest[0], "utf8");
    const pair = forkSegments(text, rest[1], rest[2], segmentSize(rest[3]));
    process.stdout.write(`${pair.parentLastSegment} ${pair.childFirstSegment}`);
    return;
  }
  if (mode === "ancestor") {
    const text = readFileSync(rest[0], "utf8");
    if (!isAncestorTimeline(text, rest[1])) {
      process.exitCode = 1;
      return;
    }
    process.exitCode = String(directParentTimeline(text)) === String(Number(rest[1])) ? 0 : 2;
    return;
  }
  throw new Error(`unknown mode: ${mode}`);
}

if (process.argv[1] && process.argv[1].endsWith("wal-segment.mjs")) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
