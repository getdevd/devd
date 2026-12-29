/** A small order sent straight to the TL reaches the TL only, from the EM and from a non-session caller. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { detachedRecoveryEnv } from "../../../src/cli/message-delivery.ts";
import { tellCommandWith } from "../../../src/cli/messages.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const row = (over: Partial<NewSession>): NewSession => ({
  session_id: EM,
  name: "em",
  role: "em",
  card_id: null,
  project: null,
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

test("tells to tl:<project> stay queued until tick sends one pointer", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "LINEAR_API_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: home, connection: "one" } },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(5_000);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession(row({}));
  opened.value.insertSession(
    row({ session_id: TL, name: "tl:p", role: "tl", project: "p", handle: "t" }),
  );
  opened.value.setIdleSince(TL, clock.now());
  opened.value.close();

  const delivered: string[] = [];
  const launched: number[] = [];
  const childDeps: CliDeps[] = [];
  const tell = tellCommandWith(async (_deps, _verb, to) => {
    delivered.push(to);
  });
  const outputs: string[] = [];
  const send = async (env: Record<string, string>, text: string) => {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        outputs.push(t);
      },
      err: (t) => {
        outputs.push(t);
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      detachRecovery: (id) => launched.push(id),
    };
    childDeps.push(deps);
    expect(await tell(["tl:p", text], deps)).toBe(0);
  };
  await send(
    { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM, LINEAR_API_KEY: "tracker-secret" },
    "from the EM",
  );
  await send({ LINEAR_API_KEY: "tracker-secret" }, "from the owner");
  expect(delivered).toEqual([]);
  expect(launched).toEqual([]);

  const reread = Store.open(dbPath, clock);
  if (!reread.ok) throw new Error(reread.error.kind);
  const all = reread.value.unackedMessages();
  expect(all.map((m) => [m.from_addr, m.to_addr, m.text])).toEqual([
    [EM, "tl:p", "from the EM"],
    ["owner", "tl:p", "from the owner"],
  ]);
  expect(all.map((m) => m.acked_at)).toEqual([null, null]);
  for (const [i, message] of all.entries()) {
    const deps = childDeps[i];
    if (deps === undefined) throw new Error("missing sender deps");
    expect(detachedRecoveryEnv(message.id, "tl:p", deps.env, clock).LINEAR_API_KEY).toBeUndefined();
  }
  const runner = new StubRunner();
  runner.activity = async () => ({ ok: true, value: { quiet_s: 0, tool_running: false } });
  const typed: string[] = [];
  const cli = depsFor(
    { home, clock },
    () => {},
    () => {},
  );
  await tickPass(
    { ...cli, runner: () => runner },
    {},
    {
      store: reread.value,
      clock,
      runner,
      lockDir: join(home, "locks"),
      rolesDir: home,
      waitsDir: home,
      typeInto: async (_row, text) => {
        typed.push(text);
        return null;
      },
    },
    main,
  );
  expect(typed).toEqual([
    `devd: new messages ${all.map((m) => m.id).join(", ")} from em, owner; run devd inbox`,
  ]);
  expect(reread.value.pendingMessages(["tl:p"]).map((m) => m.id)).toEqual(all.map((m) => m.id));
  reread.value.close();
});
