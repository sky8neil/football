import { describe, expect, it } from "vitest";
import {
  LOCAL_PUBLIC_SOURCE,
  isTrustedProxyAddress,
  loadGatewayRuntimeConfig,
  parseGatewayListenHost,
  parseLevelFirstEvalAsOf,
  parseTrustedProxies,
} from "./config.js";

describe("loadGatewayRuntimeConfig", () => {
  it("rejects a missing FOOTBALL_ENVIRONMENT and does not return a listen-ready config", () => {
    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      }),
    ).toThrow("FOOTBALL_ENVIRONMENT must be one of: dev, test, prod");
  });

  it("rejects an illegal FOOTBALL_ENVIRONMENT", () => {
    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "staging",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      }),
    ).toThrow("FOOTBALL_ENVIRONMENT must be one of: dev, test, prod");
    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      }),
    ).toThrow("FOOTBALL_ENVIRONMENT must be one of: dev, test, prod");
  });

  it("rejects a missing or blank FOOTBALL_MATCH_CURSOR_SECRET without echoing any secret value", () => {
    const distinctive = "must-not-appear-in-error";
    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "dev",
      }),
    ).toThrow("FOOTBALL_MATCH_CURSOR_SECRET is required");

    try {
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "dev",
        FOOTBALL_MATCH_CURSOR_SECRET: "   ",
      });
      throw new Error("expected Fail Closed");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toBe("FOOTBALL_MATCH_CURSOR_SECRET is required");
      expect(message).not.toContain(distinctive);
    }
  });

  it("returns a config with the local public_source constant when env is valid", () => {
    const config = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "test",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "memory",
    });
    expect(config).toEqual({
      environment: "test",
      mock_trusted_openid: null,
      match_cursor_secret: "test-match-cursor-secret",
      public_source: LOCAL_PUBLIC_SOURCE,
      repository_backend: "memory",
      cloudbase_repository: null,
      postgres_repository: null,
      vps_auth: null,
      deploy_target: "vps",
      level_first_eval_as_of: null,
      ranking_first_period_key: "2026-W49",
    });
    expect(config.public_source).toBe("local_v0");
  });

  it("requires CloudBase settings when CloudBase is selected and ignores VPS keys", () => {
    expect(() => loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "prod",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "cloudbase",
    })).toThrow("FOOTBALL_CLOUD_ENVIRONMENT_ID is required");
    const config = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "prod",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "cloudbase",
      FOOTBALL_CLOUD_ENVIRONMENT_ID: "env",
      FOOTBALL_RESOURCE_NAMESPACE: "football",
      FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z",
      FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W31",
      FOOTBALL_DATABASE_URL: "postgres://ignored",
      FOOTBALL_WECHAT_APP_SECRET: "ignored-secret",
    });
    expect(config.cloudbase_repository).toEqual({
      cloud_environment_id: "env",
      resource_namespace: "football",
    });
    expect(config.postgres_repository).toBeNull();
    expect(config.vps_auth).toBeNull();
  });

  it("loads postgres and VPS auth without CloudBase keys", () => {
    const config = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "prod",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "postgres",
      FOOTBALL_DATABASE_URL: "postgres://football:secret@127.0.0.1:5432/football",
      FOOTBALL_DATABASE_SCHEMA: "football_prod",
      FOOTBALL_RESOURCE_NAMESPACE: "football_prod",
      FOOTBALL_WECHAT_APP_ID: "wx-test-appid",
      FOOTBALL_WECHAT_APP_SECRET: "wx-test-secret",
      FOOTBALL_SESSION_TTL_SECONDS: "604800",
      FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z",
      FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W31",
      FOOTBALL_CLOUD_ENVIRONMENT_ID: "must-not-be-required",
    });
    expect(config.repository_backend).toBe("postgres");
    expect(config.cloudbase_repository).toBeNull();
    expect(config.postgres_repository).toEqual({
      database_url: "postgres://football:secret@127.0.0.1:5432/football",
      database_schema: "football_prod",
      resource_namespace: "football_prod",
    });
    expect(config.vps_auth).toEqual({
      wechat_app_id: "wx-test-appid",
      wechat_app_secret: "wx-test-secret",
      session_ttl_seconds: 604800,
    });
  });

  it("rejects postgres without its own keys even if CloudBase keys are present", () => {
    expect(() => loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "prod",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "postgres",
      FOOTBALL_CLOUD_ENVIRONMENT_ID: "env",
      FOOTBALL_RESOURCE_NAMESPACE: "football_prod",
      FOOTBALL_DATABASE_SCHEMA: "football_prod",
      FOOTBALL_WECHAT_APP_ID: "wx-test-appid",
      FOOTBALL_WECHAT_APP_SECRET: "wx-test-secret",
      FOOTBALL_SESSION_TTL_SECONDS: "604800",
    })).toThrow("FOOTBALL_DATABASE_URL is required");
  });

  it("rejects a blank VPS secret without echoing it", () => {
    const distinctive = "must-not-appear-in-error";
    try {
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "prod",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
        FOOTBALL_REPOSITORY_BACKEND: "postgres",
        FOOTBALL_DATABASE_URL: "postgres://football:secret@127.0.0.1:5432/football",
        FOOTBALL_DATABASE_SCHEMA: "football_prod",
        FOOTBALL_RESOURCE_NAMESPACE: "football_prod",
        FOOTBALL_WECHAT_APP_ID: "wx-test-appid",
        FOOTBALL_WECHAT_APP_SECRET: distinctive,
        FOOTBALL_SESSION_TTL_SECONDS: "0",
      });
      throw new Error("expected Fail Closed");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toBe("FOOTBALL_SESSION_TTL_SECONDS must be a positive integer");
      expect(message).not.toContain(distinctive);
    }
  });

  it("rejects missing, blank, or non-Monday-10:00-Shanghai FOOTBALL_LEVEL_FIRST_EVAL_AS_OF in prod", () => {
    const baseProdEnv = {
      FOOTBALL_ENVIRONMENT: "prod",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "cloudbase",
      FOOTBALL_CLOUD_ENVIRONMENT_ID: "env-prod",
      FOOTBALL_RESOURCE_NAMESPACE: "football_prod",
    };

    expect(() => loadGatewayRuntimeConfig(baseProdEnv)).toThrow(
      /FOOTBALL_LEVEL_FIRST_EVAL_AS_OF is required when FOOTBALL_ENVIRONMENT=prod/,
    );
    expect(() =>
      loadGatewayRuntimeConfig({
        ...baseProdEnv,
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "   ",
      }),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF is required when FOOTBALL_ENVIRONMENT=prod/);
    // Tuesday 10:00 Asia/Shanghai (not Monday)
    expect(() =>
      loadGatewayRuntimeConfig({
        ...baseProdEnv,
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-04T02:00:00.000Z",
      }),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be Monday 10:00:00\.000 Asia\/Shanghai/);
    // Monday 11:00 Asia/Shanghai (wrong hour)
    expect(() =>
      loadGatewayRuntimeConfig({
        ...baseProdEnv,
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T03:00:00.000Z",
      }),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be Monday 10:00:00\.000 Asia\/Shanghai/);
    // Invalid string
    expect(() =>
      loadGatewayRuntimeConfig({
        ...baseProdEnv,
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "not-a-timestamp",
      }),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be a valid ISO 8601 timestamp/);
  });

  it("parses valid FOOTBALL_LEVEL_FIRST_EVAL_AS_OF and still validates format in non-prod", () => {
    const prodConfig = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "prod",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "cloudbase",
      FOOTBALL_CLOUD_ENVIRONMENT_ID: "env-prod",
      FOOTBALL_RESOURCE_NAMESPACE: "football_prod",
      FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z",
      FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W31",
    });
    expect(prodConfig.level_first_eval_as_of).toEqual(new Date("2026-08-03T02:00:00.000Z"));

    const devUnset = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "dev",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "memory",
    });
    expect(devUnset.level_first_eval_as_of).toBeNull();

    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "test",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
        FOOTBALL_REPOSITORY_BACKEND: "memory",
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-04T02:00:00.000Z",
      }),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be Monday 10:00:00\.000 Asia\/Shanghai/);
  });

  it("requires FOOTBALL_RANKING_FIRST_PERIOD_KEY in prod and falls back in non-prod", () => {
    const baseProdEnv = {
      FOOTBALL_ENVIRONMENT: "prod",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "cloudbase",
      FOOTBALL_CLOUD_ENVIRONMENT_ID: "env-prod",
      FOOTBALL_RESOURCE_NAMESPACE: "football_prod",
      FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z",
    };

    expect(() => loadGatewayRuntimeConfig(baseProdEnv)).toThrow(
      /FOOTBALL_RANKING_FIRST_PERIOD_KEY is required when FOOTBALL_ENVIRONMENT=prod.*ISO 周编号.*2026-W47/,
    );
    expect(() =>
      loadGatewayRuntimeConfig({
        ...baseProdEnv,
        FOOTBALL_RANKING_FIRST_PERIOD_KEY: "   ",
      }),
    ).toThrow(/FOOTBALL_RANKING_FIRST_PERIOD_KEY is required when FOOTBALL_ENVIRONMENT=prod/);
    expect(() =>
      loadGatewayRuntimeConfig({
        ...baseProdEnv,
        FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W99",
      }),
    ).toThrow(/FOOTBALL_RANKING_FIRST_PERIOD_KEY must be a valid ISO week number.*2026-W47/);
    expect(() =>
      loadGatewayRuntimeConfig({
        ...baseProdEnv,
        FOOTBALL_RANKING_FIRST_PERIOD_KEY: "abc",
      }),
    ).toThrow(/FOOTBALL_RANKING_FIRST_PERIOD_KEY must be a valid ISO week number/);

    const prodConfig = loadGatewayRuntimeConfig({
      ...baseProdEnv,
      FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W47",
    });
    expect(prodConfig.ranking_first_period_key).toBe("2026-W47");

    const devUnset = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "dev",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "memory",
    });
    expect(devUnset.ranking_first_period_key).toBe("2026-W49");

    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "dev",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
        FOOTBALL_REPOSITORY_BACKEND: "memory",
        FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W99",
      }),
    ).toThrow(/FOOTBALL_RANKING_FIRST_PERIOD_KEY must be a valid ISO week number/);

    const explicitDev = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "dev",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "memory",
      FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W40",
    });
    expect(explicitDev.ranking_first_period_key).toBe("2026-W40");
  });

  it("rejects prod + memory even when the other prod keys are valid", () => {
    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "prod",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
        FOOTBALL_REPOSITORY_BACKEND: "memory",
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z",
        FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W31",
      }),
    ).toThrow("FOOTBALL_REPOSITORY_BACKEND=memory is not allowed when FOOTBALL_ENVIRONMENT=prod");
  });

  it("rejects postgres schema or namespace that crosses dev, test, and prod", () => {
    const base = {
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "postgres",
      FOOTBALL_DATABASE_URL: "postgres://football:must-not-leak@127.0.0.1:5432/football",
      FOOTBALL_WECHAT_APP_ID: "wx-test-appid",
      FOOTBALL_WECHAT_APP_SECRET: "wx-test-secret",
      FOOTBALL_SESSION_TTL_SECONDS: "604800",
    };
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        FOOTBALL_ENVIRONMENT: "dev",
        FOOTBALL_DATABASE_SCHEMA: "football_prod",
        FOOTBALL_RESOURCE_NAMESPACE: "football_dev",
      }),
    ).toThrow("FOOTBALL_DATABASE_SCHEMA must not contain prod when FOOTBALL_ENVIRONMENT=dev");
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        FOOTBALL_ENVIRONMENT: "dev",
        FOOTBALL_DATABASE_SCHEMA: "football_test",
        FOOTBALL_RESOURCE_NAMESPACE: "football_dev",
      }),
    ).toThrow("FOOTBALL_DATABASE_SCHEMA must not contain test when FOOTBALL_ENVIRONMENT=dev");
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        FOOTBALL_ENVIRONMENT: "test",
        FOOTBALL_DATABASE_SCHEMA: "football_test",
        FOOTBALL_RESOURCE_NAMESPACE: "football_dev",
      }),
    ).toThrow("FOOTBALL_RESOURCE_NAMESPACE must not contain dev when FOOTBALL_ENVIRONMENT=test");
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        FOOTBALL_ENVIRONMENT: "test",
        FOOTBALL_DATABASE_SCHEMA: "football_test",
        FOOTBALL_RESOURCE_NAMESPACE: "Football_PROD",
      }),
    ).toThrow("FOOTBALL_RESOURCE_NAMESPACE must not contain prod when FOOTBALL_ENVIRONMENT=test");
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        FOOTBALL_ENVIRONMENT: "prod",
        FOOTBALL_DATABASE_SCHEMA: "football_dev",
        FOOTBALL_RESOURCE_NAMESPACE: "football_prod",
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z",
        FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W31",
      }),
    ).toThrow("FOOTBALL_DATABASE_SCHEMA must not contain dev when FOOTBALL_ENVIRONMENT=prod");
    expect(() =>
      loadGatewayRuntimeConfig({
        ...base,
        FOOTBALL_ENVIRONMENT: "prod",
        FOOTBALL_DATABASE_SCHEMA: "football_prod",
        FOOTBALL_RESOURCE_NAMESPACE: "football_test",
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z",
        FOOTBALL_RANKING_FIRST_PERIOD_KEY: "2026-W31",
      }),
    ).toThrow("FOOTBALL_RESOURCE_NAMESPACE must not contain test when FOOTBALL_ENVIRONMENT=prod");

    const devConfig = loadGatewayRuntimeConfig({
      ...base,
      FOOTBALL_ENVIRONMENT: "dev",
      FOOTBALL_DATABASE_SCHEMA: "football_dev",
      FOOTBALL_RESOURCE_NAMESPACE: "football_dev",
    });
    expect(devConfig.postgres_repository).toEqual({
      database_url: "postgres://football:must-not-leak@127.0.0.1:5432/football",
      database_schema: "football_dev",
      resource_namespace: "football_dev",
    });
    const testConfig = loadGatewayRuntimeConfig({
      ...base,
      FOOTBALL_ENVIRONMENT: "test",
      FOOTBALL_DATABASE_SCHEMA: "football_test",
      FOOTBALL_RESOURCE_NAMESPACE: "football_test",
    });
    expect(testConfig.postgres_repository?.database_schema).toBe("football_test");
  });

  it("rejects a non-postgres URL or illegal schema without echoing the URL", () => {
    const secret = "must-not-leak-db-password";
    try {
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "dev",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
        FOOTBALL_REPOSITORY_BACKEND: "postgres",
        FOOTBALL_DATABASE_URL: `mysql://football:${secret}@127.0.0.1:3306/football`,
        FOOTBALL_DATABASE_SCHEMA: "football_dev",
        FOOTBALL_RESOURCE_NAMESPACE: "football_dev",
      });
      throw new Error("expected Fail Closed");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toBe("FOOTBALL_DATABASE_URL must use the postgres or postgresql protocol");
      expect(message).not.toContain(secret);
    }
    try {
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "dev",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
        FOOTBALL_REPOSITORY_BACKEND: "postgres",
        FOOTBALL_DATABASE_URL: "not a url",
        FOOTBALL_DATABASE_SCHEMA: "football_dev",
        FOOTBALL_RESOURCE_NAMESPACE: "football_dev",
      });
      throw new Error("expected Fail Closed");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toBe("FOOTBALL_DATABASE_URL must use the postgres or postgresql protocol");
      expect(message).not.toContain("not a url");
    }
    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "dev",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
        FOOTBALL_REPOSITORY_BACKEND: "postgres",
        FOOTBALL_DATABASE_URL: "postgresql://football:secret@127.0.0.1:5432/football",
        FOOTBALL_DATABASE_SCHEMA: "football dev",
        FOOTBALL_RESOURCE_NAMESPACE: "football_dev",
      }),
    ).toThrow("FOOTBALL_DATABASE_SCHEMA must be a valid SQL identifier");
    expect(() =>
      loadGatewayRuntimeConfig({
        FOOTBALL_ENVIRONMENT: "test",
        FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
        FOOTBALL_REPOSITORY_BACKEND: "postgres",
        FOOTBALL_DATABASE_URL: "postgresql://football:secret@127.0.0.1:5432/football",
        FOOTBALL_DATABASE_SCHEMA: "football_test",
        FOOTBALL_RESOURCE_NAMESPACE: "football-test;drop",
      }),
    ).toThrow("FOOTBALL_RESOURCE_NAMESPACE must be a valid SQL identifier");
    const config = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "test",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-match-cursor-secret",
      FOOTBALL_REPOSITORY_BACKEND: "postgres",
      FOOTBALL_DATABASE_URL: "postgresql://football:secret@127.0.0.1:5432/football",
      FOOTBALL_DATABASE_SCHEMA: "football_test",
      FOOTBALL_RESOURCE_NAMESPACE: "football_test",
      FOOTBALL_WECHAT_APP_ID: "wx-test-appid",
      FOOTBALL_WECHAT_APP_SECRET: "wx-test-secret",
      FOOTBALL_SESSION_TTL_SECONDS: "604800",
    });
    expect(config.postgres_repository?.database_url).toBe(
      "postgresql://football:secret@127.0.0.1:5432/football",
    );
  });
});

describe("parseLevelFirstEvalAsOf calendar date", () => {
  it("rejects non-existent dates in prod instead of rolling them into another day", () => {
    expect(() =>
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-02-30T02:00:00Z" },
        "prod",
      ),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be a valid calendar date/);
    expect(() =>
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-02-29T02:00:00Z" },
        "prod",
      ),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be a valid calendar date/);
  });

  it("treats a real leap-day as a calendar date and only rejects it when it is not Monday 02:00Z", () => {
    expect(() =>
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2028-02-29T02:00:00Z" },
        "prod",
      ),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be Monday 10:00:00\.000 Asia\/Shanghai/);
    expect(() =>
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2028-02-29T02:00:00Z" },
        "prod",
      ),
    ).not.toThrow(/valid calendar date/);

    expect(
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2016-02-29T02:00:00Z" },
        "prod",
      ),
    ).toEqual(new Date("2016-02-29T02:00:00.000Z"));
  });

  it("still returns the exact instant for a valid Monday 02:00Z value", () => {
    expect(
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z" },
        "prod",
      ),
    ).toEqual(new Date("2026-08-03T02:00:00.000Z"));
  });

  it("accepts the equivalent +08:00 writing and still rejects a +08:00 value that is not Monday 10:00 Shanghai", () => {
    expect(
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T10:00:00+08:00" },
        "prod",
      ),
    ).toEqual(new Date("2026-08-03T02:00:00.000Z"));
    expect(() =>
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00+08:00" },
        "prod",
      ),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be Monday 10:00:00\.000 Asia\/Shanghai/);
    expect(() =>
      parseLevelFirstEvalAsOf(
        { FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-02-30T10:00:00+08:00" },
        "prod",
      ),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF must be a valid calendar date/);
  });
});

describe("gateway network config helpers", () => {
  it("parseGatewayListenHost defaults to 127.0.0.1 and validates host values", () => {
    expect(parseGatewayListenHost({})).toBe("127.0.0.1");
    expect(parseGatewayListenHost({ FOOTBALL_GATEWAY_HOST: "   " })).toBe("127.0.0.1");
    expect(parseGatewayListenHost({ FOOTBALL_GATEWAY_HOST: "172.18.0.1" })).toBe("172.18.0.1");
    expect(parseGatewayListenHost({ FOOTBALL_GATEWAY_HOST: "::1" })).toBe("::1");
    expect(parseGatewayListenHost({ FOOTBALL_GATEWAY_HOST: "localhost" })).toBe("localhost");
    expect(() =>
      parseGatewayListenHost({ FOOTBALL_GATEWAY_HOST: "127.0.0.1:8787" }),
    ).toThrow("FOOTBALL_GATEWAY_HOST must be a valid IP address or localhost");
    expect(() =>
      parseGatewayListenHost({ FOOTBALL_GATEWAY_HOST: "not a host" }),
    ).toThrow("FOOTBALL_GATEWAY_HOST must be a valid IP address or localhost");
  });

  it("parseTrustedProxies parses exact IPs and IPv4 CIDRs and rejects malformed entries", () => {
    expect(parseTrustedProxies({})).toEqual([]);
    expect(parseTrustedProxies({ FOOTBALL_TRUSTED_PROXIES: "  ,  " })).toEqual([]);
    const rules = parseTrustedProxies({
      FOOTBALL_TRUSTED_PROXIES: "172.18.0.0/16, 10.0.0.5, ::ffff:192.168.1.10, fd00::1",
    });
    expect(rules).toHaveLength(4);
    expect(isTrustedProxyAddress("127.0.0.1", [])).toBe(true);
    expect(isTrustedProxyAddress("::1", [])).toBe(true);
    expect(isTrustedProxyAddress("::ffff:127.0.0.1", [])).toBe(true);
    expect(isTrustedProxyAddress("172.18.0.18", rules)).toBe(true);
    expect(isTrustedProxyAddress("::ffff:172.18.0.18", rules)).toBe(true);
    expect(isTrustedProxyAddress("10.0.0.5", rules)).toBe(true);
    expect(isTrustedProxyAddress("192.168.1.10", rules)).toBe(true);
    expect(isTrustedProxyAddress("fd00::1", rules)).toBe(true);
    expect(isTrustedProxyAddress("172.19.0.1", rules)).toBe(false);
    expect(isTrustedProxyAddress("198.51.100.7", rules)).toBe(false);

    for (const invalid of ["172.18.0.0/33", "foo/16", "bad-ip", "fd00::/64"]) {
      expect(() =>
        parseTrustedProxies({ FOOTBALL_TRUSTED_PROXIES: invalid }),
      ).toThrow(/FOOTBALL_TRUSTED_PROXIES contains invalid entry/);
    }
  });
});
