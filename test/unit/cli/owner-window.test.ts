import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { DIGEST_TEXT } from "../../../src/tick/em-digest.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-000000000001";
const WORKER_ENG = "00000000-0000-4000-8000-000000000002";

const base: NewSession = {
  session_id: ENG,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: ENG,
  cwd: "/w",
  status: "running",
  started_at: 1,
};

/** Runs a need's check without a process: `true` exits 0 and any other command exits 1. */
const fakeShell: NonNullable<CliDeps["exec"]> = async (req) =>
  ok({
    pid: 1,
    exitCode: req.args?.[1] === "true" ? 0 : 1,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 0,
  });

function world(config: Record<string, unknown> = {}) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/p" } }, ...config }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(base);
  store.insertSession({ ...base, session_id: EM, name: "em", role: "em", card_id: null });
  store.insertSession({ ...base, session_id: TL, name: "tl:p1", role: "tl", card_id: null });
  store.insertSession({ ...base, session_id: WORKER_ENG, name: "w", machine: "w1" });
  const forwarded: string[][] = [];
  async function cli(argv: readonly string[], session?: string, extra: Partial<CliDeps> = {}) {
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
      runner: () => {
        throw new Error("no runner");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
      exec: fakeShell,
      ...extra,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { store, cli, home, forwarded };
}

describe("an EM tell to the owner", () => {
  test("is refused unless it is a finding, the digest or NO_REPLY", async () => {
    const w = world();
    const echo = await w.cli(
      ["tell", "owner", "Passed on: stop the login work", "--class", "SUMMARY"],
      EM,
    );
    expect(echo.code).not.toBe(0);
    expect(echo.err).toContain("the owner gets only a need");
    expect(w.store.messagesOf(["owner"])).toEqual([]);
    const recorded = await w.cli(
      ["tell", "owner", "The answer is recorded", "--class", "SUMMARY"],
      EM,
    );
    expect(recorded.err).toContain("the owner gets only a need");
    const lead = await w.cli(["tell", "lead", "Passed on: x", "--class", "SUMMARY"], EM);
    expect(lead.code).not.toBe(0);
    expect(lead.err).toContain("the owner gets only a need");
    expect(w.store.messagesOf(["owner"])).toEqual([]);
    for (const kind of ["owner-finding", "digest"]) {
      const sent = await w.cli(
        ["tell", "owner", `Landed: ${kind}`, "--class", "SUMMARY", "--kind", kind],
        EM,
      );
      expect(sent.code).toBe(0);
    }
    expect(w.store.messagesOf(["owner"])).toHaveLength(2);
    const quiet = await w.cli(["tell", "owner", "NO_REPLY", "--class", "SUMMARY"], EM);
    expect(quiet.err).not.toContain("the owner gets only a need");
  });

  test("an ask for a need is stored", async () => {
    const w = world();
    const r = await w.cli(
      [
        "ask",
        "owner",
        "BLOCKED: need a key",
        "--class",
        "credential",
        "--default",
        "continue independent work",
      ],
      EM,
    );
    expect(r.code).toBe(0);
    expect(w.store.messagesOf(["owner"])).toHaveLength(1);
  });

  test("the command that the digest text names is stored", async () => {
    const w = world();
    const named = /`?(devd tell owner "<digest>"[^:]*?)(?:,| with)/.exec(DIGEST_TEXT)?.[1];
    expect(named).toBeDefined();
    const argv = [
      ...(named ?? "").replace("<digest>", "landed: nothing").matchAll(/"([^"]*)"|(\S+)/g),
    ]
      .map((m) => m[1] ?? m[2] ?? "")
      .slice(1);
    const r = await w.cli(argv, EM);
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(w.store.messagesOf(["owner"])).toHaveLength(1);
  });

  test("a tell from another role is unchanged", async () => {
    const w = world();
    const r = await w.cli(["tell", "owner", "SUMMARY x", "--class", "SUMMARY"], TL);
    expect(r.err).not.toContain("the owner gets only a need");
  });
});

describe("the role text", () => {
  const cos = readFileSync(join(REPO_ROOT, "roles", "chief-of-staff.md"), "utf8");
  test("holds no echo rule and still passes the order to the operator", () => {
    for (const s of [
      "tell the owner it is recorded",
      "tell the owner you passed it on",
      "tell the owner the answer is recorded",
    ])
      expect(cos).not.toContain(s);
    expect(cos).toContain("devd tell ops");
  });
  test("em.md has no plain tell owner", () => {
    const em = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8");
    for (const m of em.matchAll(/`devd tell owner[^`]*`/g))
      expect(m[0]).toMatch(/--kind (owner-finding|digest)/);
  });
});

describe("owner-need add refuses a need that already holds", () => {
  const add = (extra: string[], kind = "test-environment") => [
    "owner-need",
    "add",
    "C-1",
    "upload two images",
    "--kind",
    kind,
    "--resource",
    "r",
    ...extra,
  ];

  test("--check that exits 0 is refused, and one that exits 1 is stored", async () => {
    const w = world();
    await w.cli(["gap", "resource", "add", "test-environment", "r"], ENG);
    const met = await w.cli(add(["--check", "true"]), ENG);
    expect(met.code).not.toBe(0);
    expect(met.err).toContain("already-met");
    expect(unmetOwnerNeeds(w.store)).toEqual([]);
    const open = await w.cli(add(["--check", "false"]), ENG);
    expect(open.code).toBe(0);
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
  });

  test("a test-environment or credential need names both flags when it has neither", async () => {
    const w = world();
    await w.cli(["gap", "resource", "add", "test-environment", "r"], ENG);
    const r = await w.cli(add([]), ENG);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--check");
    expect(r.err).toContain("--env");
    await w.cli(["gap", "resource", "add", "human-action", "r"], ENG);
    expect((await w.cli(add([], "human-action"), ENG)).code).toBe(0);
  });

  test("--env of a variable set in the HQ credentials file is refused", async () => {
    const w = world();
    await w.cli(["gap", "resource", "add", "test-environment", "r"], ENG);
    const unset = await w.cli(add(["--env", "OWNER_WINDOW_KEY"]), ENG);
    expect(unset.code).toBe(0);
    writeFileSync(join(w.home, ".devd", "engineer.env"), "OWNER_WINDOW_KEY=abc\n");
    const set = await w.cli(add(["--env", "OWNER_WINDOW_KEY"]), ENG);
    expect(set.code).not.toBe(0);
    expect(set.err).toContain("already-met: OWNER_WINDOW_KEY is set");
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
  });

  test("a worker's check runs on the worker, before the forward", async () => {
    const w = world({
      hq: { host: "hq.example", user: "devd", key: "/k" },
    });
    const transport = {
      exec: async (_machine: string, argv: readonly string[]) => {
        w.forwarded.push([...argv]);
        return ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 0,
        });
      },
    };
    const met = await w.cli(add(["--check", "true"]), WORKER_ENG, { transport });
    expect(met.code).not.toBe(0);
    expect(met.err).toContain("already-met");
    expect(w.forwarded).toEqual([]);
    await w.cli(add(["--check", "false"]), WORKER_ENG, { transport });
    expect(w.forwarded.filter((a) => a.includes("owner-need"))).toHaveLength(1);
  });

  test("HQ does not run again a check that the worker ran", async () => {
    const w = world();
    await w.cli(["gap", "resource", "add", "test-environment", "r"], ENG);
    // The call a worker forwarded: its session row is of machine w1, and this process is HQ.
    const r = await w.cli(add(["--check", "true"]), WORKER_ENG);
    expect(r.code).toBe(0);
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
  });
});
