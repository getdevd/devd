import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";

async function run(argv: string[], session?: string) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { devd: { repo: "/p" } } }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: "devd",
    machine: "hq",
    runtime: "fake",
    handle: EM,
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected");
  };
  const runner: SessionRunner = {
    start: unexpected,
    resume: unexpected,
    stop: unexpected,
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    once: unexpected,
    detach: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    status: async () => ok("running"),
  };
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: {
      HOME: home,
      ...(session === undefined
        ? {}
        : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
    },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    codeHost: () => {
      throw new Error("no code host");
    },
    git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  return { code, out, err, store: opened.value };
}

function kinds(store: Store): { ask_kind: string | null; to_addr: string; owner: string | null }[] {
  return store
    .messagesSince(0)
    .filter((m) => m.type === "ask")
    .map((m) => ({ ask_kind: m.ask_kind ?? null, to_addr: m.to_addr, owner: m.owner ?? null }));
}

describe("devd ask --kind to a non-owner recipient", () => {
  test("scope-extension to tl:devd stores the kind", async () => {
    const res = await run(
      ["ask", "tl:devd", "may I edit src/x.ts?", "--kind", "scope-extension"],
      EM,
    );
    expect(res.code).toBe(0);
    expect(kinds(res.store)).toEqual([
      { ask_kind: "scope-extension", to_addr: "tl:devd", owner: "tl:devd" },
    ]);
  });

  test("scope-extension to em is refused and names tl:devd", async () => {
    const res = await run(["ask", "em", "may I edit src/x.ts?", "--kind", "scope-extension"], EM);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("tl:devd");
    expect(kinds(res.store)).toEqual([]);
  });

  test("an ask with no --kind stores a null kind", async () => {
    const res = await run(["ask", "tl:devd", "a plain question"], EM);
    expect(res.code).toBe(0);
    expect(kinds(res.store)).toEqual([{ ask_kind: null, to_addr: "tl:devd", owner: null }]);
  });

  test("--kind owner-decision to the owner still works", async () => {
    const res = await run(
      [
        "ask",
        "owner",
        "BLOCKED q",
        "--class",
        "owner-decision",
        "--kind",
        "owner-decision",
        "--default",
        "skip it",
      ],
      EM,
    );
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(kinds(res.store)[0]?.ask_kind).toBe("owner-decision");
  });
});
