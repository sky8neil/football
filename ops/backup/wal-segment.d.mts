export function normalizeSegmentSize(value?: number | string | null): number;
export function segmentsPerLog(value?: number | string | null): number;
export function parseWalSegment(seg: string): { text: string; timeline: number; log: number; segNo: number };
export function parseLsn(lsn: string): bigint;
export function nextWalSegment(seg: string, segmentSize?: number | string | null): string;
export function walSegmentNameForLsn(timeline: number | string, lsn: string, segmentSize?: number | string | null): string;
export function walSegmentsBetween(start: string, end: string, segmentSize?: number | string | null): string[];
export function parseTimelineHistory(text: string): Array<{ parentTimeline: number; switchpointLsn: string }>;
export function directParentTimeline(text: string): number;
export function isAncestorTimeline(text: string, timeline: number | string): boolean;
export function forkSegments(
  historyText: string,
  timeline: number | string,
  parentTimeline: number | string,
  segmentSize?: number | string | null,
): { parentLastSegment: string; childFirstSegment: string; switchpointLsn: string };
export function firstSegmentAfterFork(historyText: string, timeline: number | string, parentTimeline: number | string, segmentSize?: number | string | null): string;
