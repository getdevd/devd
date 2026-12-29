/** On a one-machine install the session at em is the chief of staff; `devd operator off` stops it. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { requestEmDigest } from "../../../src/tick/em-digest.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(Date.UTC(2026, 11, 23, 12));
const EM = "00000000-0000-4000-8000-0000000000e1";
const MACHINES = {
  a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } },
};

function world(extra: object = {}) {
  const home = homeWith({
    claude_model: "claude-sonnet-5-5",
    operator: { enabled: true },
    em: { quiet_start: "10:00", quiet_end: "10:00" },
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K1",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
      },
    },
    projects: { p: { repo: tempDir(), connection: "one" } },
    ...extra,
  });
  mkdirSync(join(home, ".devd", "locks"));
  writeFileSync(join(home, ".devd", "decisions.md"), "");
  const opened = Store.open(join(home, ".devd", "devd.db"), clock, { operatorOn: true });
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: clock.now() - 48 * 3_600_000,
    secret_hash: hashSessionSecret("test-secret"),
  });
  const blocker = openBlocker(store, {
    card: "A-1",
    project: "p",
    cause: "spec-review.origin",
    holder: "em",
    detail: "d",
    remedy: { kind: "card-edit", text: "remove x" },
    check: { kind: "holder-answer" },
  }).blocker;
  const runner = new StubRunner();
  runner.status_.set(EM, "running");
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  const cli = async (argv: string[], asEm: boolean) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      ...depsFor(
        {
          home,
          clock,
          env: {
            K1: "key",
            ...(asEm
              ? { DEVD_ROLE: "em", DEVD_SESSION_ID: EM, DEVD_SESSION_SECRET: "test-secret" }
              : {}),
          },
          tracker: factory,
        },
        (t) => {
          out += t;
        },
        (t) => {
          err += t;
        },
      ),
      runner: () => runner,
    };
    return { code: await main(argv, deps), out, err };
  };
  const config = join(home, ".devd", "config.json");
  return { home, store, blocker, runner, cli, config };
}

test("the chief of staff cannot answer a blocker or add a decision; the owner can", async () => {
  // With a tech lead, em does not hold the blocker as its stand-in.
  const w = world({ machines: MACHINES });
  const id = String(w.blocker.id);
  expect((await w.cli(["blocker", "answer", id, "--text", "x"], true)).code).not.toBe(0);
  expect((await w.cli(["decision", "add", "x"], true)).code).not.toBe(0);
  expect((await w.cli(["decision", "add", "A rule."], false)).code).toBe(0);
  const owner = await w.cli(["blocker", "answer", id, "--text", "x"], false);
  expect(owner.err).toBe("");
  expect(owner.code).toBe(0);
});

test("operator off as the owner stops the session and the tick sends no digest request", async () => {
  const w = world();
  const off = await w.cli(["operator", "off"], false);
  expect(off.err).toBe("");
  expect(off.code).toBe(0);
  expect(JSON.parse(readFileSync(w.config, "utf8")).operator.enabled).toBe(false);
  expect(w.store.getSession(EM)?.status).toBe("gone");
  expect(w.runner.stops).toEqual([EM]);
  // Work changed since the session started, and the digest interval has long passed.
  w.store.appendEvent("card.landed", { card: "A-1" });
  const loaded = loadConfig(w.config);
  if (!loaded.ok) throw new Error("config");
  expect(requestEmDigest(w.store, loaded.value, clock.now() + 48 * 3_600_000, {})).toBeNull();
  expect(w.store.messagesOf(["em"]).some((m) => m.text.includes("digest"))).toBe(false);
});

test("operator off on a config with machines stops no session", async () => {
  const w = world({ machines: MACHINES });
  const off = await w.cli(["operator", "off"], false);
  expect(off.code).toBe(0);
  expect(w.runner.stops).toEqual([]);
  expect(w.store.getSession(EM)?.status).toBe("running");
});
