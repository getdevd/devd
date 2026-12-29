import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeOwnerHttp } from "../../helpers/fake-owner-http.ts";
import { pollUntil, realClock, waitForFile } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The longest chain in a test is three polls one after the other, each with a 15 s run
// deadline: 45 s. Cleanup awaits workers that already run, so it adds at most one more
// deadline of 15 s only when a test failed. The file budget is 60 s.
setDefaultTimeout(55_000);
const RUN_MS = 15_000;
const WORKER = join(import.meta.dir, "owner-push.worker.ts");

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const owner = new FakeOwnerHttp();
  owner.noIds = true;
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ owner_push: { transport_url: owner.serve() } }),
  );
  const dir = tempDir();
  const open = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  let n = 0;
  const workers: Promise<unknown>[] = [];
  const opened: string[] = [];
  const seen = new Map<string, { started: boolean; lines: string[] }>();
  // Each worker calls its own route of the one server, so its sends stay its own.
  const routes = new Map<string, (text: string) => Promise<undefined | "refuse">>();
  owner.onSend = async (text, route) => routes.get(route)?.(text);
  /** Starts one worker process; its files are `log` and `log.*`. */
  function start(mode: string, o: { gate?: string; go?: string; quit?: string } = {}) {
    const log = join(dir, `log${++n}`);
    // The route of this poll acts as `mode` says on each send: a send that succeeds is logged.
    const rec: { started: boolean; lines: string[] } = { started: false, lines: [] };
    seen.set(log, rec);
    const route = `w${n}`;
    routes.set(route, async (text) => {
      rec.started = true;
      if (o.gate !== undefined) await waitForFile(o.gate);
      if (mode === "throw") throw new Error("boom");
      if (mode === "error") return "refuse";
      rec.lines.push(text);
    });
    const result = run(
      {
        cmd: process.execPath,
        args: [WORKER, home, log, o.go ?? "-", o.quit ?? "-", route],
        purpose: "run one poll",
        timeoutMs: RUN_MS,
        env: childEnv(home),
      },
      { clock: realClock, logger: new MemoryLogger(realClock) },
    );
    workers.push(result);
    opened.push(...[o.gate, o.go, o.quit].filter((f): f is string => f !== undefined));
    return { log, result };
  }
  /** Opens every gate, go and quit file and awaits every worker, also after a failure. */
  async function finish() {
    for (const f of opened) if (!existsSync(f)) writeFileSync(f, "1");
    await Promise.all(workers);
    owner.stop();
  }
  const lines = (log: string) => seen.get(log)?.lines ?? [];
  const events = (kind: string) => {
    const s = open();
    try {
      return s.eventsOfKind(kind).map((e) => e.data);
    } finally {
      s.close();
    }
  };
  const tell = (text: string) => {
    const s = open();
    try {
      return s.addMessage({
        kind: "session-tell",
        type: "message",
        from: "poll",
        to: "owner",
        text,
      });
    } finally {
      s.close();
    }
  };
  /** Runs one poll process to its end. */
  async function once(mode = "ok") {
    const p = start(mode);
    const r = await p.result;
    if (!r.ok) throw new Error(r.error.kind);
    return p.log;
  }
  const started = (log: string) => seen.get(log)?.started === true;
  return { dir, start, lines, events, tell, once, finish, started };
}

test("a poll that holds the lock makes the other poll send nothing", async () => {
  const w = world();
  try {
    await w.once();
    const id = w.tell("BLOCKED: one");
    const gate = join(w.dir, "gate");
    const first = w.start("ok", { gate });
    expect(await pollUntil(() => w.started(first.log), 10_000)).toBe(true);
    const second = w.start("ok");
    const r = await second.result;
    expect(r.ok && r.value.exitCode).toBe(0);
    expect(w.lines(second.log)).toEqual([]);
    expect(w.started(second.log)).toBe(false);
    writeFileSync(gate, "1");
    await first.result;
    expect(w.lines(first.log)).toEqual(["BLOCKED: one"]);
    expect(w.events("owner.push")).toEqual([{ message: id }]);
  } finally {
    await w.finish();
  }
});

test("two first polls at once write one start event and a later row is sent once", async () => {
  const w = world();
  try {
    const go = join(w.dir, "go");
    const a = w.start("ok", { go });
    const b = w.start("ok", { go });
    const ready = () => readdirSync(w.dir).filter((f) => f.includes(".ready-")).length;
    expect(await pollUntil(() => ready() === 2, 10_000)).toBe(true);
    writeFileSync(go, "1");
    await Promise.all([a.result, b.result]);
    expect(w.events("owner.push-start")).toHaveLength(1);
    const id = w.tell("BLOCKED: late");
    await w.once();
    await w.once();
    expect(w.events("owner.push")).toEqual([{ message: id }]);
  } finally {
    await w.finish();
  }
});

test.each(["ok", "error", "throw"])(
  "a poll process kept alive after its stage with a send that %s frees the lock",
  async (mode) => {
    const w = world();
    try {
      await w.once();
      w.tell("BLOCKED: first");
      const first = w.start(mode, { quit: join(w.dir, "quit") });
      await waitForFile(`${first.log}.done`);
      w.tell("BLOCKED: second");
      const second = await w.once();
      expect(w.lines(second).some((l) => l === "BLOCKED: second")).toBe(true);
    } finally {
      await w.finish();
    }
  },
);
