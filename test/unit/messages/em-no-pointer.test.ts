/** With the chief of staff trial on, a report to the EM types no pointer; an ask or an owner message does. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { promptHook } from "../../../src/cli/hook-messages.ts";
import * as delivery from "../../../src/cli/message-delivery.ts";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { main } from "../../../src/cli/router.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, HQ_SSH, HqWorld, homeWith } from "../../helpers/hq-world.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const EM = "00000000-0000-4000-8000-000000000001";
const HQ_EM = "00000000-0000-4000-8000-0000000000e2";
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
    name: "em",
    role: "em",
    card_id: null,
    project: null,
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
  /** The refresh step's own opener, with its pane typing swapped for the stub pane. */
  const lifecycle = () => {
    const real = openSessionDeps(deps(), "tick");
    if (!real.ok) throw new Error(real.error);
    return {
      ...real.value,
      refreshCard: async () => null,
      typeInto: async (
        row: Parameters<typeof typeIntoRow>[3],
        text: string,
        onSubmitted?: () => void,
      ) => {
        const result = await typeIntoRow(
          deps(),
          real.value.store,
          runner,
          row,
          [],
          [],
          text,
          onSubmitted,
        );
        return result === null ? null : "pane refused";
      },
    };
  };
  const send = (type: "message" | "ask", from: string) =>
    // An ask the table routes to em names an owner class; a report names none.
    store.addMessage({
      kind: "session-tell",
      type,
      from,
      to: "em",
      text: `${type} from ${from}`,
      ...(type === "ask" ? { message_class: "owner-decision" } : {}),
    });
  /** The push step at send time, then the tick's refresh step; returns what each typed. */
  const run = async (id: number) => {
    expect(await main(["tell-recover", String(id)], deps())).toBe(0);
    const afterPush = [...typed];
    await tickPass(deps(), {}, lifecycle(), main);
    return { afterPush, afterTick: typed.slice(afterPush.length) };
  };
  const hook = async (env: Record<string, string> = { DEVD_ROLE: "em" }) => {
    out.length = 0;
    await promptHook({ ...deps(env), readStdin: async () => "" });
    return out.join("");
  };
  return { store, typed, send, run, hook, clock, deps, lifecycle };
}

describe("a report to the EM with the operator on", () => {
  test("types no pointer in the push or the refresh", async () => {
    const w = world(true);
    const id = w.send("message", "ops");
    const r = await w.run(id);
    expect([r.afterPush, r.afterTick]).toEqual([[], []]);
  });

  test("an ask is stored only: no pointer is typed", async () => {
    const w = world(true);
    const report = w.send("message", "ops");
    const ask = w.send("ask", "ops");
    expect(typeof delivery.pushIdle).toBe("function");
    await delivery.pushIdle(w.deps(), "ask", "em", ask);
    const r = { afterPush: [...w.typed] };
    expect(r.afterPush).toEqual([]);
    expect(report).not.toBe(ask);
  });

  test("the refresh step types no pointer for an ask", async () => {
    const w = world(true);
    const report = w.send("message", "ops");
    const ask = w.send("ask", "ops");
    const { typed, deps, lifecycle } = w;
    await tickPass(deps(), {}, lifecycle(), main);
    expect(typed).toEqual([]);
    expect(report).not.toBe(ask);
  });
});

describe("the operator off", () => {
  test("a report is pointed to in the push", async () => {
    const w = world(false);
    const id = w.send("message", "ops");
    const r = await w.run(id);
    expect(r.afterPush).toHaveLength(1);
    expect(r.afterPush[0]).toContain(String(id));
  });

  test("the hook lists the pending message", async () => {
    const w = world(false);
    w.send("message", "ops");
    expect(await w.hook()).toContain("message from ops");
  });
});

describe("the prompt hook of the EM with the operator on", () => {
  test("prints the count of every pending message, owner's included", async () => {
    const w = world(true);
    w.send("message", "owner");
    w.send("message", "ops");
    expect(await w.hook()).toBe("devd: 2 pending messages; run devd inbox\n");
  });

  test("prints the count for one fresh report despite the batch window; none with no message", async () => {
    const w = world(true);
    expect(await w.hook()).toBe("");
    w.send("message", "ops");
    expect(await w.hook()).toBe("devd: 1 pending messages; run devd inbox\n");
    expect(w.store.pendingMessages(["em", EM])).toHaveLength(1);
  });
});

test("a worker's EM prompt hook prints the count line from HQ's reply", async () => {
  const clock = new FakeClock(NOW);
  const hq = new HqWorld(clock);
  const config = join(hq.home, ".devd", "config.json");
  writeFileSync(
    config,
    JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), operator: { enabled: true } }),
  );
  hq.store((s) => {
    s.insertSession({
      session_id: HQ_EM,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: HQ_EM,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
    s.addMessage({ kind: "session-tell", type: "message", from: "ops", to: "em", text: "report" });
  });
  const out: string[] = [];
  await promptHook({
    ...depsFor(
      {
        home: homeWith({ hq: HQ_SSH }),
        clock,
        env: { DEVD_SESSION_ID: HQ_EM, DEVD_SESSION_SECRET: "s", DEVD_ROLE: "em" },
        transport: hq,
      },
      (t) => out.push(t),
      () => {},
    ),
    readStdin: async () => "",
  });
  expect(out.join("")).toBe("devd: 1 pending messages; run devd inbox\n");
});
