import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { err, ok } from "../../../src/core/result.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { createRelocator } from "../../../src/sessions/relocate.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { rowOf } from "./relocate-push-row.ts";

type Reply = { code: number; out?: string; err?: string };
type Call = { machine: string; cwd: string; args: readonly string[] };

const HEAD = "a".repeat(40);
const REMOTE = "b".repeat(40);
const BRANCH = "devd/C-1";

type Script = { remote?: Reply; head?: Reply; ancestor?: Reply; push?: Reply | "timeout" };

function answer(script: Script, onOld: boolean, verb: string): Reply {
  if (!onOld)
    return verb === "ls-remote" ? { code: 0, out: `${HEAD}\trefs/heads/${BRANCH}\n` } : { code: 0 };
  const given = new Map<string, Reply | undefined>([
    ["ls-remote", script.remote ?? { code: 0, out: `${REMOTE}\trefs/heads/${BRANCH}\n` }],
    ["rev-parse", script.head ?? { code: 0, out: `${HEAD}\n` }],
    ["merge-base", script.ancestor],
    ["push", typeof script.push === "object" ? script.push : undefined],
  ]);
  return given.get(verb) ?? { code: 0 };
}

/** Machines "old" and "new" are reached through one fake transport that records each call. */
function rig(script: Script) {
  const root = tempDir();
  const oldCwd = join(root, "old", ".devd", "worktrees", "C-1");
  const repo = join(root, "new");
  const calls: Call[] = [];
  const transport: Transport = {
    exec: async (machine, argv) => {
      if (argv[0] === "test") return ran(1);
      const [, , cwd = "", verb = ""] = argv.slice(0, 4);
      calls.push({ machine, cwd, args: argv.slice(3) });
      if (machine === "old" && verb === "push" && script.push === "timeout")
        return err({ kind: "timeout", timeoutMs: 60_000 }); // hygiene-allow real-deadline: a recorded value of the fake, never waited
      const r = answer(script, machine === "old", verb);
      return ran(r.code, r.out ?? "", r.err ?? "");
    },
  };
  const worker = fakeWorker([startedReply({ cwd: join(repo, ".devd/worktrees/C-1") })]);
  const relocator = createRelocator({
    machines: {},
    transport,
    worker,
    git: async () => err("no local git"),
    version: "1",
    cardText: () => ok({ connection: "c", title: "t", description: "d" }),
  });
  const row = rowOf(oldCwd, "old");
  const go = () => relocator.start(row, { machine: "new", repoPath: repo }, "go");
  const pushes = () => calls.filter((c) => c.args[0] === "push");
  return { calls, go, pushes, worker, oldCwd, repo };
}

const pushArgs = ["push", "--no-verify", "origin", `${BRANCH}:${BRANCH}`];

describe("push of the card branch before a move", () => {
  test("an absent branch is pushed from the old worktree before the new fetch", async () => {
    const r = rig({ remote: { code: 2 } });
    // After the push, the new machine sees the branch.
    const res = await r.go();
    // The new machine's own check answers from the fake: present.
    expect(res.ok).toBe(true);
    expect(r.pushes()).toHaveLength(1);
    expect(r.pushes()[0]?.machine).toBe("old");
    expect(r.pushes()[0]?.cwd).toBe(r.oldCwd);
    expect(r.pushes()[0]?.args).toEqual(pushArgs);
    const at = (name: string) => r.calls.findIndex((c) => c.args[0] === name);
    expect(at("push")).toBeLessThan(at("fetch"));
    expect(r.calls[at("fetch")]?.machine).toBe("new");
    expect(r.worker.starts).toHaveLength(1);
  });

  test("a rejected push refuses the move and makes nothing", async () => {
    const r = rig({ remote: { code: 2 }, push: { code: 1, err: "rejected" } });
    const res = await r.go();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("rejected");
    expect(r.calls.some((c) => c.machine === "new")).toBe(false);
    expect(r.worker.starts).toHaveLength(0);
  });

  test("a push timeout refuses the move and names the timeout", async () => {
    const r = rig({ remote: { code: 2 }, push: "timeout" });
    const res = await r.go();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("no answer in");
    expect(r.calls.some((c) => c.args[0] === "worktree")).toBe(false);
    expect(r.worker.starts).toHaveLength(0);
  });

  test("an old head that origin already holds is not pushed", async () => {
    const r = rig({ ancestor: { code: 0 } });
    expect((await r.go()).ok).toBe(true);
    expect(r.pushes()).toHaveLength(0);
  });

  test("an equal head is not pushed", async () => {
    const r = rig({ remote: { code: 0, out: `${HEAD}\trefs/heads/${BRANCH}\n` } });
    expect((await r.go()).ok).toBe(true);
    expect(r.pushes()).toHaveLength(0);
  });

  test("an unreadable old machine with the branch on origin starts and notes the error", async () => {
    const r = rig({ head: { code: 128, err: "no route to old" } });
    const res = await r.go();
    expect(res.ok).toBe(true);
    expect(r.pushes()).toHaveLength(0);
    if (res.ok) expect(res.value.notes.join("\n")).toContain("no route to old");
  });

  test("an old head ahead of origin's is pushed before the new fetch", async () => {
    const r = rig({ ancestor: { code: 1 } });
    expect((await r.go()).ok).toBe(true);
    expect(r.pushes()).toHaveLength(1);
    expect(r.pushes()[0]?.machine).toBe("old");
    expect(r.pushes()[0]?.cwd).toBe(r.oldCwd);
    const at = (name: string) => r.calls.findIndex((c) => c.args[0] === name);
    expect(at("push")).toBeLessThan(at("fetch"));
    expect(r.calls[at("fetch")]?.machine).toBe("new");
  });

  test("an origin sha missing from the old object store counts as not an ancestor", async () => {
    const r = rig({ ancestor: { code: 128, err: "Not a valid commit name" } });
    expect((await r.go()).ok).toBe(true);
    expect(r.pushes()).toHaveLength(1);
  });

  test("no push uses force", async () => {
    for (const s of [{ remote: { code: 2 } }, { ancestor: { code: 1 } }]) {
      const r = rig(s);
      await r.go();
      const args = r.pushes()[0]?.args ?? [];
      expect(args).toEqual(pushArgs);
      expect(args.some((a) => a === "--force" || a === "-f" || a.startsWith("+"))).toBe(false);
    }
  });
});
