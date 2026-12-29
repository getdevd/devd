/** A quiet pane that shows the usage limit of its provider stores one hold and one event. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { activeHold, appendHold, refusalDetail } from "../../../src/core/provider-hold.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import type {
  ScanReads,
  SessionError,
  SessionRef,
  SessionStatus,
} from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded by name, so a tree without the step fails the assertions below, not the import.
const step = await import("../../../src/tick/provider-limit.ts").catch(() => null);
const providerLimit: NonNullable<typeof step>["providerLimit"] =
  step?.providerLimit ?? (async () => undefined);

const T0 = Date.UTC(2026, 11, 24, 10, 0, 0);
const CLAUDE = "5-hour limit reached ∙ resets 3pm (UTC)";
const CLAUDE_NEXT = "5-hour limit reached ∙ resets 8pm (UTC)";
const CODEX = "You’ve hit your usage limit. Try again at Dec 24th, 2026 4:00 PM.";

type Pane = { text: string; tool: boolean | null; quiet: number };

class Panes extends StubRunner {
  readonly panes = new Map<string, Pane>();
  override async scan(
    sessions?: readonly SessionRef[],
  ): Promise<Result<ScanReads[], SessionError>> {
    return ok(
      (sessions ?? []).map((s) => {
        const p = this.panes.get(s.sessionId);
        return {
          sessionId: s.sessionId,
          status: ok<SessionStatus>("running"),
          ...(p === undefined
            ? {}
            : {
                activity: ok({ quiet_s: p.quiet, tool_running: p.tool }),
                idle: ok(null),
                pane: ok(p.text),
              }),
        };
      }),
    );
  }
}

function world() {
  const dir = tempDir("devd-limit-seen-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Panes();
  let n = 0;
  const add = (name: string, role: SessionRow["role"], runtime = "claude") => {
    const id = `00000000-0000-4000-8000-00000000000${++n}`;
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? name.slice(4) : null,
      project: role === "operator" ? null : "p1",
      machine: "hq",
      runtime,
      handle: id,
      cwd: dir,
      status: "running",
      started_at: 1_000,
    });
    runner.status_.set(id, "running");
    runner.panes.set(id, { text: "❯ \n", tool: false, quiet: 120 });
    return id;
  };
  const ctx = {
    config: Config.parse({ claude_model: "m" }),
    store,
    life: { store, runner, clock, lockDir: join(dir, "l"), rolesDir: join(dir, "r") },
  };
  const run = () => providerLimit(ctx);
  const show = (id: string, text: string, tool: boolean | null = false) =>
    runner.panes.set(id, { text: `work\n${text}\n❯ \n`, tool, quiet: 120 });
  const seen = () => store.eventsOfKind("session.limit-seen");
  return { store, runner, clock, add, run, show, seen, ctx };
}

describe("providerLimit sees a limit", () => {
  test("an Engineer row and an operator row store one claude hold and one event each", async () => {
    const w = world();
    const eng = w.add("eng:A-1", "engineer");
    const ops = w.add("ops", "operator");
    w.show(eng, CLAUDE);
    w.show(ops, CLAUDE);
    await w.run();
    const hold = activeHold(w.store, "claude", w.clock.now());
    expect(hold).toMatchObject({ tool: "claude", source: "session", until: T0 + 5 * 3_600_000 });
    expect(w.store.eventsOfKind("provider.held")).toHaveLength(1);
    expect(
      w
        .seen()
        .map((e) => [e.data.session, e.data.tool])
        .sort(),
    ).toEqual(
      [
        [eng, "claude"],
        [ops, "claude"],
      ].sort(),
    );
    expect(String(w.seen()[0]?.data.text)).toContain("resets 3pm");
    expect(w.runner.stops).toEqual([]);
    expect(w.store.getSession(eng)?.status).toBe("running");
  });

  test("a codex row holds codex", async () => {
    const w = world();
    const id = w.add("eng:A-2", "engineer", "codex");
    w.show(id, CODEX);
    await w.run();
    expect(activeHold(w.store, "codex", w.clock.now())).toMatchObject({ source: "session" });
    expect(activeHold(w.store, "claude", w.clock.now())).toBeNull();
  });

  test("a running tool, no limit text, a declared wait and a devd refusal store nothing", async () => {
    const w = world();
    const tool = w.add("eng:A-3", "engineer");
    const plain = w.add("eng:A-4", "engineer");
    const waits = w.add("eng:A-5", "engineer");
    const refused = w.add("eng:A-6", "engineer");
    const listed = w.add("eng:A-7", "engineer");
    w.show(tool, CLAUDE, true);
    w.show(plain, "all fine here");
    w.show(waits, CLAUDE);
    w.store.setWait(waits, "a long build", 30);
    appendHold(w.store, {
      tool: "codex",
      until: null,
      probe_at: T0 + 60_000,
      source: "manual",
      text: "",
    });
    const hold = activeHold(w.store, "codex", T0);
    if (hold === null) throw new Error("no hold");
    w.show(refused, refusalDetail(hold));
    w.show(listed, `codex held until 2026-12-24T15:00:00.000Z (manual): ${CODEX}`);
    const before = w.store.eventsOfKind("provider.held").length;
    await w.run();
    expect(w.seen()).toEqual([]);
    expect(w.store.eventsOfKind("provider.held")).toHaveLength(before);
    expect(activeHold(w.store, "claude", T0)).toBeNull();
  });

  test("the same text read again stores nothing, and a new text starts a new hold", async () => {
    const w = world();
    const id = w.add("eng:A-8", "engineer");
    w.show(id, CLAUDE);
    await w.run();
    await w.run();
    expect(w.seen()).toHaveLength(1);
    w.clock.advance(6 * 3_600_000);
    await w.run();
    expect(w.seen()).toHaveLength(1);
    w.show(id, CLAUDE_NEXT);
    await w.run();
    expect(w.seen()).toHaveLength(2);
    expect(w.store.eventsOfKind("provider.held")).toHaveLength(2);
  });

  test("a runner whose reads throw stores nothing and raises no error", async () => {
    const w = world();
    w.add("eng:A-10", "engineer");
    w.runner.scan = async () => {
      throw new Error("unexpected");
    };
    await w.run();
    expect(w.seen()).toEqual([]);
  });

  test("an install with workers stores nothing", async () => {
    const w = world();
    const id = w.add("eng:A-9", "engineer");
    w.show(id, CLAUDE);
    const config = Config.parse({ claude_model: "m", hq: { host: "h", user: "u", key: "/k" } });
    await providerLimit({ ...w.ctx, config });
    expect(w.seen()).toEqual([]);
  });
});
