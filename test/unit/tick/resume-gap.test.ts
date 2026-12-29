/** A satisfied stop either resumes or gets one named hold: the gap of a stop that a duplicate replaced. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;

/** One running Engineer of card A-1; `pass` runs the rules of the project p once, a minute later. */
function world(
  opts: {
    version?: () => string;
    runner?: StubRunner;
    afterWake?: (w: { store: Store }) => void;
    rows?: object[];
  } = {},
) {
  const dir = tempDir("devd-level-");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
    }),
  );
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = opts.runner ?? new StubRunner();
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => {
      const done = await body();
      opts.afterWake?.({ store });
      return done;
    },
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: opts.rows ?? [] }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
      httpGet: async () => ({ status: 200, body: opts.version?.() ?? "no commit here" }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    await produceRules("p", ctx);
  };
  const kinds = (kind: string) => store.eventsOfKind(kind);
  const stops = () => kinds("tick.wait-stop");
  /** The resumes of the session that carry the id of a stop. */
  const resumesOf = (stop: number) => kinds("session.resume").filter((e) => e.data.stop === stop);
  return { store, clock, runner, ctx, pass, kinds, stops, resumesOf, dir };
}
const ask = (w: ReturnType<typeof world>) =>
  w.store.addMessage({ kind: "session-ask", type: "ask", from: ID, to: "tl:p", text: "q?" });
const answer = (w: ReturnType<typeof world>, id: number) =>
  w.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: "a",
    reply_to: id,
  });

/** The stop 906937 of HQ: an intent, then a second record of the same wait, then the exit. */
function duplicated(opts: Parameters<typeof world>[0] = {}, until?: string) {
  const w = world(opts);
  const id = ask(w);
  w.store.setWait(ID, "which way", 60, until ?? `reply:${id}`);
  const row = w.store.getSession(ID);
  const data = {
    session: ID,
    card: "A-1",
    project: "p",
    until: (row?.wait_started_at ?? 0) + 60 * MIN,
    reason: "which way",
    started: row?.wait_started_at ?? 0,
    rule: "waiting",
    condition:
      until === undefined
        ? { kind: "reply", ref: String(id) }
        : { kind: "deploy", ref: until.slice(7) },
  };
  const first = w.store.appendEvent("tick.wait-stop", data);
  const second = w.store.appendEvent("tick.wait-stop", { ...data, hand: false });
  w.store.recordSessionExit(ID, "stop", "tl:p");
  return { w, id, first, second };
}

/** One pass gives the named hold of the older stop; two more add none. */
async function expectOneHold(w: World, first: number) {
  await w.pass();
  const held = () => w.kinds("tick.resume-held").filter((e) => e.data.stop === first);
  expect(held()).toHaveLength(1);
  expect(held()[0]?.data).toMatchObject({ why: "newer-stop" });
  expect(typeof held()[0]?.data.since).toBe("number");
  await w.pass();
  await w.pass();
  expect(held()).toHaveLength(1);
}

type World = ReturnType<typeof world>;

test("a stop that a duplicate replaced gets its hold in one pass, the newer stop the resume", async () => {
  const { w, id, first, second } = duplicated();
  answer(w, id);
  await w.pass();
  expect(w.resumesOf(second)).toHaveLength(1);
  expect(w.kinds("tick.resume-held").filter((e) => e.data.stop === first)).toHaveLength(1);
  await expectOneHold(w, first);
  expect(w.resumesOf(second)).toHaveLength(1);
});

test("a replaced stop that waits on a deploy is held once the deploy shows", async () => {
  let shown = "no commit here";
  const commit = "a".repeat(40);
  const { w, first } = duplicated({ version: () => shown }, `deploy:p@${commit}`);
  await w.pass();
  expect(w.kinds("tick.resume-held").filter((e) => e.data.stop === first)).toEqual([]);
  shown = `${commit}\n`;
  await expectOneHold(w, first);
});

test("an unanswered replaced stop gets no hold", async () => {
  const { w, first } = duplicated();
  await w.pass();
  await w.pass();
  expect(w.kinds("tick.resume-held").filter((e) => e.data.stop === first)).toEqual([]);
});
