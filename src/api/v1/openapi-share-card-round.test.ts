import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { describe, expect, it } from "vitest";
import { validateShareCardQueryValues } from "../../application/share-card.js";

const ROUND_ID_PATTERN = "^(?:[0-9]{1,4}|[A-Za-z][A-Za-z0-9_-]{0,63}|[0-9]+[A-Za-z_-][A-Za-z0-9_-]*)$";

type JsonSchema = {
  type?: string;
  pattern?: string;
  maxLength?: number;
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

type Spec = {
  paths: Record<string, { get?: { parameters?: Array<{ name?: string; schema?: JsonSchema }> } }>;
  components: { schemas: Record<string, JsonSchema> };
};

async function loadSpec(): Promise<Spec> {
  const raw = await readFile(new URL("./openapi.yaml", import.meta.url), "utf8");
  return YAML.parse(raw) as Spec;
}

function queryRoundSchema(spec: Spec, path: string): JsonSchema {
  const parameters = spec.paths[path]?.get?.parameters ?? [];
  const parameter = parameters.find((item) => item.name === "round_id");
  if (!parameter || !parameter.schema) throw new Error(`missing round_id parameter for ${path}`);
  return parameter.schema;
}

describe("OpenAPI share-card round_id declarations", () => {
  it("keeps preview, public, and response schemas aligned with the service validator", async () => {
    const spec = await loadSpec();
    const schemas = [
      queryRoundSchema(spec, "/share-card/me"),
      queryRoundSchema(spec, "/share-card/{user_id}"),
      spec.components.schemas.ShareCardData?.properties?.round_id as JsonSchema,
    ];
    for (const schema of schemas) {
      expect(schema.type).toBe("string");
      expect(schema.pattern).toBe(ROUND_ID_PATTERN);
      expect(schema.maxLength).toBe(64);
    }
  });

  it("accepts and rejects the same samples as validateShareCardQueryValues", async () => {
    const spec = await loadSpec();
    const schema = queryRoundSchema(spec, "/share-card/me");
    const regex = new RegExp(schema.pattern ?? "");
    const samples = [
      "01",
      "1234",
      "1st-round",
      "3rd-round",
      "1-8-finals",
      "matchday-17",
      "matchday_01",
      "semi-final",
      `1${"a".repeat(63)}`,
      "12345",
      `1${"a".repeat(64)}`,
      "636!",
    ];
    for (const roundId of samples) {
      const openApiAccepts = regex.test(roundId) && roundId.length <= (schema.maxLength ?? Infinity);
      let serviceAccepts = true;
      try {
        validateShareCardQueryValues({
          league_id: "premier_league",
          season_id: "2026_2027",
          round_id: roundId,
        });
      } catch {
        serviceAccepts = false;
      }
      expect(openApiAccepts, roundId).toBe(serviceAccepts);
    }
  });
});
