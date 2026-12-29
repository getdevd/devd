/** A tell that is not due for a team lead is not pushed into its pane; a due one is. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as delivery from "../../../src/cli/message-delivery.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const EM = "00000000-0000-4000-8000-000000000001";
const MIN = 60_000;
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};
const unused = (): never => {
  throw new Error("not used");
};

function world(operator: boolean) {
  const home = tempDir("devd-em-pointer-");
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { devd: { repo: "/r/o/devd" } },
      operator: { enabled: operator },
      hook: { batch_minutes: { tl: 3 } },
    }),
  );
  const clock = new FakeClock(NOW);
  // The seeding store carries no flag; the operator state reaches the code under test only through config.json.
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const typed: string[] = [];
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
    resume: unexpected,
    stop: unexpected,
    status: async () => ok("running"),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
    pane: async () => ok(box === "" ? EMPTY : boxOf(box)),
    sendKeys: async (_ref, key) => {
      if (typeof key === "object") {
        box = key.text;
        typed.push(key.text);
      } else if (key === "Enter") box = "";
      else return err({ kind: "pane-failed", detail: "unexpected key" });
      return ok(undefined);
    },
  };
  store.insertSession({
    session_id: EM,
    name: "tl:devd",
    role: "tl",
    card_id: null,
    project: "devd",
    machine: "hq",
    runtime: "fake",
    handle: EM,
    cwd: tempDir(),
    status: "running",
    started_at: NOW - 1000,
    secret_hash: hashSessionSecret("s"),
  });
  store.setIdleSince(EM, NOW);
  const out: string[] = [];
  const deps = (env: Record<string, string> = {}, noRecover = false): CliDeps => ({
    clock,
    env: { HOME: home, DEVD_SESSION_ID: EM, DEVD_SESSION_SECRET: "s", ...env },
    cwd: home,
    out: (t) => out.push(t),
    err: () => {},
    which: () => null,
    tracker: unused,
    reviewer: unused,
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: () => NO_GIT,
    codeHost: unused,
    readStdin: async () => "",
    ...(noRecover ? { noRecover: true } : {}),
  });
  const send = (type: "message" | "ask", from: string) =>
    store.addMessage({
      kind: type === "ask" ? "session-ask" : "session-tell",
      type,
      from,
      to: "tl:devd",
      text: `${type} from ${from}`,
      urgency: "low",
    });
  return { store, typed, send, clock, deps };
}

describe("pushIdle follows the due rule", () => {
  test("a held low tell is not typed; the same tell, batch-old, is", async () => {
    const w = world(false);
    const id = w.send("message", "tick");
    await delivery.pushIdle(w.deps(), "tell", "tl:devd", id);
    expect(w.typed).toHaveLength(0);
    w.clock.advance(3 * MIN);
    await delivery.pushIdle(w.deps(), "tell", "tl:devd", id);
    expect(w.typed).toHaveLength(1);
  });

  test("an ask is typed at once", async () => {
    const w = world(false);
    const id = w.send("ask", "eng:A-1");
    await delivery.pushIdle(w.deps(), "ask", "tl:devd", id);
    expect(w.typed).toHaveLength(1);
  });
});
