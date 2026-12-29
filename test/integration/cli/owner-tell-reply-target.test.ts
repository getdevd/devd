import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";

function world() {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd", "locks"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m",
      owner_push: { transport_url: "http://owner.test" },
      em: { quiet_start: "10:00", quiet_end: "10:00" },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const open = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const first = open();
  first.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: EM,
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  first.close();
  const unexpected = async (): Promise<never> => {
    throw new Error("no session is started");
  };
  const runner: SessionRunner = {
    start: unexpected,
    resume: unexpected,
    stop: unexpected,
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    once: unexpected,
    detach: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    status: async () => ok("running"),
  };
  async function tell(...args: string[]) {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM },
      cwd: home,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
    };
    return main(
      ["tell", "owner", ...args, ...(args.includes("--kind") ? [] : ["--kind", "owner-finding"])],
      deps,
    );
  }
  async function poll() {
    const store = open();
    const sent: { text: string; replyTo?: number }[] = [];
    try {
      await pushOwnerMessages({
        store,
        clock,
        config: {
          owner_push: { transport_url: "http://owner.test" },
          em: { quiet_start: "10:00", quiet_end: "10:00" },
        },
        env: {},
        transport: sendOnly(async ({ text, replyTo }) => {
          sent.push(replyTo === undefined ? { text } : { text, replyTo });
          return ok(900);
        }),
        lockDir: join(home, ".devd", "locks"),
        warn: () => {},
      });
    } finally {
      store.close();
    }
    return sent;
  }
  return { tell, poll, open };
}

test("tell owner --reply-to stores the target and the push threads to that text", async () => {
  const w = world();
  await w.poll();
  const store = w.open();
  const ids: number[] = [];
  for (const update of [1, 2, 3]) {
    const telegram = 70 + update;
    const message = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "hi",
      external_id: update,
    });
    store.ackMessages([message], ["em"]);
    store.appendEvent("owner.text", { update, message, telegram_message_id: telegram });
    ids.push(message);
  }
  store.close();
  expect(await w.tell("BLOCKED: x", "--reply-to", String(ids[1]))).toBe(0);
  const check = w.open();
  try {
    const stored = check.messagesOf(["owner"]).filter((m) => m.to_addr === "owner");
    expect(stored.map((m) => m.reply_to)).toEqual([ids[1] ?? -1]);
  } finally {
    check.close();
  }
  expect(await w.poll()).toEqual([{ text: "BLOCKED: x", replyTo: 72 }]);
});
