/**
 * An Engineer's `devd owner-need add` for a resource of its project's kit is refused while the
 * entry's check passes on its machine, and is recorded with that check when it fails.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const output = (exitCode: number, stdout: string): RunOutput => ({
  pid: 1,
  exitCode,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 0,
});

function rig(on: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const tick = on ? { preflight_all_paths: true } : {};
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: { p: { repo: home, kit: "k", tick } } }),
  );
  const env = { HOME: home, DEVD_SESSION_ID: "eng", DEVD_SESSION_SECRET: "s" };
  mkdirSync(join(home, ".devd", "kits"));
  writeFileSync(
    join(home, ".devd", "kits", "k.json"),
    JSON.stringify({
      environment: "k",
      resources: [
        {
          name: "stg-key",
          aliases: [],
          check: "probe-stg",
          use: "read it from the staging vault",
          cap: "no spend",
        },
      ],
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  opened.value.addGapResource("p", "credential", "stg-key");
  opened.value.insertSession({
    session_id: "eng",
    name: "eng",
    role: "engineer",
    card_id: "MOX-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "eng",
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("s"),
  });
  opened.value.close();
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  const ran: string[] = [];
  const run = async (checkExit: number) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env,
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
      exec: async (req) => {
        ran.push(req.args?.join(" ") ?? "");
        return ok(output(checkExit, ""));
      },
    };
    const code = await main(
      [
        "owner-need",
        "add",
        "MOX-1",
        "staging key",
        "--kind",
        "credential",
        "--resource",
        "stg-key",
      ],
      deps,
    );
    return { code, out, err };
  };
  const added = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error("store");
    try {
      return s.value.eventsOfKind("owner_need.added");
    } finally {
      s.value.close();
    }
  };
  return { run, added, ran };
}

test("the ask is refused with the use line while the entry's check passes", async () => {
  const r = rig(true);
  const res = await r.run(0);
  expect(res.code).not.toBe(0);
  expect(res.err).toContain("read it from the staging vault");
  expect(r.ran).toEqual(["-c probe-stg"]);
  expect(r.added()).toHaveLength(0);
});

test("the ask is recorded with the entry's check when the check fails", async () => {
  const r = rig(true);
  const res = await r.run(1);
  expect(res.code).toBe(0);
  const added = r.added();
  expect(added).toHaveLength(1);
  expect(added[0]?.data).toMatchObject({ resource: "stg-key", check: "probe-stg", kit: "k" });
  // A second ask for the same resource joins the open need instead of adding one.
  const again = await r.run(1);
  expect(again.code).toBe(0);
  expect(again.out).toContain("already asks");
  expect(r.added()).toHaveLength(1);
});

test("with the setting off the kit is not read: the ask still needs its own check", async () => {
  const r = rig(false);
  const res = await r.run(0);
  expect(res.code).toBe(2);
  expect(r.ran).toEqual([]);
  expect(r.added()).toHaveLength(0);
});
