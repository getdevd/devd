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
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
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
    const code = await main(
      ["tell", "owner", ...args, ...(args.includes("--kind") ? [] : ["--kind", "owner-finding"])],
      deps,
    );
    return { code, out, err };
  }
  /** Runs the owner push once on a new store object and returns what it sent. */
  async function poll() {
    const store = open();
    const sent: string[] = [];
    try {
      await pushOwnerMessages({
        store,
        clock,
        config: {
          owner_push: { transport_url: "http://owner.test" },
          em: { quiet_start: "10:00", quiet_end: "10:00" },
        },
        env: {},
        transport: sendOnly(async ({ text }) => {
          sent.push(text);
          return ok(1);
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

test("a kind that is not for the owner exits non-zero and sends nothing; a finding is sent once", async () => {
  const w = world();
  expect(await w.poll()).toEqual([]);
  const refused = await w.tell("BLOCKED: x", "--kind", "spec-pass");
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("the owner gets only a need");
  expect(await w.poll()).toEqual([]);
  const store = w.open();
  try {
    expect(store.refusedPushes()).toEqual([]);
  } finally {
    store.close();
  }
  const allowed = await w.tell("BLOCKED: y", "--kind", "owner-finding");
  expect(allowed.code).toBe(0);
  expect(await w.poll()).toEqual(["BLOCKED: y"]);
  expect(await w.poll()).toEqual([]);
});

test("the push check admits up to 4000 characters for a digest and 400 for any other kind", async () => {
  const w = world();
  const store = w.open();
  try {
    const refusal = (len: number, kind: string) => {
      const text = `SUMMARY: ${"x".repeat(len - "SUMMARY: ".length)}`;
      const id = store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "em",
        to: "owner",
        text,
      });
      store.appendEvent("owner.push-class", { message: id, push_kind: kind, class: "SUMMARY" });
      const row = store.messagesOf(["owner"]).find((m) => m.id === id);
      if (row === undefined) throw new Error("no message");
      return store.pushRefusalOf(row);
    };
    expect(refusal(4000, "digest")).toBeNull();
    // The longest digest: 8 lines of 300 characters.
    expect(refusal(8 * 300 + 7, "digest")).toBeNull();
    expect(refusal(4001, "digest")).toBe("too-long");
    expect(refusal(400, "owner-finding")).toBeNull();
    expect(refusal(401, "owner-finding")).toBe("too-long");
  } finally {
    store.close();
  }
});
