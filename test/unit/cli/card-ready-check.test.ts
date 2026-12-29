import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-ready", name: "Ready" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
  { id: "s-cancel", name: "Cancelled" },
];
const WITH_CRITERIA =
  "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
const NO_CRITERIA = "## Goal\n\ng\n";

const CRITERIA_REFUSAL =
  "devd spawn: refused: card A-1 has no numbered acceptance criteria; nothing was created\n";
const BASE_REFUSAL =
  "devd spawn: refused: card A-1 waits for A-2 (In Progress); nothing was created\n";

function setup() {
  const home = tempDir("devd-ready-");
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
          api_key_env: "KEY_ONE",
          states: {
            ready: "Ready",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { P: { repo: "/p", connection: "one" } },
    }),
  );
  const tracker = new FakeTracker(STATES);
  const { factory } = fakeFactory({ one: tracker });
  const runner = new StubRunner();
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home, KEY_ONE: "k1" },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      tracker: factory,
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
    };
    return { code: await main(argv, deps), out, err };
  }
  /** The tracker's cards and comments, and every stored row, as one string. The store must exist. */
  function snapshot(): string {
    const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
    const stored = JSON.stringify([
      db.query("SELECT * FROM events").all(),
      db.query("SELECT * FROM cards").all(),
    ]);
    db.close();
    return JSON.stringify([[...tracker.cards], tracker.comments, tracker.links, stored]);
  }
  return { tracker, cli, snapshot };
}

/** Fixture A: a merged base and no criteria. Fixture B: criteria and an unmerged base. */
function fixtures(t: ReturnType<typeof setup>) {
  t.tracker.put("A-1", "Backlog", "Fixture A", NO_CRITERIA);
  t.tracker.put("A-2", "Done", "Merged base");
  t.tracker.links.push({ blocker: "A-2", blocked: "A-1" });
  t.tracker.put("A-3", "In Progress", "Unmerged base");
  t.tracker.put("A-4", "Backlog", "Fixture B", WITH_CRITERIA);
  t.tracker.links.push({ blocker: "A-3", blocked: "A-4" });
}

describe("devd card move ready: the spawn checks", () => {
  test("a card with no numbered criteria moves to Ready; spawn still refuses it", async () => {
    const t = setup();
    fixtures(t);
    const spawn = await t.cli(["spawn", "engineer", "--card", "A-1", "--project", "P"]);
    expect(spawn.err).toContain(CRITERIA_REFUSAL);
    const res = await t.cli(["card", "move", "A-1", "ready", "--project", "P"]);
    expect(res.code).toBe(0);
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("Ready");
  });

  test("a card with an unmerged base moves to Ready; spawn still refuses it", async () => {
    const t = setup();
    fixtures(t);
    const spawn = await t.cli(["spawn", "engineer", "--card", "A-4", "--project", "P"]);
    expect(spawn.err).toContain(BASE_REFUSAL.replaceAll("A-1", "A-4").replace("A-2", "A-3"));
    const res = await t.cli(["card", "move", "A-4", "ready", "--project", "P"]);
    expect(res.code).toBe(0);
    expect(t.tracker.cards.get("A-4")?.state.name).toBe("Ready");
  });

  test("a card with criteria moves to Ready with no base or a merged base", async () => {
    const t = setup();
    t.tracker.put("A-5", "Backlog", "No base", WITH_CRITERIA);
    t.tracker.put("A-2", "Done", "Merged base");
    t.tracker.put("A-6", "Backlog", "Merged base card", WITH_CRITERIA);
    t.tracker.links.push({ blocker: "A-2", blocked: "A-6" });
    for (const id of ["A-5", "A-6"]) {
      const comments = JSON.stringify(t.tracker.comments);
      const res = await t.cli(["card", "move", id, "ready", "--project", "P"]);
      expect(res.code).toBe(0);
      expect(t.tracker.cards.get(id)?.state.name).toBe("Ready");
      expect(JSON.stringify(t.tracker.comments)).toBe(comments);
    }
  });

  test("a move to backlog or todo is not checked", async () => {
    for (const id of ["A-1", "A-4"]) {
      for (const [state, name] of [
        ["backlog", "Backlog"],
        // The stage `todo` is shown as the ready state, the one an Engineer starts from.
        ["todo", "Ready"],
      ]) {
        const t = setup();
        fixtures(t);
        const res = await t.cli(["card", "move", id, state ?? "", "--project", "P"]);
        expect(res.code).toBe(0);
        expect(t.tracker.cards.get(id)?.state.name).toBe(name);
      }
    }
  });

  test("only spawn calls the shared content check", () => {
    const code = (file: string) =>
      readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
    // The call sits inside the function that serves each command.
    const body = (text: string, name: string) => {
      const start = text.indexOf(`function ${name}(`);
      expect(start).toBeGreaterThan(-1);
      return text.slice(start, text.indexOf("\n}\n", start));
    };
    // Each command reaches the shared check; spawn checks both hops before delegation.
    const card = code("src/cli/card.ts");
    const move = card.slice(
      card.indexOf("function parseMove("),
      card.indexOf("function parseSubcommand("),
    );
    expect(move).not.toContain("refuseCardContent");
    const spawn = code("src/cli/spawn.ts");
    const command = body(spawn, "spawnCommand");
    const prepare = body(spawn, "prepareAdmittedStart");
    const before = (text: string, first: string, next: string) => {
      expect(text.indexOf(first)).toBeGreaterThan(-1);
      expect(text.indexOf(next)).toBeGreaterThan(text.indexOf(first));
    };
    before(command, "const admitted = await prepareAdmittedStart(", "if (!admitted.ok)");
    const refused = /if \(!admitted.ok\)\s*\{[^}]*return EXIT_FAIL;\s*\}/.exec(command);
    expect(refused).not.toBeNull();
    for (const effect of ["await spawnSession(", "deps.runner("])
      before(command, refused?.[0] ?? "missing refusal", effect);
    before(prepare, "const cardRefused = await refuseCard(", "return err(cardRefused.refusal);");
    before(prepare, "if (cardRefused.refusal !== null)", "return err(cardRefused.refusal);");
    before(prepare, "return err(cardRefused.refusal);", "const admission = spawnAdmission(");
    before(prepare, "const admission = spawnAdmission(", "if (admission !== null)");
    before(prepare, "if (admission !== null)", "return err(admissionError(admission));");
    before(prepare, "return err(admissionError(admission));", "const start = engineerStart(");
    expect(body(spawn, "refuseCard")).toContain("return refuseRead(");
    expect(body(spawn, "refuseRead")).toContain("return validateTrackerCard(");
    expect(body(spawn, "validateTrackerCard")).toContain("await refuseCardContent(");
  });
});
