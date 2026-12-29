/** A quiet message makes no pointer, no wake and no push when the real steps run; an unlisted one does. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { MessageKind } from "../../../src/core/message-kinds.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const TL = "00000000-0000-4000-8000-000000000001";
const CALLER = "00000000-0000-4000-8000-000000000009";
const QUIET: MessageKind = "card-landed";
const LOUD: MessageKind = "wait-ended";
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};
const unused = (): never => {
  throw new Error("not used");
};

/** A home whose config lists QUIET, the recipient row: an idle TL, or an Engineer whose session ended, and a fake pane that logs its keys. */
function world(target: "idle-tl" | "gone-engineer") {
  const home = tempDir("devd-quiet-steps-");
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { devd: { repo: "/r/o/devd" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const resumed: string[] = [];
  const warnings: string[] = [];
  let box = "";
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    resume: async (ref) => {
      resumed.push(ref.sessionId);
      return ok(undefined);
    },
    stop: unexpected,
    status: async () => ok("running"),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
    pane: async () => ok(box === "" ? EMPTY : boxOf(box)),
    sendKeys: async (ref, key) => {
      if (typeof key === "object") {
        box = key.text;
        typed.push(`${ref.sessionId}: ${key.text}`);
      } else if (key === "Enter") box = "";
      else return err({ kind: "pane-failed", detail: "unexpected key" });
      return ok(undefined);
    },
  };
  const add = (id: string, name: string, status: "running" | "gone") => {
    store.insertSession({
      session_id: id,
      name,
      role: "tl",
      card_id: null,
      project: "devd",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status,
      started_at: NOW - 1000,
    });
    if (status === "running") store.setIdleSince(id, NOW);
  };
  const to = target === "idle-tl" ? "tl:devd" : "eng:A-1";
  if (target === "idle-tl") add(TL, to, "running");
  else {
    // An Engineer on an open card whose session ended: only a pending message resumes it.
    insertOpen(store, {
      session_id: TL,
      name: to,
      role: "engineer",
      card_id: "A-1",
      project: "devd",
      machine: "hq",
      runtime: "fake",
      handle: TL,
      cwd: tempDir(),
      status: "running",
      started_at: NOW - 3_600_000,
    });
    store.recordSessionExit(TL, null);
  }
  // The sender: the manager for a lead, the lead for an Engineer.
  store.insertSession({
    session_id: CALLER,
    name: target === "idle-tl" ? "em-caller" : "tl:devd",
    role: target === "idle-tl" ? "em" : "tl",
    card_id: null,
    project: target === "idle-tl" ? null : "devd",
    machine: "hq",
    runtime: "fake",
    handle: CALLER,
    cwd: tempDir(),
    status: "running",
    started_at: NOW - 1000,
    secret_hash: hashSessionSecret("s"),
  });
  const deps = (kind: MessageKind, noRecover = false): CliDeps => ({
    clock,
    env: { HOME: home, DEVD_SESSION_ID: CALLER, DEVD_SESSION_SECRET: "s" },
    cwd: home,
    out: () => {},
    err: (t) => warnings.push(t),
    which: () => null,
    tracker: unused,
    reviewer: unused,
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: () => NO_GIT,
    codeHost: unused,
    readStdin: async () => "",
    messageKind: kind,
    ...(noRecover ? { noRecover: true } : {}),
  });
  const lifecycle = {
    refreshCard: async () => null,
    store,
    runner,
    clock,
    lockDir: join(home, ".devd", "locks"),
    rolesDir: tempDir(),
    waitsDir: join(home, ".devd", "waits"),
    typeInto: async (
      row: Parameters<typeof typeIntoRow>[3],
      text: string,
      onSubmitted?: () => void,
    ) => {
      const result = await typeIntoRow(deps(LOUD), store, runner, row, [], [], text, onSubmitted);
      return result === null ? null : "pane refused";
    },
  };
  /** The push step is `devd tell-recover`; the pointer and wake steps are the tick's. */
  const sendAndRunSteps = async (kind: MessageKind) => {
    const code = await main(["tell", to, `notice of ${kind}`], deps(kind, true));
    expect([code, warnings]).toEqual([0, []]);
    // The push step: `devd tell` hands the stored message to this child, which pushes and recovers.
    const sent = store.messagesOf([to]);
    expect(sent).toHaveLength(1);
    expect(await main(["tell-recover", String(sent[0]?.id)], deps(kind))).toBe(0);
    const afterPush = [...typed];
    await tickPass(deps(kind), {}, lifecycle, main);
    return { afterPush };
  };
  return { store, typed, resumed, warnings, sendAndRunSteps, to };
}

describe("the pointer, wake and push steps for one message to a TL", () => {
  test("a quiet message to an idle TL: no push, no pointer, no wake; it is stored read", async () => {
    const w = world("idle-tl");
    const { afterPush } = await w.sendAndRunSteps(QUIET);
    expect(afterPush).toEqual([]);
    expect(w.typed).toEqual([]);
    expect(w.resumed).toEqual([]);
    expect(w.store.eventsOfKind("message.pointer-pushed")).toEqual([]);
    expect(w.store.pendingMessages([w.to, TL])).toEqual([]);
    expect(w.store.messagesOf([w.to])).toMatchObject([{ message_kind: QUIET, quiet: 1 }]);
  });

  test("an Engineer exit with done is a record: no pointer and not pending for an idle TL", async () => {
    const w = world("idle-tl");
    const { afterPush } = await w.sendAndRunSteps("engineer-ended-done");
    expect([afterPush, w.typed, w.resumed]).toEqual([[], [], []]);
    expect(w.store.pendingMessages([w.to, TL])).toEqual([]);
    const [row] = w.store.messagesOf([w.to]);
    expect(row).toMatchObject({ message_kind: "engineer-ended-done", quiet: 1 });
    expect(row?.acked_at).not.toBeNull();
  });

  test("a message of an unlisted kind to an idle TL is pushed once and makes its pointer", async () => {
    const w = world("idle-tl");
    const { afterPush } = await w.sendAndRunSteps(LOUD);
    expect(afterPush).toHaveLength(1);
    expect(afterPush[0]).toContain("devd: new message");
    expect(w.store.eventsOfKind("message.pointer-pushed")).toHaveLength(1);
    expect(w.store.pendingMessages([w.to, TL])).toHaveLength(1);
  });

  test("a quiet message to an ended Engineer wakes nobody; an unlisted one resumes it", async () => {
    const quiet = world("gone-engineer");
    await quiet.sendAndRunSteps(QUIET);
    expect(quiet.resumed).toEqual([]);
    expect(quiet.typed).toEqual([]);

    const loud = world("gone-engineer");
    await loud.sendAndRunSteps(LOUD);
    expect(loud.resumed).toEqual([TL]);
  });
});
