import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

let binary = "";

// The compile (killed at 120 s by buildHostBinary) is shared by the run. The children of one test
// start in batches of at most one per core. The child deadline only guards against a hang.
const COMPILE_MS = 120_000;
const CHILD_MS = 60_000;
const BATCH = availableParallelism();
const BATCHES = Math.ceil(10 / BATCH);
const TEST_MS = BATCHES * CHILD_MS + 10_000;

/** Runs the jobs in batches of at most BATCH at once; returns the results in order. Every job of a batch settles before a failure is thrown. */
async function inBatches<T>(jobs: (() => Promise<T>)[]): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < jobs.length; i += BATCH) {
    // allSettled: a failed job must not leave its batch mates running past the test.
    const settled = await Promise.allSettled(jobs.slice(i, i + BATCH).map((job) => job()));
    for (const r of settled) {
      if (r.status === "rejected") throw r.reason;
      out.push(r.value);
    }
  }
  return out;
}

function assertNotHung(label: string, res: { timedOut: boolean }): void {
  if (res.timedOut) throw new Error(`child hung: ${label}`);
}

beforeAll(async () => {
  binary = await buildHostBinary();
}, COMPILE_MS + 2_000);

const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-000000000001";
const GR = "00000000-0000-4000-8000-0000000000b1";

const base: NewSession = {
  session_id: EM,
  name: "em",
  role: "em",
  card_id: null,
  project: null,
  machine: "hq",
  runtime: "fake",
  handle: EM,
  cwd: "/w",
  status: "running",
  started_at: 1,
};

/** A home with an EM and a TL session; returns the home and the database path. */
function world(): { home: string; db: string } {
  const home = lastingTempDir("devd-refusals-", () => {});
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: { p1: { repo: "/p" } } }),
  );
  const db = join(home, ".devd", "devd.db");
  const opened = Store.open(db, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession(base);
  opened.value.insertSession({ ...base, session_id: TL, name: "tl:p1", role: "tl", project: "p1" });
  opened.value.insertSession({
    ...base,
    session_id: ENG,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    handle: ENG,
  });
  opened.value.insertSession({
    ...base,
    session_id: GR,
    name: "groomer",
    role: "groomer",
    handle: GR,
  });
  opened.value.close();
  return { home, db };
}

function messageCount(db: string): number {
  const opened = Store.open(db, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    return opened.value.maxMessageId();
  } finally {
    opened.value.close();
  }
}

const VERBS: string[] = ["ask", "tell"];
const LONG = `BLOCKED ${"x".repeat(400)}`;
// [name, session, to, text, stderr part]
const CASES: [string, string, string, string, string][] = [
  ["untagged", EM, "owner", "no tag here", "BLOCKED, RELEASE or SUMMARY"],
  ["too-long", EM, "owner", LONG, "at most 400"],
  ["unknown destination", EM, "nobody", "hello", "send to em, tl"],
  ["empty text", EM, "lead", "", "nonempty text"],
  ["role", TL, "lead", "x", "only the EM may send to the lead"],
];

test(
  "the built devd refuses ten sends with exit 1, the fix on stderr and no new message row",
  async () => {
    const runs = CASES.flatMap(([name, session, to, text, part]) =>
      VERBS.map((verb) => async () => {
        const { home, db } = world();
        const args =
          verb === "ask" && to === "owner"
            ? ["--class", "goal", "--default", "skip"]
            : verb === "tell" && session === EM && (to === "owner" || to === "lead")
              ? ["--kind", "owner-finding"]
              : [];
        const res = await exec({
          cmd: binary,
          args: [verb, to, text, ...args],
          purpose: `test: devd ${verb} refused (${name})`,
          timeoutMs: CHILD_MS,
          env: childEnv(home, { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
        });
        assertNotHung(`${verb} ${name}`, res);
        return { name, verb, part, res, count: messageCount(db) };
      }),
    );
    for (const { name, verb, part, res, count } of await inBatches(runs)) {
      const label = `${verb} ${name}`;
      expect([label, res.exitCode]).toEqual([label, 1]);
      expect([label, res.stderr]).toEqual([
        label,
        expect.stringContaining(`devd ${verb}: refused`),
      ]);
      expect([label, res.stderr]).toEqual([label, expect.stringContaining(part)]);
      expect([label, count]).toEqual([label, 0]);
    }
  },
  TEST_MS,
);

const IDS: [string, string | undefined][] = [
  ["em", EM],
  ["tl", TL],
  ["engineer", ENG],
  ["groomer", GR],
  ["no session", undefined],
];

async function run(binary: string, home: string, args: string[], session?: string) {
  const res = await exec({
    cmd: binary,
    args,
    purpose: `test: devd ${args.join(" ").slice(0, 40)}`,
    timeoutMs: CHILD_MS,
    env: childEnv(
      home,
      session === undefined ? {} : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session },
    ),
  });
  assertNotHung(args.join(" ").slice(0, 40), res);
  return res;
}

test(
  "the built devd sends ask lead and tell lead only for the EM",
  async () => {
    const runs = VERBS.flatMap((verb) =>
      IDS.map(([name, session]) => async () => {
        const { home, db } = world();
        // An EM tell to the lead is an owner send and needs an owner kind.
        const kind = verb === "tell" && name === "em" ? ["--kind", "owner-finding"] : [];
        const res = await run(binary, home, [verb, "lead", "x", ...kind], session);
        const opened = Store.open(db, new FakeClock(1));
        if (!opened.ok) throw new Error(opened.error.kind);
        const stored = opened.value.messagesOf(["owner"]);
        const count = opened.value.maxMessageId();
        opened.value.close();
        return { label: `${verb} lead as ${name}`, name, res, count, stored };
      }),
    );
    for (const { label, name, res, count, stored } of await inBatches(runs)) {
      if (name === "em") {
        expect([label, res.exitCode]).toEqual([label, 0]);
        expect([label, count]).toEqual([label, 1]);
        expect([label, stored.length]).toEqual([label, 1]);
        expect([label, stored[0]?.to_addr]).toEqual([label, "owner"]);
        continue;
      }
      expect([label, res.exitCode]).toEqual([label, 1]);
      expect([label, res.stderr]).toEqual([label, expect.stringContaining("refused role")]);
      expect([label, res.stderr]).toEqual([label, expect.not.stringContaining("nonempty")]);
      expect([label, res.stdout]).toEqual([label, expect.not.stringContaining("nonempty")]);
      expect([label, count]).toEqual([label, 0]);
    }
  },
  TEST_MS,
);

test(
  "the built devd correlates an owner answer to ask lead and records the ask as routed from the EM",
  async () => {
    const { home, db } = world();
    expect((await run(binary, home, ["ask", "lead", "may we spend?"], EM)).exitCode).toBe(0);
    const opened = Store.open(db, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    const ask = opened.value.maxMessageId();
    expect(ask).toBeGreaterThan(0);
    const routed = opened.value.eventsOfKind("ask.routed").find((e) => e.data.message === ask);
    const stored = opened.value.getMessage(ask);
    expect(stored?.to_addr).toBe("owner");
    expect(routed?.data.routed_from).toBe("em");
    expect(stored).not.toHaveProperty("routed_from");
    opened.value.close();
    expect((await run(binary, home, ["answer", String(ask), "yes"])).exitCode).toBe(0);
    const again = Store.open(db, new FakeClock(1));
    if (!again.ok) throw new Error(again.error.kind);
    const reply = again.value.messagesOf([EM]).find((m) => m.reply_to === ask);
    again.value.close();
    expect(reply).toMatchObject({ from_addr: "owner", text: "yes" });
    const shown = await run(binary, home, ["messages", "em"], EM);
    expect(shown.stdout).toContain(`re ${ask}`);
    expect(shown.stdout).toContain("yes");
  },
  3 * CHILD_MS + 10_000,
);
