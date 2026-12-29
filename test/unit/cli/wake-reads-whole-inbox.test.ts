/**
 * A wake is a hint: a pointer pushed into an idle TL names one message, yet `devd inbox`
 * lists every pending message in order, and the typed text says to run `devd inbox`.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pushPointer } from "../../../src/messages/pointer.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_000_000_000;
const TL = "00000000-0000-4000-8000-000000000002";
const CALLER = "00000000-0000-4000-8000-000000000009";
const Listing = z.object({ messages: z.array(z.object({ id: z.number(), text: z.string() })) });

/** A store with an idle TL and an EM caller; the pane is scripted and the wake path is real. */
function world() {
  const home = tempDir("devd-wake-inbox-");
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
  if (!opened.ok) throw new Error("no store");
  const store = opened.value;
  let box = "";
  const typed: string[] = [];
  const unexpected = async (): Promise<never> => {
    throw new Error("not scripted");
  };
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
      return ok(undefined);
    },
  };
  const add = (id: string, name: string, role: "tl" | "em", idle: boolean) => {
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: "devd",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW - 1000,
    });
    if (idle) store.setIdleSince(id, NOW);
  };
  add(CALLER, "em-caller", "em", false);
  store.setSessionSecretHash(CALLER, hashSessionSecret("s"));
  add(TL, "tl:devd", "tl", true);
  store.setSessionSecretHash(TL, hashSessionSecret("t"));
  const deps = (as: string, secret: string): CliDeps & { outText: () => string } => {
    let out = "";
    return {
      clock,
      env: { HOME: home, DEVD_SESSION_ID: as, DEVD_SESSION_SECRET: secret },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("not used");
      },
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
      outText: () => out,
    };
  };
  const lifecycle = {
    store,
    runner,
    clock,
    lockDir: join(home, ".devd", "locks"),
    rolesDir: tempDir(),
    waitsDir: join(home, ".devd", "waits"),
    typeInto: async (row: Parameters<typeof typeIntoRow>[3], text: string, done?: () => void) => {
      const result = await typeIntoRow(deps(CALLER, "s"), store, runner, row, [], [], text, done);
      return result === null ? null : "pane refused";
    },
  };
  const tellTl = async (n: number) =>
    expect(await main(["tell", "tl:devd", `m${n}`], deps(CALLER, "s"))).toBe(0);
  const wake = () => tickPass(deps(CALLER, "s"), {}, lifecycle, main);
  const inbox = async () => {
    const d = deps(TL, "t");
    expect(await main(["inbox", "--json"], d)).toBe(0);
    return Listing.parse(JSON.parse(d.outText())).messages;
  };
  /** Types the pointer for one stored message into the idle TL row, as a push does. */
  const pushPointerFor = async (id: number) => {
    const row = store.newestSessionNamed("tl:devd");
    if (row === null) throw new Error("no tl row");
    expect(await lifecycle.typeInto(row, pushPointer(id, "em-caller", store))).toBeNull();
  };
  return { typed, tellTl, wake, inbox, pushPointerFor };
}

describe("a wake pointer is a hint", () => {
  test("a pointer naming m3 with all five pending leaves m1 to m5 listed in order", async () => {
    const w = world();
    for (const n of [1, 2, 3, 4, 5]) await w.tellTl(n);
    await w.pushPointerFor(3);
    expect(w.typed).toEqual([`devd: new message 3 from em-caller; run devd inbox`]);
    expect(await w.inbox()).toEqual([
      { id: 1, text: "m1" },
      { id: 2, text: "m2" },
      { id: 3, text: "m3" },
      { id: 4, text: "m4" },
      { id: 5, text: "m5" },
    ]);
  });

  test("a real wake that named m1 to m3 leaves m1 to m5 listed once m4 and m5 arrive", async () => {
    const w = world();
    for (const n of [1, 2, 3]) await w.tellTl(n);
    await w.wake();
    expect(w.typed).toEqual([`devd: new messages 1, 2, 3 from em-caller; run devd inbox`]);
    for (const n of [4, 5]) await w.tellTl(n);
    expect((await w.inbox()).map((m) => m.text)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });

  test("a pointer naming m5 leaves m1 to m5 listed in order", async () => {
    const w = world();
    for (const n of [1, 2, 3, 4, 5]) await w.tellTl(n);
    await w.pushPointerFor(5);
    expect(w.typed).toEqual([`devd: new message 5 from em-caller; run devd inbox`]);
    expect(await w.inbox()).toEqual([
      { id: 1, text: "m1" },
      { id: 2, text: "m2" },
      { id: 3, text: "m3" },
      { id: 4, text: "m4" },
      { id: 5, text: "m5" },
    ]);
  });

  test("the wake for 5 pending messages names each id once and says to run devd inbox", async () => {
    const w = world();
    for (const n of [1, 2, 3, 4, 5]) await w.tellTl(n);
    await w.wake();
    expect(w.typed).toEqual([`devd: new messages 1, 2, 3, 4, 5 from em-caller; run devd inbox`]);
    // The pointer names ids and the sender, never a message text.
    expect(w.typed[0]).not.toContain("m2");
  });
});
