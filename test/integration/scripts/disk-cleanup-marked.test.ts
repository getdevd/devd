/**
 * Clones and worktrees that devd marked go by the card rules, wherever they are; folders it did
 * not mark are only listed in the log, once a week, and nothing is sent.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DAY, git, makeRig, NOW } from "../../helpers/cleanup-rig.ts";

const OLD = NOW - 15 * DAY;

describe("scripts/disk-cleanup.sh marked clones", () => {
  test("marked clones and outside worktrees go by the card rules; unmarked folders are only listed", async () => {
    const r = await makeRig({ open: [], landed: [] });
    const clone = async (path: string, owner: string | null) => {
      mkdirSync(join(path, ".."), { recursive: true });
      await git(r.root, ["clone", "-q", r.origin, path]);
      if (owner !== null) writeFileSync(join(path, ".git/devd-origin"), `owner=${owner}\n`);
      return path;
    };
    const a = await clone(join(r.home, "rel-a"), "T-8");
    const b = await clone(join(r.home, "work/vt-b"), "T-9");
    const c = await clone(join(r.home, "rel-c"), "T-8");
    writeFileSync(join(c, "n.txt"), "n\n");
    await git(c, ["add", "."]);
    await git(c, ["commit", "-q", "-m", "local only"]);
    const d = await clone(join(r.home, "rel-d"), "T-8");
    writeFileSync(join(d, "a.txt"), "changed\n");
    const e = await clone(join(r.home, "rel-e"), "T-8");
    r.fakeProc(71, { cwd: e });
    const f = await clone(join(r.home, "rel-f"), "role-em");
    const g = await clone(join(r.home, "rel-g"), null);
    const h = await clone(join(r.home, "rel-h"), "T-8");
    writeFileSync(join(h, "s.txt"), "s\n");
    await git(h, ["stash", "push", "-q", "-u"]);
    writeFileSync(join(r.repo, ".git/devd-origin"), "owner=T-8\n");
    // Worktrees outside the managed folders: a marked one goes, an unmarked one is no candidate.
    const t7 = await r.squashed("T-7", "T-7", NOW - 5000, join(r.home, "worktrees/T-7"));
    const t10 = await r.squashed("T-10", null, NOW - 5000, join(r.home, "worktrees/T-10"));
    r.writeLanded([
      ["T-9", NOW - 3600],
      ["T-7", NOW - 3600],
      ["T-10", NOW - 3600],
    ]);
    for (const p of [f, g]) utimesSync(p, OLD, OLD);
    // A fake du makes rel-g look 6 GB; the real one measures everything else.
    writeFileSync(
      join(r.bin, "du"),
      `#!/bin/sh
for last; do :; done
if [ "$last" = "${g}" ]; then printf '6291456\\t%s\\n' "$last"; exit 0; fi
exec /usr/bin/du "$@"
`,
      { mode: 0o755 },
    );
    for (const p of [g, join(g, ".git/HEAD"), join(g, ".git/index")]) utimesSync(p, OLD, OLD);

    const first = await r.run();
    expect(first.code).toBe(0);
    for (const gone of [a, b, t7]) expect(existsSync(gone)).toBe(false);
    for (const kept of [c, d, e, f, g, h, t10, r.repo]) expect(existsSync(kept)).toBe(true);
    const log = r.log();
    expect(log).toContain(`category=clones freed_bytes=`);
    for (const gone of [a, b]) expect(r.decision(gone)).toContain("decision=removed");
    expect(r.decision(h)).toContain("reason=stash\\ or\\ unpushed\\ ref");
    expect(r.decision(f)).toContain("owned\\ by\\ a\\ role");
    const unmarked = log.split("\n").filter((l) => l.includes("category=unmarked"));
    expect(unmarked).toHaveLength(1);
    expect(unmarked[0]).toContain(`path=${g} `);
    expect(unmarked[0]).toContain("idle_days=15");
    expect(r.tells()).toEqual([]);

    // A second run within 7 days adds no unmarked line.
    await r.run();
    expect(
      r
        .log()
        .split("\n")
        .filter((l) => l.includes("category=unmarked")),
    ).toHaveLength(1);
    expect(r.tells()).toEqual([]);
  });

  test("a symlinked folder is never followed", async () => {
    const r = await makeRig({ open: [], landed: [] });
    const real = join(r.root, "elsewhere");
    mkdirSync(join(real, ".git"), { recursive: true });
    writeFileSync(join(real, ".git/devd-origin"), "owner=T-8\n");
    symlinkSync(real, join(r.home, "rel-link"));
    await r.run();
    expect(existsSync(real)).toBe(true);
  });
});
