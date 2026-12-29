import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { ExecOptions, Transport, TransportError } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { depsFor, HQ_SSH, homeWith, run } from "../../helpers/hq-world.ts";

const SID = "00000000-0000-4000-8000-0000000000e1";
const CARD = "MOX-1";
const WORD = "quokkaplum";
const ENV = {
  DEVD_SESSION_ID: SID,
  DEVD_SESSION_SECRET: "s3cret",
  DEVD_ROLE: "engineer",
  DEVD_CARD: CARD,
  DEVD_PROJECT: "devd",
};

type Result_ = Result<RunOutput, TransportError>;
/** What the fake path does with one `devd hq owner-prompt` call, by its number from 1. */
type Plan = "run" | "fail" | "lose-reply" | "hang" | string;

/** HQ as a transport: each call runs the real command from its argv on HQ's own store. */
class World implements Transport {
  readonly calls: { argv: readonly string[]; stdin: string; timeoutMs: number }[] = [];
  /** The hanging calls the transport cancelled at their timeout. */
  cancelled = 0;
  readonly replies: string[] = [];
  readonly hqHome = homeWith({});
  readonly workerHome = homeWith({ hq: HQ_SSH });
  readonly clock = new FakeClock(1_000_000);
  /** The plan of each owner-prompt call; the last one repeats. */
  plan: Plan[] = ["run"];
  readonly late: (() => void)[] = [];
  #owner = 0;

  constructor() {
    this.hq((s) =>
      s.insertSession({
        session_id: SID,
        name: `eng:${CARD}`,
        role: "engineer",
        card_id: CARD,
        project: "devd",
        machine: "w1",
        runtime: "claude",
        handle: SID,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
  }

  get dbPath() {
    return join(this.hqHome, ".devd", "devd.db");
  }

  hq<T>(body: (s: Store) => T): T {
    const opened = Store.open(this.dbPath, this.clock);
    if (!opened.ok) throw new Error("no HQ store");
    try {
      return body(opened.value);
    } finally {
      opened.value.close();
    }
  }

  sql<T extends z.ZodType>(q: string, schema: T): z.infer<T>[] {
    const db = new Database(this.dbPath, { strict: true });
    try {
      return z.array(schema).parse(db.query(q).all());
    } finally {
      db.close();
    }
  }

  prompts = () => this.sql("SELECT * FROM owner_prompts ORDER BY id", z.looseObject({}));
  uids = () => this.sql("SELECT * FROM ingested_uids", z.looseObject({}));
  events = (kind = "session.owner-prompt") =>
    this.sql(`SELECT data FROM events WHERE kind = '${kind}' ORDER BY id`, z.looseObject({}));

  /** The calls of the owner-prompt op, and the uid each carried. */
  ownerCalls = () => this.calls.filter((c) => c.argv.includes("owner-prompt"));
  uidsSent = () => this.ownerCalls().map((c) => c.argv[c.argv.indexOf("--uid") + 1]);

  worker(prompt: string) {
    return runHook(this, prompt);
  }

  async exec(_m: string, argv: readonly string[], opts: ExecOptions): Promise<Result_> {
    const stdin = opts.stdin ?? "";
    this.calls.push({ argv, stdin, timeoutMs: opts.timeoutMs });
    const isOwner = argv.includes("owner-prompt");
    const plan = isOwner
      ? (this.plan[Math.min(this.#owner++, this.plan.length - 1)] ?? "run")
      : "run";
    if (plan === "fail") return err({ kind: "unreachable", detail: "down" });
    if (plan === "hang") {
      return new Promise<Result_>((resolve) => {
        this.late.push(() => resolve(ran(0, '{"status":"stored"}\n')));
        this.clock.timer(opts.timeoutMs, () => {
          this.cancelled++;
          resolve(err({ kind: "timeout", timeoutMs: opts.timeoutMs }));
        });
      });
    }
    if (isOwner && plan !== "run" && plan !== "lose-reply") {
      return ran(plan === "exit1" ? 1 : 0, plan === "exit1" ? "" : plan);
    }
    const at = argv.indexOf("devd");
    const env = Object.fromEntries(
      argv
        .slice(argv.indexOf("env") + 1, at)
        .map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]),
    );
    // The secret is the first stdin line; the rest is what `devd` reads.
    const rest = stdin.slice(stdin.indexOf("\n") + 1);
    const res = await run(argv.slice(at + 1), {
      home: this.hqHome,
      clock: this.clock,
      env,
      stdin: rest,
    });
    this.replies.push(res.out);
    if (plan === "lose-reply") return err({ kind: "unreachable", detail: "reply lost" });
    return ran(res.code, res.out, res.err);
  }
}

const typed = (prompt: string) =>
  JSON.stringify({
    session_id: SID,
    transcript_path: "/t.jsonl",
    cwd: "/w",
    permission_mode: "default",
    hook_event_name: "UserPromptSubmit",
    prompt,
  });

async function runHook(w: World, prompt: string) {
  const deps: CliDeps = depsFor(
    { home: w.workerHome, clock: w.clock, env: ENV, transport: w, stdin: typed(prompt) },
    () => {},
    () => {},
  );
  return main(["hook", "UserPromptSubmit"], deps);
}

const WorkerEvents = z.looseObject({ kind: z.string(), data: z.string() });
function workerEvents(w: World, kind: string) {
  const path = join(w.workerHome, ".devd", "devd.db");
  if (!existsSync(path)) return [];
  const db = new Database(path, { strict: true });
  try {
    return z
      .array(WorkerEvents)
      .parse(db.query("SELECT kind, data FROM events WHERE kind = $kind").all({ kind }));
  } finally {
    db.close();
  }
}

/** True when any file under `dir` holds `word`. */
function filesHold(dir: string, word: string): boolean {
  return readdirSync(dir).some((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesHold(path, word) : readFileSync(path).includes(word);
  });
}

const absent = (w: World) => {
  expect(filesHold(w.workerHome, WORD)).toBe(false);
  expect(JSON.stringify(w.calls.map((c) => c.argv))).not.toContain(WORD);
};

describe("an Engineer owner prompt reaches HQ", () => {
  test("HQ stores one row and one event, and replies stored", async () => {
    const w = new World();
    const id = w.hq((s) =>
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: `eng:${CARD}`,
        text: "ctx",
      }),
    );
    await w.worker(`do ${WORD} now`);
    expect(w.replies.at(-1)).toBe('{"status":"stored"}\n');
    const rows = w.prompts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      text: `do ${WORD} now`,
      role: "engineer",
      card_id: CARD,
      context_kind: "tell",
      context_ref: id,
      context_text: "ctx",
    });
    expect(w.events()).toHaveLength(1);
    expect(w.events("owner_prompt")).toHaveLength(0);
    expect(w.uids()).toHaveLength(1);
    expect(workerEvents(w, "session.owner-prompt")).toHaveLength(0);
    expect(workerEvents(w, "session.owner-prompt-lost")).toHaveLength(0);
    absent(w);
  });

  test("the context is the newest message for either address, by id", async () => {
    const w = new World();
    w.hq((s) => {
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: `eng:${CARD}`,
        text: "old",
      });
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: SID,
        text: "newest mine",
      });
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: "tl:other",
        text: "unrelated",
      });
    });
    await w.worker(`x ${WORD}`);
    expect(w.prompts()[0]).toMatchObject({ context_text: "newest mine" });
    w.hq((s) =>
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: `eng:${CARD}`,
        text: "later",
      }),
    );
    await w.worker(`y ${WORD}`);
    expect(w.prompts().map((r) => r.context_text)).toEqual(["newest mine", "later"]);
  });

  test("an unreachable HQ: three tries with one uid, then one loss event with no text", async () => {
    const w = new World();
    w.plan = ["fail"];
    await w.worker(`lost ${WORD}`);
    expect(w.ownerCalls()).toHaveLength(3);
    expect(new Set(w.uidsSent()).size).toBe(1);
    const lost = workerEvents(w, "session.owner-prompt-lost");
    expect(lost).toHaveLength(1);
    expect(JSON.parse(lost[0]?.data ?? "{}")).toEqual({
      session: SID,
      role: "engineer",
      card: CARD,
      uid: w.uidsSent()[0],
    });
    expect(w.prompts()).toHaveLength(0);
    expect(w.uids()).toHaveLength(0);
    expect(w.events()).toHaveLength(0);
    absent(w);
  });

  test("malformed replies are failed attempts; after three the loss event is written", async () => {
    for (const reply of [
      "not json\n",
      '{"status":"weird"}\n',
      "",
      "exit1",
      '{"status":"stored"}\n{}\n',
    ]) {
      const w = new World();
      w.plan = [reply];
      await w.worker(`bad ${WORD}`);
      expect(w.ownerCalls()).toHaveLength(3);
      expect(workerEvents(w, "session.owner-prompt-lost")).toHaveLength(1);
      expect(w.prompts()).toHaveLength(0);
    }
  });

  test("a lost reply: the retry gets duplicate and HQ keeps one row and one event", async () => {
    const w = new World();
    w.plan = ["lose-reply", "run"];
    await w.worker(`once ${WORD}`);
    expect(w.ownerCalls()).toHaveLength(2);
    expect(new Set(w.uidsSent()).size).toBe(1);
    expect(w.replies.filter((r) => r.includes("status"))).toEqual([
      '{"status":"stored"}\n',
      '{"status":"duplicate"}\n',
    ]);
    expect(w.prompts()).toHaveLength(1);
    expect(w.events()).toHaveLength(1);
    expect(workerEvents(w, "session.owner-prompt-lost")).toHaveLength(0);
    absent(w);
  });

  test("a call that never answers is cancelled at 10 s; a late reply changes nothing", async () => {
    const w = new World();
    w.plan = ["hang"];
    const hook = w.worker(`slow ${WORD}`);
    try {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(w.ownerCalls()).toHaveLength(1);
      expect(w.ownerCalls()[0]?.timeoutMs).toBe(10_000);
      w.clock.advance(9_999);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(w.cancelled).toBe(0);
      expect(workerEvents(w, "session.owner-prompt-lost")).toHaveLength(0);
      w.clock.advance(1);
      await hook;
      expect(w.cancelled).toBe(1);
      expect(workerEvents(w, "session.owner-prompt-lost")).toHaveLength(1);
      for (const release of w.late) release();
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(w.ownerCalls()).toHaveLength(1);
      expect(workerEvents(w, "session.owner-prompt-lost")).toHaveLength(1);
      expect(w.prompts()).toHaveLength(0);
      absent(w);
    } finally {
      // Ends any call and the hook still pending when an assertion failed.
      w.clock.advance(10_000);
      for (const release of w.late) release();
      await hook;
    }
  });

  test("a failed event insert leaves nothing; the same uid is stored when sent again", async () => {
    const w = new World();
    // Asserted first, so a store without the table fails by assertion, not by an SQL error.
    expect(JSON.stringify(w.sql("SELECT name FROM sqlite_master", z.looseObject({})))).toContain(
      "ingested_uids",
    );
    const db = new Database(w.dbPath, { strict: true });
    db.run(
      `CREATE TRIGGER boom BEFORE INSERT ON events WHEN NEW.kind = 'session.owner-prompt'
       BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    db.close();
    const args = [
      "hq",
      "owner-prompt",
      "--session",
      SID,
      "--role",
      "engineer",
      "--project",
      "devd",
      "--card",
      CARD,
      "--uid",
      "u-1",
    ];
    const at = { home: w.hqHome, clock: w.clock, env: {}, stdin: `text ${WORD}` };
    const failed = await run(args, at);
    expect(failed.code).not.toBe(0);
    expect(w.prompts()).toHaveLength(0);
    expect(w.uids()).toHaveLength(0);
    expect(w.events()).toHaveLength(0);
    const drop = new Database(w.dbPath, { strict: true });
    drop.run("DROP TRIGGER boom");
    drop.close();
    const again = await run(args, at);
    expect(again.out).toBe('{"status":"stored"}\n');
    expect(w.prompts()).toHaveLength(1);
    expect(w.events()).toHaveLength(1);
  });

  test("a missing argument makes HQ exit non-zero", async () => {
    const w = new World();
    const res = await run(
      [
        "hq",
        "owner-prompt",
        "--session",
        SID,
        "--role",
        "engineer",
        "--project",
        "devd",
        "--card",
        CARD,
      ],
      {
        home: w.hqHome,
        clock: w.clock,
        env: {},
        stdin: "x",
      },
    );
    expect(res.code).not.toBe(0);
    expect(w.prompts()).toHaveLength(0);
  });

  test("two prompts with the same text get two uids and are stored twice", async () => {
    const w = new World();
    await w.worker(`same ${WORD}`);
    await w.worker(`same ${WORD}`);
    const sent = w.uidsSent();
    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toBe(sent[1]);
    expect(w.prompts()).toHaveLength(2);
    expect(w.events()).toHaveLength(2);
    absent(w);
  });
});
