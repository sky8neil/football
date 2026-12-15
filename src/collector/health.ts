/**
 * 采集节点健康检查辅助。HTTP 入口在 collector/http.ts，本模块提供可复用的就绪摘要。
 */
import type { CollectorConfig } from "./config.js";

export interface CollectorHealth {
  node: string;
  build: string;
  protocol: number;
  ready: boolean;
  reason: string | null;
  inflight: number;
  oldest_age_ms: number | null;
  capabilities: string[];
}

export function basicCollectorHealth(config: CollectorConfig): CollectorHealth {
  return {
    node: config.node,
    build: config.build,
    protocol: config.protocol,
    ready: true,
    reason: null,
    inflight: 0,
    oldest_age_ms: null,
    capabilities: [
      ...config.providerSources.sources.map((source) => source.source_id),
      "wikidata",
      "search:team",
    ],
  };
}
