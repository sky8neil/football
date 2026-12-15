import { describe, expect, it } from "vitest";
import { backupStatusTargets, lastErrorWrite } from "../ops/backup/football-backup-status.mjs";

describe("backup status payload", () => {
  it("updates only targets present in a single-target payload", () => {
    expect(backupStatusTargets({ cn: { bytes: 1 } })).toEqual(["cn"]);
    expect(backupStatusTargets({})).toEqual(["cn", "overseas"]);
    expect(backupStatusTargets(null)).toEqual(["cn", "overseas"]);
  });

  it("keeps, clears, or sets last_error without collapsing null and undefined", () => {
    expect(lastErrorWrite(undefined)).toEqual({ keep: true, clear: false, json: null });
    expect(lastErrorWrite(null)).toEqual({ keep: false, clear: true, json: null });
    expect(lastErrorWrite({ message: "gap" })).toEqual({
      keep: false,
      clear: false,
      json: JSON.stringify({ message: "gap" }),
    });
  });
});
