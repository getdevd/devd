/** `devd spawn` on a standalone install takes its Engineer count from the stored plan. */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { withPath } from "../../helpers/env.ts";
import { fakeProbe } from "../../helpers/preflight.ts";

const GIT_DEADLINE_MS = 60_000;
const BUDGET_MS = 12 * GIT_DEADLINE_MS * 2 + 30_000;

/** A `claude` on PATH that logs each call and answers a Pro login: any plan read shows in the log. */
function claudeShim(dir: string): { readonly bin: string; readonly log: string } {
  const bin = join(dir, "claude-shim");
  const log = join(dir, "claude-calls.txt");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\necho "$@" >> "${log}"\necho '{"loggedIn":true,"subscriptionType":"pro"}'\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  return { bin, log };
}

/** The env that lets the plan, not a ledger cap, decide: no `DEVD_BOX_MAX_CHILDREN`. */
const NO_CAP = { DEVD_BOX_MAX_CHILDREN: undefined };

test(
  "a spawn counts Engineers from the stored plan, reads no plan, and makes the base's login check",
  async () => {
    const t = await engineerRepo();
    const shim = claudeShim(join(t.repo.home, ".devd"));
    const env = { ...NO_CAP, PATH: withPath(shim.bin) };
    t.db((s) => s.appendEvent("machine.plan", { plan: "pro", read_at: 1 }));
    let logins = 0;
    t.machine.probe = fakeProbe({
      claudeLoggedIn: async () => {
        logins += 1;
        return true;
      },
    });
    const first = await t.cli(["spawn", "engineer", "--card", "A-1"], t.repo.dir, env);
    expect(first.code).toBe(0);
    // The login check runs once per spawn, exactly where it ran before the plan existed.
    expect(logins).toBe(1);
    const second = await t.cli(["spawn", "engineer", "--card", "A-2"], t.repo.dir, env);
    expect(second.code).toBe(1);
    expect(second.err).toContain("the limit is 1");
    // The spawn command never runs `claude auth status` for the plan.
    expect(existsSync(shim.log) ? readFileSync(shim.log, "utf8") : "").toBe("");
  },
  BUDGET_MS,
);

test(
  "with no Claude login a spawn is refused where it was refused before, whatever the plan",
  async () => {
    const t = await engineerRepo();
    const shim = claudeShim(join(t.repo.home, ".devd"));
    const env = { ...NO_CAP, PATH: withPath(shim.bin) };
    t.db((s) => s.appendEvent("machine.plan", { plan: "max_20x", read_at: 1 }));
    let logins = 0;
    t.machine.probe = fakeProbe({
      claudeLoggedIn: async () => {
        logins += 1;
        return false;
      },
    });
    const res = await t.cli(["spawn", "engineer", "--card", "A-1"], t.repo.dir, env);
    expect(res.code).toBe(1);
    expect(res.err).toContain("claude auth login");
    expect(logins).toBe(1);
    t.db((s) => expect(s.runningSessions()).toEqual([]));
    expect(existsSync(shim.log) ? readFileSync(shim.log, "utf8") : "").toBe("");
  },
  BUDGET_MS,
);
