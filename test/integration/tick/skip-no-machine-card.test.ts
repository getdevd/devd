/**
 * A card that no allowed machine can take does not stop the fill. The real `devd tick` runs the
 * real `devd spawn` in a temporary HOME: only the worker's reply to ssh is scripted.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker, routedTransport, startedReply } from "../../helpers/fake-worker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(60_000);

const SSH = { host: "vm", user: "dev", key: "/k" };
const criteria = (host: string) =>
  `## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: e2e | actor: verifier | host: ${host} | output: /var/proofs/proof.txt | assert: it works\n`;

test("a card whose proof host takes no Engineers is refused alone; the next 2 start in one pass", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeRepoConfig(repo.dir);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: {
        hq: { slots: 4 },
        w1: { slots: 3, ssh: SSH, repos: { p: ["/r/w1"] } },
        w2: { slots: 3, ssh: SSH, engineers: false, repos: { p: ["/r/w2"] } },
      },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: repo.dir, connection: "c" } },
      tick: { auto_spawn: true },
      watchdog: { minutes: 0, idle_minutes: 0 },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const tracker = new FakeTracker(
    ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
      id: `s-${name}`,
      name,
    })),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  passTodoCards(tracker, (body) => body(opened.value));
  tracker.put("MOX-0", "Todo", "Needs w2", criteria("w2"));
  tracker.put("MOX-2", "Todo", "Second", criteria("local"));
  tracker.put("MOX-1", "Todo", "Third", criteria("local"));
  for (const [card, description] of tracker.descriptions)
    opened.value.saveCardText({
      card_id: LinearId.parse(card),
      connection: "c",
      title: tracker.cards.get(card)?.title ?? card,
      description,
      saved_at: clock.now(),
    });
  const leads = addLiveTl(opened.value, ["p"], clock.now());
  opened.value.close();
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  for (const id of leads.status_.keys()) {
    runner.statusOf.set(id, ok("running"));
    runner.panes.set(id, "live");
  }
  Object.assign(runner, { probeLive: async () => ok(true) });
  const started: string[] = [];
  const transport = routedTransport((call) => {
    const known = configuredWorker(call.argv, ["p"]);
    if (known !== undefined) return known;
    const [, , verb] = call.argv;
    if (verb === "live")
      return ran(
        0,
        JSON.stringify({
          result: "ok",
          sessions: [],
          foreign: [],
          load1: 0.1,
          cores: 4,
          box: { n: 0, cap: 99 },
        }),
      );
    if (verb === "start") {
      const req = StartRequest.parse(JSON.parse(call.opts.stdin ?? "{}"));
      started.push(`${call.machine}:${req.card}`);
      const reply = startedReply({ name: `eng:${req.card}`, session_id: req.attempt });
      return ran(0, JSON.stringify(reply.ok ? reply.value : {}));
    }
    return ran(0, TEST_VERSION);
  });
  let errText = "";
  const deps: CliDeps = {
    clock,
    cwd: repo.dir,
    env: { HOME: home, K: "key", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    out: () => {},
    err: (t) => {
      errText += t;
    },
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: fakeFactory({ c: tracker }).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    transport,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
  };
  await main(["tick"], deps);
  const after = () => {
    const r = Store.open(dbPath, clock);
    if (!r.ok) throw new Error(r.error.kind);
    const rows = {
      errors: r.value.eventsOfKind("tick.skip").map((e) => e.data),
      realErrors: r.value.eventsOfKind("tick.error").length,
      acts: r.value.eventsOfKind("tick.act").map((e) => e.data.key),
    };
    r.value.close();
    return rows;
  };
  // The refused first card uses no slot: both free slots go to the next two cards.
  expect(after().errors).toEqual([]);
  expect(started).toEqual(["w1:MOX-1", "w1:MOX-2"]);
  await main(["tick"], deps);
  const { errors, acts, realErrors } = after();
  expect(realErrors).toBe(0);
  expect(errText).toBe("");
  // The refusal cause is unchanged, so the second pass is inside its backoff: no second skip.
  expect(errors).toEqual([]);
  expect(started).toEqual(["w1:MOX-1", "w1:MOX-2"]);
  expect(acts.filter((k) => String(k).startsWith("spawn:")).sort()).toEqual([
    "spawn:MOX-1",
    "spawn:MOX-2",
  ]);
  // One report for the episode, and the refused card is never an error.
  expect(acts.filter((k) => String(k).startsWith("fail:MOX-0:no-fit"))).toHaveLength(1);
  await main(["tick"], deps);
  const third = after();
  expect(third.errors).toEqual([]);
  expect(third.realErrors).toBe(0);
});
