import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import autonomy from "../../../roles/autonomy.md" with { type: "text" };
import chief from "../../../roles/chief-of-staff.md" with { type: "text" };
import em from "../../../roles/em.md" with { type: "text" };
import environmentRecovery from "../../../roles/environment-recovery.md" with { type: "text" };
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { checkAddress, parentOf } from "../../../src/messages/address.ts";
import {
  EM_PERSONA_DEFAULT,
  releasePolicyOf,
  writeRolePrompt,
} from "../../../src/sessions/roles.ts";
import { refusal } from "../../../src/sessions/spawn.ts";
import { withWaitingMessages } from "../../../src/sessions/waiting-start.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM_ID = "s-em";
const OPS_ID = "s-ops";

function world(operatorOn: boolean, withOps = operatorOn) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock, { operatorOn });
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row = (id: string, name: string, role: "em" | "operator" | "tl", project: string | null) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  row(EM_ID, "em", "em", null);
  if (withOps) row(OPS_ID, "ops", "operator", null);
  row("s-tl", "tl:p", "tl", "p");
  const to = (id: number) => store.getMessage(id)?.to_addr;
  return { store, clock, to };
}

/** The six sends of criterion 1, as stored: the recipient of each. */
function drive(w: ReturnType<typeof world>) {
  const { store } = w;
  const notice = store.addDevdMessage({
    kind: "card-landed",
    type: "message",
    from: "tick",
    to: "em",
    text: "landed",
  });
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "em",
    text: "q",
  });
  const tell = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "em",
    text: "t",
  });
  const routine = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "owner",
    text: "r",
    class: "review-cap-raise",
  });
  const digest = store.addDevdMessage({
    kind: "digest-due",
    type: "message",
    from: "tick",
    to: "em",
    text: "digest:",
  });
  const owner = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "em",
    text: "hi",
  });
  return { notice, ask, tell, routine, digest, owner };
}

describe("the operator split is off", () => {
  test("every row goes where it went before, the ops address is unknown, and the prompts are as before", () => {
    const w = world(false);
    const d = drive(w);
    expect(Object.values(d).map(w.to)).toEqual(["em", "em", "em", "em", "em", "em"]);
    expect(checkAddress("ops", w.store, ["p"]).ok).toBe(false);
    expect(parentOf({ role: "tl", project: "p" }, w.store.operatorOn)).toBe("em");
    const file = writeRolePrompt(tempDir(), "em", releasePolicyOf("/nonexistent"), "engineer");
    expect(readFileSync(file, "utf8")).toBe(
      `${em}\n## Who you are\n\n${EM_PERSONA_DEFAULT}\n\n${autonomy}\n${environmentRecovery}`,
    );
  });
});

describe("the operator split is on", () => {
  test("machine traffic goes to ops; the digest and the owner's line stay at em", () => {
    const w = world(true);
    const d = drive(w);
    const toSessionId = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: EM_ID,
      text: "by id",
    });
    expect(w.to(d.notice)).toBe("ops");
    expect(w.to(d.ask)).toBe("ops");
    expect(w.to(d.tell)).toBe("ops");
    expect(w.to(d.routine)).toBe("ops");
    expect(w.to(toSessionId)).toBe("ops");
    expect(w.to(d.digest)).toBe("em");
    expect(w.to(d.owner)).toBe("em");
    const fromOperator = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: OPS_ID,
      to: "em",
      message_class: "owner-decision",
      text: "for the owner",
    });
    expect(w.to(fromOperator)).toBe("em");
  });

  test("a lead answers an ask the operator sent it, and the answer is a reply to that ask", () => {
    const w = world(true);
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "ops",
      to: "tl:p",
      text: "status?",
    });
    const answered = w.store.answerMessage(ask, "s-tl", "fine");
    expect(answered.ok).toBe(true);
    const reply = w.store.pendingMessages(["ops"]).find((m) => m.reply_to === ask);
    expect(reply?.to_addr).toBe("ops");
    // A lead may also answer a thread that moved to ops, with a message to em.
    const moved = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "q",
    });
    expect(w.to(moved)).toBe("ops");
    const back = w.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "ops",
      to: "tl:p",
      text: "a",
      reply_to: moved,
    });
    expect(w.store.getMessage(back)?.reply_to).toBe(moved);
  });

  test("ops is an address, a lead's parent, and the operator's parent is em", () => {
    const w = world(true);
    expect(checkAddress("ops", w.store, ["p"]).ok).toBe(true);
    expect(parentOf({ role: "tl", project: "p" }, true)).toBe("ops");
    expect(parentOf({ role: "operator", project: null }, true)).toBe("em");
  });

  test("an ask waits for ops with no live operator and the operator gets it at start", () => {
    const w = world(true, false);
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "waiting",
    });
    const started = withWaitingMessages(w.store, "ops", "Start as the operator.");
    expect(started.text).toContain("waiting");
    expect(w.store.pendingMessages(["ops"]).map((m) => m.id)).toEqual([id]);
    started.ack();
    expect(w.store.pendingMessages(["ops"])).toEqual([]);
  });

  test("at most one operator runs", () => {
    const w = world(true);
    expect(refusal({ role: "operator" }, w.store.runningSessions())?.code).toBe("operator-running");
    expect(refusal({ role: "operator" }, [])).toBeNull();
  });
});

describe("the two prompts", () => {
  test("the chief of staff gets its own text, the operator gets the EM text with a first section", () => {
    const w = world(true);
    const policy = releasePolicyOf("/nonexistent");
    const cos = readFileSync(
      writeRolePrompt(tempDir(), "em", policy, "engineer", w.store.operatorOn),
      "utf8",
    );
    expect(cos).toContain(chief);
    expect(cos).not.toContain(em);
    const ops = readFileSync(
      writeRolePrompt(tempDir(), "operator", policy, "engineer", w.store.operatorOn),
      "utf8",
    );
    expect(ops).toContain(em);
    expect(ops.startsWith("# Operator split")).toBe(true);
    expect(ops).not.toContain(chief);
  });
});

describe("devd spawn operator", () => {
  test("is refused with a text that names the setting when the setting is off", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ connections: {}, projects: {} }),
    );
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000_000),
      env: { HOME: home },
      cwd: home,
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({}).factory,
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
    const code = await main(["spawn", "operator"], deps);
    expect(code).not.toBe(0);
    expect(err).toContain("operator.enabled");
  });
});
