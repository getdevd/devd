import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { findSession } from "../../../src/sessions/lifecycle.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const Listing = z.object({
  sessions: z.array(z.object({ session_id: z.string(), role: z.string() })),
});

const home = () => {
  const h = tempDir();
  mkdirSync(join(h, ".devd"));
  writeFileSync(
    join(h, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, claude_model: "m" }),
  );
  return h;
};

function open(h: string, clock = new FakeClock(5_000)): Store {
  const s = Store.open(join(h, ".devd", "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

let at = 100;
function add(
  store: Store,
  id: string,
  card: string,
  o: { verifier?: true; gone?: boolean; name?: string; machine?: string } = {},
) {
  store.insertSession({
    session_id: id,
    name: o.name ?? `${o.verifier === true ? "ver" : "eng"}:${card}`,
    role: "engineer",
    card_id: card,
    project: null,
    machine: o.machine ?? "hq",
    runtime: "fake",
    handle: id,
    cwd: "/x",
    status: "running",
    started_at: at++,
    ...(o.verifier === true ? { verifier: true } : {}),
  });
  if (o.gone === true) store.recordSessionExit(id, "stop");
}

/** Criterion 1's store: a gone Engineer and a live verifier on A-1, a live Engineer and a gone verifier on B-1. */
function seed(store: Store) {
  add(store, "e1", "A-1", { gone: true });
  add(store, "v1", "A-1", { verifier: true });
  add(store, "e2", "B-1");
  add(store, "v2", "B-1", { verifier: true, gone: true, name: "ver:B-1" });
}

function fakes(store: Store) {
  const resumed: [string, string][] = [];
  const delivered: [string, string][] = [];
  return {
    resumed,
    delivered,
    deps: {
      store,
      resume: async (r: { session_id: string }, t: string) => void resumed.push([r.session_id, t]),
      deliver: async (r: { session_id: string }, t: string) =>
        void delivered.push([r.session_id, t]),
    },
  };
}

async function cli(h: string, argv: string[]) {
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(5_000),
    env: { HOME: h },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      out += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  return { code, out };
}

async function sendRequest(
  deps: Parameters<typeof import("../../../src/sessions/target.ts").sendRequest>[0],
  req: Parameters<typeof import("../../../src/sessions/target.ts").sendRequest>[1],
  text: string,
) {
  const mod = await import("../../../src/sessions/target.ts").catch(() => null);
  expect(mod?.sendRequest).toBeDefined();
  if (mod === null) throw new Error("no module");
  return mod.sendRequest(deps, req, text);
}

describe("request targets", () => {
  test("list and show print the real role; every row stays", async () => {
    const h = home();
    const store = open(h);
    seed(store);
    store.close();
    const list = await cli(h, ["sessions", "--cached", "--json", "--all"]);
    const rows = Listing.parse(JSON.parse(list.out)).sessions;
    expect(Object.fromEntries(rows.map((r) => [r.session_id, r.role]))).toEqual({
      e1: "engineer",
      v1: "verifier",
      e2: "engineer",
      v2: "verifier",
    });
    const expected = { e1: "engineer", v1: "verifier", e2: "engineer", v2: "verifier" };
    for (const [id, role] of Object.entries(expected)) {
      const shown = await cli(h, ["session", "show", id]);
      expect(shown.out).toContain(`role: ${role}`);
    }
  });

  test("an edit request resumes the gone Engineer once, never the verifier", async () => {
    const store = open(home());
    seed(store);
    const f = fakes(store);
    const r = await sendRequest(f.deps, { role: "engineer", card: "A-1" }, "edit it");
    expect(r.ok).toBe(true);
    expect(f.resumed).toEqual([["e1", "edit it"]]);
    expect(f.delivered).toEqual([]);
  });

  test("a verification request reaches the live verifier with no resume", async () => {
    const store = open(home());
    seed(store);
    const f = fakes(store);
    await sendRequest(f.deps, { role: "verifier", card: "A-1" }, "verify it");
    expect(f.delivered).toEqual([["v1", "verify it"]]);
    expect(f.resumed).toEqual([]);
  });

  test("live Engineer and verifier each get their own request; others get nothing", async () => {
    const store = open(home());
    add(store, "old", "A-1", { gone: true });
    add(store, "e", "A-1");
    add(store, "v", "A-1", { verifier: true, name: "ver:A-1" });
    add(store, "other", "B-1");
    const f = fakes(store);
    await sendRequest(f.deps, { role: "engineer", card: "A-1" }, "edit");
    await sendRequest(f.deps, { role: "verifier", card: "A-1" }, "check");
    expect(f.delivered).toEqual([
      ["e", "edit"],
      ["v", "check"],
    ]);
    expect(f.resumed).toEqual([]);
  });

  test("a named session id is checked against the request's role and card", async () => {
    const store = open(home());
    seed(store);
    const f = fakes(store);
    const ok = await sendRequest(f.deps, { role: "verifier", card: "A-1", session: "v1" }, "x");
    expect(ok.ok && ok.row.session_id).toBe("v1");
    const role = await sendRequest(f.deps, { role: "engineer", card: "A-1", session: "v1" }, "x");
    expect(role).toEqual({ ok: false, refusal: "expected role engineer, actual role verifier" });
    const card = await sendRequest(f.deps, { role: "engineer", card: "A-1", session: "e2" }, "x");
    expect(card).toEqual({ ok: false, refusal: "expected card A-1, actual card B-1" });
    expect(f.delivered).toEqual([["v1", "x"]]);
    expect(f.resumed).toEqual([]);
  });

  test("name reuse resolves as findSession documents", () => {
    const store = open(home());
    add(store, "g1", "A-1", { gone: true });
    add(store, "g2", "A-1", { gone: true });
    expect(findSession(store, "eng:A-1")?.session_id).toBe("g2");
    add(store, "l", "A-1");
    expect(findSession(store, "eng:A-1")?.session_id).toBe("l");
    expect(findSession(store, "hq/eng:A-1")?.session_id).toBe("l");
    expect(findSession(store, "g1")?.session_id).toBe("g1");
    add(store, "h", "C-1", { machine: "hq", gone: true });
    add(store, "w", "C-1", { machine: "w1" });
    expect(findSession(store, "eng:C-1")?.session_id).toBe("w");
    expect(findSession(store, "hq/eng:C-1")?.session_id).toBe("h");
  });

  test("history survives a reopen", async () => {
    const h = home();
    const store = open(h);
    add(store, "first", "A-1", { gone: true });
    add(store, "e1", "A-1", { gone: true });
    add(store, "v1", "A-1", { verifier: true });
    const f = fakes(store);
    await sendRequest(f.deps, { role: "engineer", card: "A-1" }, "edit");
    store.markSessionResumed("e1");
    store.close();
    const again = open(h);
    expect(again.getSession("first")?.exit_reason).toBe("stop");
    expect(again.getSession("e1")?.resumed_at).toBe(5_000);
    expect(again.getSession("v1")?.status).toBe("running");
    const g = fakes(again);
    await sendRequest(g.deps, { role: "verifier", card: "A-1" }, "check");
    expect(g.delivered).toEqual([["v1", "check"]]);
    expect(g.resumed).toEqual([]);
  });
});
