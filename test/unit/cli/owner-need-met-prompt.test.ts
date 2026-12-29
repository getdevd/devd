import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const WATCHED = join(tempDir(), "x");
const ADD = ["owner-need", "add", "A-1", "the key", "--kind", "decision", "--resource", "r"];

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const clock = new FakeClock(START);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.addGapResource("", "decision", "r");
  const sessions: [string, "em" | "tl" | "engineer", string][] = [
    ["em1", "em", "hq"],
    ["em2", "em", "hq"],
    ["lead1", "tl", "hq"],
    ["eng1", "engineer", "w1"],
  ];
  for (const [id, role, machine] of sessions)
    store.insertSession({
      session_id: id,
      name: id,
      role,
      card_id: null,
      project: null,
      machine,
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  let n = 0;
  /** Stores an owner prompt of a session now and returns its id. */
  const prompt = (session: string, text: string): number => {
    const res = store.recordOwnerPrompt(
      { uid: `u${++n}`, session_id: session, role: "em", project: "p", card_id: null, text },
      () => ({ capture: true, retention_days: 30 }),
    );
    if (res.prompt_id === undefined) throw new Error("not stored");
    return res.prompt_id;
  };
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  const run = async (argv: string[], env: Record<string, string> = {}) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  };
  const as = (id: string) => ({ DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "s" });
  const events = (kind: string) => store.eventsOfKind(kind);
  return { store, clock, run, as, prompt, events };
}

describe("devd owner-need met --owner-prompt", () => {
  test("an EM session meets the need with its own later prompt; the event holds by owner and the prompt", async () => {
    const w = world();
    expect((await w.run(ADD)).code).toBe(0);
    w.clock.advance(1000);
    const pid = w.prompt("em1", "A-1: the key is in place");
    const r = await w.run(["owner-need", "met", "1", "--owner-prompt", String(pid)], w.as("em1"));
    expect(r.code).toBe(0);
    const [met] = w.events("owner_need.met");
    expect(met?.data).toMatchObject({ need: 1, by: "owner", prompt: pid });
  });

  test("is refused, and writes no event, for each bad prompt or caller", async () => {
    const w = world();
    // The prompt before the need was added.
    const early = w.prompt("em1", "A-1 early");
    w.clock.advance(1000);
    expect((await w.run(ADD)).code).toBe(0);
    expect((await w.run([...ADD.slice(0, 2), "B-2", "other", ...ADD.slice(4)])).code).toBe(0);
    w.clock.advance(1000);
    const own = w.prompt("em1", "the first one is done");
    const other = w.prompt("em2", "A-1 done");
    const [n1, n2] = w.events("owner_need.added").map((e) => e.id);
    const run = (id: number | undefined, prompt: number, who: string) =>
      w.run(["owner-need", "met", String(id), "--owner-prompt", String(prompt)], w.as(who));
    // A prompt of another session, an earlier prompt, an unknown prompt.
    const bad: [number, string][] = [
      [other, "em1"],
      [early, "em1"],
      [999, "em1"],
      // A TL and an Engineer: not an EM.
      [own, "lead1"],
      [own, "eng1"],
    ];
    for (const [prompt, who] of bad) {
      const r = await run(n1, prompt, who);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("refused");
    }
    expect(w.events("owner_need.met")).toEqual([]);
    // One prompt meets one need; a second only when its text holds that card id.
    expect((await run(n1, own, "em1")).code).toBe(0);
    const again = await run(n2, own, "em1");
    expect(again.code).not.toBe(0);
    expect(w.events("owner_need.met")).toHaveLength(1);
    const both = w.prompt("em1", "A-1 and B-2 are done");
    expect((await run(n2, both, "em1")).code).toBe(0);
    expect((await run(n2, both, "em1")).code).not.toBe(0);
  });

  test("a prompt that met one need cannot meet another whose card id is not in its text", async () => {
    const w = world();
    expect((await w.run(ADD)).code).toBe(0);
    expect((await w.run([...ADD.slice(0, 2), "B-2", "other", ...ADD.slice(4)])).code).toBe(0);
    w.clock.advance(1000);
    const pid = w.prompt("em1", "done, A-1");
    const met = (id: number) =>
      w.run(["owner-need", "met", String(id), "--owner-prompt", String(pid)], w.as("em1"));
    expect((await met(1)).code).toBe(0);
    expect((await met(2)).code).not.toBe(0);
    expect(w.events("owner_need.met")).toHaveLength(1);
  });

  test("with no option an EM session is refused and the text names --owner-prompt", async () => {
    const w = world();
    expect((await w.run(ADD)).code).toBe(0);
    const r = await w.run(["owner-need", "met", "1"], w.as("em1"));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--owner-prompt");
    expect(w.events("owner_need.met")).toEqual([]);
  });
});

describe("devd owner-need add --check", () => {
  test("is refused with --env, with another machine and outside a session, and stores nothing", async () => {
    const w = world();
    const check = [...ADD, "--check", `test -f ${WATCHED}`];
    const cases: [string[], Record<string, string>][] = [
      [[...check, "--env", "KEY"], w.as("eng1")],
      [[...check, "--machine", "w2"], w.as("eng1")],
      [check, {}],
    ];
    for (const [argv, env] of cases) expect((await w.run(argv, env)).code).not.toBe(0);
    expect(w.events("owner_need.added")).toEqual([]);
  });

  test("a session adds a need with a check for its own machine", async () => {
    const w = world();
    const r = await w.run([...ADD, "--check", `test -f ${WATCHED}`], w.as("eng1"));
    expect(r.code).toBe(0);
    expect(w.events("owner_need.added")[0]?.data).toMatchObject({
      check: `test -f ${WATCHED}`,
      machine: "w1",
    });
  });
});

describe("owner-need met by prompt: edge cases", () => {
  const met = (w: ReturnType<typeof world>, id: number, pid: number) =>
    w.run(["owner-need", "met", String(id), "--owner-prompt", String(pid)], w.as("em1"));
  const second = (w: ReturnType<typeof world>, card: string) =>
    w.run([...ADD.slice(0, 2), card, "other", ...ADD.slice(4)]);

  test("a prompt that names MOX-90 does not meet the need of MOX-9", async () => {
    const w = world();
    await w.run([...ADD.slice(0, 2), "MOX-90", "x", ...ADD.slice(4)]);
    await w.run([...ADD.slice(0, 2), "MOX-9", "y", ...ADD.slice(4)]);
    w.clock.advance(1000);
    const pid = w.prompt("em1", "MOX-90 is done");
    expect((await met(w, 1, pid)).code).toBe(0);
    // The second need has id 3: the blocker of the first need wrote an event between them.
    expect((await met(w, 3, pid)).code).not.toBe(0);
    const ok = w.prompt("em1", "MOX-90 and MOX-9, both done.");
    expect((await met(w, 3, ok)).code).toBe(0);
  });

  test("a prompt with the same time as the need is refused", async () => {
    const w = world();
    await w.run(ADD);
    const same = w.prompt("em1", "A-1 done");
    expect((await met(w, 1, same)).code).not.toBe(0);
    expect(w.events("owner_need.met")).toEqual([]);
    w.clock.advance(1);
    expect((await met(w, 1, w.prompt("em1", "A-1 done"))).code).toBe(0);
  });

  test("the reuse check and the met event are written in one write transaction", async () => {
    const w = world();
    await w.run(ADD);
    await second(w, "B-2");
    w.clock.advance(1000);
    const pid = w.prompt("em1", "A-1 and B-2");
    let depth = 0;
    const inside: boolean[] = [];
    const atomically = w.store.atomicallyNow.bind(w.store);
    w.store.atomicallyNow = (fn) => {
      depth++;
      try {
        return atomically(fn);
      } finally {
        depth--;
      }
    };
    const getPrompt = w.store.getOwnerPrompt.bind(w.store);
    w.store.getOwnerPrompt = (n) => {
      inside.push(depth > 0);
      return getPrompt(n);
    };
    const { meetOwnerNeedByPrompt } = await import("../../../src/core/owner-need.ts");
    expect(meetOwnerNeedByPrompt(w.store, 1, "em1", pid)).toBeNull();
    expect(inside).toEqual([true]);
  });
});

describe("the check of a need", () => {
  test("no command changes the check of an existing need", async () => {
    const w = world();
    await w.run([...ADD, "--check", "test -f /x"], w.as("eng1"));
    w.clock.advance(1000);
    const pid = w.prompt("em1", "A-1 done");
    const tries = [
      ["owner-need", "met", "1", "--check", "true", "--owner-prompt", String(pid)],
      ["owner-need", "close", "1", "--reason", "r", "--check", "true"],
      ["owner-need", "add", "A-1", "again", "--kind", "decision", "--resource", "r", "--check"],
    ];
    for (const argv of tries) await w.run(argv, w.as("em1"));
    const { unmetOwnerNeeds } = await import("../../../src/core/owner-need.ts");
    expect(unmetOwnerNeeds(w.store).map((n) => n.check)).toEqual(["test -f /x"]);
    expect(w.events("owner_need.added")).toHaveLength(1);
    expect(w.events("owner_need.added")[0]?.data.check).toBe("test -f /x");
  });
});
