import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnCwd } from "../../../src/cli/spawn.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ID, world } from "../../helpers/launch-model.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

// A TL or the EM starts in its own folder under devd home, not in the caller's repo clone.

/** The folder of the one launch: systemd's working directory and tmux's `-c`. */
function launchFolders(args: readonly string[]): {
  systemd: string | undefined;
  tmux: string | undefined;
} {
  return {
    systemd: args[args.indexOf("--working-directory") + 1],
    tmux: args[args.indexOf("-c") + 1],
  };
}

/** A world whose caller stands in a repo clone. */
function inClone() {
  return world(undefined, markCheckout(tempDir()));
}

describe("devd spawn: the TL and EM folder", () => {
  test("the EM starts in <devd home>/sessions/em, made by the spawn", async () => {
    const w = await inClone();
    const res = await w.cli(["spawn", "em"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const folder = join(w.home, ".devd", "sessions", "em");
    expect(existsSync(folder)).toBe(true);
    expect(w.launches).toHaveLength(1);
    expect(launchFolders(w.launches[0]?.args ?? [])).toEqual({ systemd: folder, tmux: folder });
    expect(w.withStore((s) => s.listSessions().map((r) => r.cwd))).toEqual([folder]);
    expect(folder).not.toBe(w.repo.dir);
  });

  test("a TL starts in <devd home>/sessions/tl-<project>", async () => {
    const w = await inClone();
    const res = await w.cli(["spawn", "tl", "--project", "P"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const folder = join(w.home, ".devd", "sessions", "tl-P");
    expect(launchFolders(w.launches[0]?.args ?? [])).toEqual({ systemd: folder, tmux: folder });
    expect(w.withStore((s) => s.listSessions().map((r) => r.cwd))).toEqual([folder]);
  });

  test("a folder that exists with a file in it is reused and the file is unchanged", async () => {
    const w = await inClone();
    const folder = join(w.home, ".devd", "sessions", "em");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "notes.md"), "kept\n");
    const res = await w.cli(["spawn", "em"]);
    expect(res.code).toBe(0);
    expect(readFileSync(join(folder, "notes.md"), "utf8")).toBe("kept\n");
    expect(w.withStore((s) => s.listSessions().map((r) => r.cwd))).toEqual([folder]);
  });

  test("an Engineer's folder is its repo, else the caller's, as before", () => {
    const home = tempDir();
    const engineer: Parameters<typeof spawnCwd>[0] = {
      target: { role: "engineer", card: LinearId.parse("A-1") },
      repo: "/r/p",
      project: "P",
      projectRepo: "/r/p",
    };
    expect(spawnCwd(engineer, "/caller", home)).toBe("/r/p");
    expect(spawnCwd({ ...engineer, repo: null }, "/caller", home)).toBe("/caller");
    expect(existsSync(join(home, "sessions"))).toBe(false);
  });
});

describe("devd resume of a TL", () => {
  test("launches in the row's stored folder, a repo clone", async () => {
    const w = await inClone();
    w.withStore((s) =>
      s.insertSession({
        session_id: ID,
        name: "tl:P",
        role: "tl",
        card_id: null,
        project: "P",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: w.repo.dir,
        status: "gone",
        started_at: 1_000,
      }),
    );
    const res = await w.cli(["resume", ID]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(launchFolders(w.launches[0]?.args ?? [])).toEqual({
      systemd: w.repo.dir,
      tmux: w.repo.dir,
    });
    expect(existsSync(join(w.home, ".devd", "sessions"))).toBe(false);
  });
});
