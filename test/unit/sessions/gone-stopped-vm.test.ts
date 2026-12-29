import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import type { SessionError, SessionStatus } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";

type Read = Result<SessionStatus, SessionError>;

class ReadRunner extends StubRunner {
  readonly reply: () => Promise<Read>;
  constructor(reply: () => Promise<Read>) {
    super();
    this.reply = reply;
  }
  override async status(): Promise<Read> {
    return this.reply();
  }
}

function setup(power: string | undefined, status: () => Promise<Read>) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const row: NewSession = {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "vm",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  };
  opened.value.insertSession(row);
  const found = opened.value.getSession(ID);
  if (found === null) throw new Error("row");
  const deps = {
    runner: new ReadRunner(status),
    powerOf: () => power,
    clock,
    logger: new MemoryLogger(clock),
  };
  const run = async () => {
    const mod = await import("../../../src/sessions/gone-check.ts");
    let over = false;
    const done = mod.findGone([found], deps).finally(() => {
      over = true;
    });
    for (let i = 0; i < 50 && !over; i++) {
      await Promise.resolve();
      clock.advance(5_000);
    }
    if (!over) throw new Error("gone check did not settle");
    return await done;
  };
  return { run };
}

const failed = async () => err<SessionError>({ kind: "status-failed", detail: "ssh: refused" });

describe("a failed status read", () => {
  test("on a VM recorded stopped marks the row gone", async () => {
    const pass = await setup("stopped", failed).run();
    expect(pass).toMatchObject({ ok: true });
    expect(pass.ok && pass.gone.map((r) => r.session_id)).toEqual([ID]);
  });

  test("on a VM recorded running leaves the row running", async () => {
    const pass = await setup("running", failed).run();
    expect(pass.ok && pass.gone).toEqual([]);
  });

  test("an answer of running on a running VM leaves the row running", async () => {
    const pass = await setup("running", async () => ok("running")).run();
    expect(pass.ok && pass.gone).toEqual([]);
  });
});
