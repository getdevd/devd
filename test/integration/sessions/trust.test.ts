import { describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { claudeConfigPath, trustWorktree } from "../../../src/sessions/claude/trust.ts";
import { raceWorkers } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKER = join(import.meta.dir, "trust.worker.ts");

/** Unrelated entries a real Claude Code config holds; none may be lost. */
const UNRELATED = {
  numStartups: 42,
  oauthAccount: { emailAddress: "owner@example.invalid" },
  projects: {
    "/home/u/other": { hasTrustDialogAccepted: true, allowedTools: ["Read"] },
    "/home/u/repo/.devd/worktrees/A-1": { history: ["x"], hasTrustDialogAccepted: false },
  },
};

const Config = z.looseObject({
  projects: z.record(z.string(), z.looseObject({ hasTrustDialogAccepted: z.boolean().optional() })),
});

function readConfig(path: string) {
  return Config.parse(JSON.parse(readFileSync(path, "utf8")));
}

describe("workspace trust", () => {
  test("the config path follows CLAUDE_CONFIG_DIR, else ~/.claude.json", () => {
    expect(claudeConfigPath({ HOME: "/home/u" })).toBe("/home/u/.claude.json");
    expect(claudeConfigPath({ HOME: "/home/u", CLAUDE_CONFIG_DIR: "/cfg" })).toBe(
      "/cfg/.claude.json",
    );
  });

  test("sets hasTrustDialogAccepted for the exact worktree path and keeps every other entry", async () => {
    const dir = tempDir();
    const path = join(dir, ".claude.json");
    writeFileSync(path, JSON.stringify(UNRELATED), { mode: 0o600 });
    const wt = "/home/u/repo/.devd/worktrees/A-1";
    const res = await trustWorktree(wt, {
      configPath: path,
      lockPath: join(dir, "trust.lock"),
      clock: new FakeClock(),
    });
    expect(res).toEqual({ ok: true, value: undefined });
    const after = readConfig(path);
    expect(after.projects[wt]).toEqual({ history: ["x"], hasTrustDialogAccepted: true });
    expect(after.projects["/home/u/other"]).toEqual(UNRELATED.projects["/home/u/other"]);
    expect(after.numStartups).toBe(42);
    expect(after.oauthAccount).toEqual(UNRELATED.oauthAccount);
    // Only the exact path: no parent or sibling is trusted along with it.
    expect(Object.keys(after.projects).sort()).toEqual(Object.keys(UNRELATED.projects).sort());
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("creates the config when Claude Code has none yet", async () => {
    const dir = tempDir();
    const path = join(dir, ".claude.json");
    const res = await trustWorktree("/w/A-2", {
      configPath: path,
      lockPath: join(dir, "trust.lock"),
      clock: new FakeClock(),
    });
    expect(res.ok).toBe(true);
    expect(readConfig(path).projects).toEqual({ "/w/A-2": { hasTrustDialogAccepted: true } });
  });

  test("refuses a config that is not JSON and leaves it as it was", async () => {
    const dir = tempDir();
    const path = join(dir, ".claude.json");
    writeFileSync(path, "{ not json");
    const res = await trustWorktree("/w/A-3", {
      configPath: path,
      lockPath: join(dir, "trust.lock"),
      clock: new FakeClock(),
    });
    expect(res.ok).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("{ not json");
  });

  test("concurrent updates under the file lock lose no entry", async () => {
    const dir = tempDir();
    const path = join(dir, ".claude.json");
    writeFileSync(path, JSON.stringify(UNRELATED));
    const worktrees = Array.from({ length: 6 }, (_, i) => `/home/u/repo/.devd/worktrees/B-${i}`);
    const results = await raceWorkers(
      WORKER,
      worktrees.map((wt) => [path, join(dir, "trust.lock"), wt]),
      join(dir, "barrier"),
    );
    for (const r of results) expect(JSON.parse(r.stdout)).toEqual({ ok: true });
    const after = readConfig(path);
    for (const wt of worktrees)
      expect(after.projects[wt]).toEqual({ hasTrustDialogAccepted: true });
    expect(after.projects["/home/u/other"]).toEqual(UNRELATED.projects["/home/u/other"]);
    expect(after.numStartups).toBe(42);
    expect(after.oauthAccount).toEqual(UNRELATED.oauthAccount);
  }, 60_000);
});
