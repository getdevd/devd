import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { boxOf, EMPTY, ESC } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_000_000_000;
const ENG = "00000000-0000-4000-8000-000000000003";
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};
const withFooter = (box: string, footer: string) =>
  `${box.replace(/\n {2}footer$/, "")}\n  ${footer}`;
const BUSY_DRAFT = withFooter(boxOf("half typed"), "esc to interrupt");
const WAIT_DRAFT = withFooter(boxOf("half typed"), "waiting on background task · esc to interrupt");
const SPINNER_LINE = `${ESC}[38;5;131m*${ESC}[39m Wibbling… (4s · ↓ 4 tokens)`;
const IDLE_DRAFT = boxOf("half typed");
const BUSY_EMPTY = withFooter(EMPTY, "esc to interrupt");

function setup(panes: string | string[], idle: boolean) {
  const seq = Array.isArray(panes) ? [...panes] : [panes];
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const waitsDir = join(tempDir(), "waits");
  mkdirSync(waitsDir, { recursive: true });
  const writes: string[] = [];
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    pane: async () => ok((seq.length > 1 ? seq.shift() : seq[0]) ?? ""),
    sendKeys: async (_r, k) => {
      writes.push(JSON.stringify(k));
      return ok(undefined);
    },
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    status: async () => ok("running"),
    stop: async () => ok("stopped"),
    resume: async () => err({ kind: "status-failed", detail: "no resume" }),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
  };
  const deps: LifecycleDeps = {
    store,
    runner,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir,
    typeInto: async (row, text) => {
      // biome-ignore lint/suspicious/noExplicitAny: only clock and env are read on the refusal path
      const cli: any = { env: { HOME: tempDir() }, clock };
      const res = await typeIntoRow(cli, store, runner, row, [], [], text);
      if (res === null) return null;
      return "refused" in res ? res.refused : `${res.failed.step}: ${res.failed.detail}`;
    },
  };
  insertOpen(store, {
    session_id: ENG,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ENG,
    cwd: tempDir(),
    status: "running",
    started_at: NOW - 1_000_000,
  });
  if (idle) store.setIdleSince(ENG, NOW);
  store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-1",
    text: "hello",
  });
  const pass = () => recoverFor("eng:A-1", deps, {});
  const told = () =>
    store.pendingMessages(["tl:p1"]).filter((m) => m.text.includes("unsent draft"));
  return { pass, told, writes, events: () => store.eventsOfKind("message.draft-told") };
}

describe("a draft-blocked pane tells the parent once and writes nothing", () => {
  const once = async (pane: string | string[], idle: boolean) => {
    const t = setup(pane, idle);
    await t.pass();
    expect(t.told()).toHaveLength(1);
    expect(t.events()).toHaveLength(1);
    expect(t.writes).toHaveLength(0);
    await t.pass();
    expect(t.told()).toHaveLength(1);
    expect(t.events()).toHaveLength(1);
    expect(t.writes).toHaveLength(0);
  };
  test("spinner with a draft and no footer", () =>
    once(`${SPINNER_LINE}\n${boxOf("half typed")}`, true));
  test("a draft that appears between the two reads", () =>
    once([EMPTY, BUSY_DRAFT, IDLE_DRAFT], true));
  test("busy with a draft", () => once(BUSY_DRAFT, true));
  test("background wait footer with a draft", () => once(WAIT_DRAFT, true));
  test("unknown idle with a draft", () => once(IDLE_DRAFT, false));

  test("a busy pane with no draft sends no notice and writes nothing", async () => {
    const t = setup(BUSY_EMPTY, true);
    await t.pass();
    expect(t.told()).toHaveLength(0);
    expect(t.events()).toHaveLength(0);
    expect(t.writes).toHaveLength(0);
  });
});
