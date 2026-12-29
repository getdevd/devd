import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");

type Proc = { comm: string; uid?: number; argv0?: string };

/** A fake /proc over a chain of processes, the first being the process itself (pid 100). */
function readOf(chain: Proc[]) {
  const at = (pid: number): { p: Proc; ppid: number } => {
    const i = (100 - pid) / 10;
    const p = chain[i];
    if (p === undefined) throw new Error("no such process");
    return { p, ppid: i === chain.length - 1 ? 0 : pid - 10 };
  };
  return (pid: number, file: "stat" | "comm" | "status" | "cmdline"): string => {
    // A session user cannot read the exe link of a root process: any such read fails.
    if (String(file) === "exe") throw new Error("EACCES: permission denied");
    const { p, ppid } = at(pid);
    if (file === "comm") return `${p.comm}\n`;
    if (file === "status") return `Name:\t${p.comm}\nUid:\t${p.uid ?? 1000}\t0\t0\t0\n`;
    // There is no exe link in this table: a root process's link is unreadable to a session user.
    if (file === "cmdline") return `${p.argv0 ?? `/usr/bin/${p.comm}`}\0--state=x\0`;
    return `${pid} (${p.comm}) S ${ppid} 1 1`;
  };
}

async function walk(...chain: Proc[]): Promise<boolean | undefined> {
  const mod = await import("../../../src/cli/worker.ts");
  expect(typeof mod.sshdAbove).toBe("function");
  return mod.sshdAbove?.(readOf(chain), 100);
}

const me = { comm: "devd" };
const bash = { comm: "bash" };
const init = { comm: "systemd", uid: 0 };

describe("the ancestor walk", () => {
  test("a root tailscaled ancestor counts as an ssh session", async () => {
    const ts = { comm: "tailscaled", uid: 0, argv0: "/usr/sbin/tailscaled" };
    expect(await walk(me, bash, ts, init)).toBe(true);
  });

  test("an sshd ancestor counts as an ssh session", async () => {
    expect(await walk(me, bash, { comm: "sshd", uid: 0 }, init)).toBe(true);
  });

  test("neither sshd nor tailscaled above is not an ssh session", async () => {
    expect(await walk(me, bash, { comm: "tmux: server" }, init)).toBe(false);
  });

  test("a user's process only named tailscaled is not an ssh session", async () => {
    const fake = { comm: "tailscaled", uid: 1000, argv0: "/usr/sbin/tailscaled" };
    expect(await walk(me, bash, fake, init)).toBe(false);
  });

  test("a root process named tailscaled with another argv0 is not an ssh session", async () => {
    const fake = { comm: "tailscaled", uid: 0, argv0: "/opt/other/evil" };
    expect(await walk(me, bash, fake, init)).toBe(false);
  });
});

let home: string;
let clock: FakeClock;
let verifierCalls: number;

beforeEach(() => {
  clock = new FakeClock(10_000_000);
  verifierCalls = 0;
  home = tempDir("verify-reset-origin-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", verify_failure_limit: 3 }),
  );
});

function withStore<T>(f: (s: Store) => T): T {
  const s = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return f(s.value);
  } finally {
    s.value.close();
  }
}

function capCard() {
  withStore((s) => {
    for (let i = 0; i < 3; i++) {
      const a = s.admitVerify(CARD).admitted;
      if (a === null) throw new Error("refused");
      s.settleVerify(CARD, a, true);
    }
  });
}

function depsOf(env: Record<string, string>, out: string[], err: string[]): CliDeps {
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  return {
    clock,
    env: { HOME: home, ...env },
    cwd: markCheckout(home),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => JSON.stringify({ card: CARD }),
    // The stub verifier: the cap check runs before it, so a call here is past the cap.
    verifyCard: async () => {
      verifierCalls++;
      return { result: null, error: null };
    },
  };
}

/** `devd worker verify-reset` as the HQ channel runs it on the session machine. */
async function workerReset(underSshd: boolean, env: Record<string, string> = {}) {
  const out: string[] = [];
  await main(["worker", "verify-reset"], { ...depsOf(env, out, []), underSshd: () => underSshd });
  return out.join("");
}

/** The real `devd verify` CLI for the card, with a stub verifier. */
async function verifyCli() {
  const checkFile = join(home, "check.json");
  writeFileSync(checkFile, JSON.stringify({ no_behaviour: "a docs change" }));
  const err: string[] = [];
  const code = await main(["verify", "--card", CARD, "--check", checkFile], depsOf({}, [], err));
  return { code, err: err.join("") };
}

describe("the worker's verify reset", () => {
  test("a reset from the HQ channel clears the attempts and the capped card proceeds", async () => {
    capCard();
    const refused = await verifyCli();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("blocked after 3 failed verifies");
    expect(verifierCalls).toBe(0);
    const reply = await workerReset(true);
    expect(reply).toContain("cleared");
    expect(withStore((s) => s.verifyBudget(CARD, 3))).toEqual({
      failures: 0,
      running: 0,
      blocked: false,
    });
    const after = await verifyCli();
    expect(after.err).not.toContain("blocked after");
    expect(verifierCalls).toBe(1);
  });

  test("a reset from outside the HQ channel is refused and leaves the attempts", async () => {
    capCard();
    const reply = await workerReset(false);
    expect(reply).toContain("a verify reset comes from HQ only");
    expect(withStore((s) => s.verifyBudget(CARD, 3))).toEqual({
      failures: 3,
      running: 0,
      blocked: true,
    });
    const still = await verifyCli();
    expect(still.err).toContain("blocked after 3 failed verifies");
    expect(verifierCalls).toBe(0);
  });

  test("a session's own call is refused even with an ssh ancestor", async () => {
    capCard();
    const reply = await workerReset(true, {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s1",
    });
    expect(reply).toContain("a verify reset comes from HQ only");
    expect(withStore((s) => s.verifyBudget(CARD, 3)).failures).toBe(3);
  });
});
