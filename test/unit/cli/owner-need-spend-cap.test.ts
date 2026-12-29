/**
 * A spend ask under a recorded daily cap is granted by code: the need, its met event and one
 * `spend.granted` are written together. Above the cap, or with no cap, the need stays unmet.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = Date.parse("2026-12-11T10:00:00Z");
const DAY = 86_400_000;

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: { p: { repo: home } },
      spend: { provider_caps: { "image-provider": { day_usd: 30, decision: "d-00000036" } } },
    }),
  );
  const clock = new FakeClock(START);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  opened.value.addGapResource("p", "spend", "image-run");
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
  const run = async (...extra: string[]) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_ID: "eng", DEVD_SESSION_SECRET: "s" },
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
    const code = await main(
      [
        "owner-need",
        "add",
        "MOX-1",
        "one more run",
        "--kind",
        "spend",
        "--resource",
        "image-run",
        ...extra,
      ],
      deps,
    );
    return { code, out, err };
  };
  const read = <T>(f: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error("store");
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  };
  const seed = (usd: number) =>
    read((s) => {
      s.appendEvent("spend.granted", {
        cap: "image-provider",
        usd,
        card: "MOX-0",
        day: new Date(clock.now()).toISOString().slice(0, 10),
        decision: "d-00000036",
      });
    });
  return { run, read, clock, seed };
}

const ASK = ["--usd", "1.5", "--cap", "image-provider"];

test("an ask under the cap is stored, met and granted, with its amount and cap", async () => {
  const r = rig();
  const res = await r.run(...ASK);
  expect(res.code).toBe(0);
  expect(res.out).toBe("granted: 1.5 of image-provider, decision d-00000036\n");
  const added = r.read((s) => s.eventsOfKind("owner_need.added"));
  expect(added[0]?.data).toMatchObject({ usd: 1.5, cap: "image-provider" });
  const met = r.read((s) => s.eventsOfKind("owner_need.met"));
  expect(met).toHaveLength(1);
  expect(met[0]?.data.answer).toBe("spend granted: 1.5 USD of image-provider, decision d-00000036");
  expect(r.read((s) => s.eventsOfKind("spend.granted"))).toHaveLength(1);
  expect(r.read((s) => unmetOwnerNeeds(s))).toHaveLength(0);
});

test("an ask above the day's remaining amount stays unmet, and grants the next UTC day", async () => {
  const r = rig();
  r.seed(29);
  const res = await r.run(...ASK);
  expect(res.code).toBe(0);
  expect(res.out).toContain("used 29 of 30");
  expect(res.out).toContain("1 remains");
  const unmet = r.read((s) => unmetOwnerNeeds(s));
  expect(unmet).toHaveLength(1);
  expect(r.read((s) => s.eventsOfKind("spend.granted"))).toHaveLength(1);
  expect(r.read((s) => s.eventsOfKind("owner_need.added")).at(-1)?.data).toMatchObject({
    usd: 1.5,
    cap: "image-provider",
  });
  r.clock.advance(DAY);
  const next = await r.run(...ASK);
  expect(next.out).toContain("granted: 1.5");
  expect(r.read((s) => s.eventsOfKind("spend.granted"))).toHaveLength(2);
});

test("two asks of 20 against 30 grant one, also when the two calls overlap", async () => {
  const r = rig();
  const [a, b] = await Promise.all([
    r.run("--usd", "20", "--cap", "image-provider"),
    r.run("--usd", "20", "--cap", "image-provider"),
  ]);
  expect([a.out.startsWith("granted"), b.out.startsWith("granted")].sort()).toEqual([false, true]);
  expect(r.read((s) => s.eventsOfKind("spend.granted"))).toHaveLength(1);
  expect(r.read((s) => unmetOwnerNeeds(s))).toHaveLength(1);
});

test("an unknown cap name stores an unmet need", async () => {
  const r = rig();
  const res = await r.run("--usd", "1", "--cap", "other");
  expect(res.code).toBe(0);
  expect(res.out).toContain("no cap named other");
  expect(r.read((s) => unmetOwnerNeeds(s))).toHaveLength(1);
  expect(r.read((s) => s.eventsOfKind("spend.granted"))).toHaveLength(0);
});

test("a bad amount or a missing flag is refused and writes nothing", async () => {
  const r = rig();
  for (const usd of ["0", "-5", "abc", "1e3", ""]) {
    const res = await r.run(`--usd=${usd}`, "--cap", "image-provider");
    expect(res.code).toBe(2);
  }
  expect((await r.run("--cap", "image-provider")).code).toBe(2);
  expect((await r.run("--usd", "1")).code).toBe(2);
  expect(r.read((s) => s.eventsOfKind("owner_need.added"))).toHaveLength(0);
});

test("a cap name that is an inherited property is no cap", async () => {
  const r = rig();
  for (const cap of ["constructor", "toString", "__proto__"]) {
    const res = await r.run("--usd", "1", "--cap", cap);
    expect(res.code).toBe(0);
    expect(res.out).toContain(`no cap named ${cap}`);
  }
  expect(r.read((s) => s.eventsOfKind("spend.granted"))).toHaveLength(0);
  expect(r.read((s) => unmetOwnerNeeds(s))).toHaveLength(3);
});
