import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { resumeSession } from "../../../src/sessions/lifecycle.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { storeDraft } from "../../helpers/spec-draft.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
};
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const ID = "00000000-0000-4000-8000-0000000000a1";

function setup(rounds = 3) {
  const fake = new FakeTracker([
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-4", "Doing", "busy one", "old text");
  fake.rewrite = (t) => t.replace("worker.live", "[worker.live](http://worker.live)");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: { one: connection },
      projects: { p1: { repo: "/r/o/one", connection: "one" } },
      spec: { rounds },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(5_000);
  const { factory } = fakeFactory({ one: fake });
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\nok", usage: USAGE }));
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "sekret" },
      cwd: checkoutDir(),
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const file = (name: string, text: string) => {
    const path = join(home, name);
    writeFileSync(path, text);
    return path;
  };
  const edit = (text: string) =>
    cli(["card", "edit", "A-4", "--body-file", file("body.md", text), "--project", "p1", "--json"]);
  /** A spec review of a draft that is the card text: the draft is stored first, as a sync does. */
  const spec = (path: string, card: string) => {
    storeDraft(dbPath, `w_${card}`, path);
    return cli(["review", "spec", path, "--card", card]);
  };
  return { fake, cli, file, edit, spec, reviewer, dbPath, clock };
}

describe("devd card edit reads the stored body back", () => {
  test("reports equal for an unchanged body and differs for a linked body", async () => {
    const t = setup();
    const same = await t.edit("# card\nplain text\n");
    expect(same.code).toBe(0);
    expect(JSON.parse(same.out).stored_matches).toBe(true);
    const linked = await t.edit("# card\nopen worker.live now\n");
    expect(linked.code).toBe(0);
    expect(JSON.parse(linked.out).stored_matches).toBe(false);
    const text = await t.cli([
      "card",
      "edit",
      "A-4",
      "--body-file",
      t.file("b2.md", "x worker.live\n"),
      "--project",
      "p1",
    ]);
    expect(text.out).toContain("stored text differs from the submitted text");
    expect(text.out).toContain("devd review spec --card A-4 --project p1");
  });
});

describe("the edit-to-review flow reviews the stored body", () => {
  test("the reviewer gets the linked body and the resume check passes", async () => {
    const t = setup();
    const submitted = `# card\nopen worker.live now\n${CRITERIA}`;
    expect((await t.edit(submitted)).code).toBe(0);
    const shown = await t.cli(["card", "show", "A-4", "--body", "--project", "p1"]);
    const stored = `# card\nopen [worker.live](http://worker.live) now\n${CRITERIA}`;
    expect(shown.out).toContain(stored.trim());
    const exported = await t.cli(["card", "show", "A-4", "--body", "--json", "--project", "p1"]);
    const description = JSON.parse(exported.out).description;
    expect(description).toBe(stored);
    const spec = await t.spec(t.file("stored.md", description), "A-4");
    expect(spec.code).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(1);
    expect(t.reviewer.prompts[0]).toContain("[worker.live](http://worker.live)");
    expect(t.reviewer.prompts[0]).not.toContain("open worker.live now");
    const opened = Store.open(t.dbPath, t.clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    try {
      const runner = new StubRunner();
      store.insertSession({
        session_id: ID,
        name: "eng:A-4",
        role: "engineer",
        card_id: "w_A-4",
        project: null,
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: checkoutDir(),
        status: "running",
        started_at: t.clock.now(),
      });
      store.recordSessionExit(ID, null);
      const res = await resumeSession(
        { session: ID, message: undefined, env: {} },
        {
          store,
          runner,
          runnerFor: () => runner,
          machines: {},
          clock: t.clock,
          lockDir: join(tempDir(), "locks"),
          rolesDir: tempDir(),
        },
      );
      expect(store.latestCardText("w_A-4")?.description).toBe(stored);
      expect(res.ok).toBe(true);
      expect(runner.resumes).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

describe("devd review spec of unchanged reviewed text", () => {
  test("makes no new model call", async () => {
    const t = setup();
    const path = t.file("d.md", `# card\nsame text\n${CRITERIA}`);
    const first = await t.spec(path, "A-4");
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(1);
    const again = await t.spec(path, "A-4");
    expect(again.code).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(1);
  });
});

describe("devd review spec at its cap", () => {
  test("an unchanged PASS is reused at a one-round cap with no model call", async () => {
    const t = setup(1);
    const path = t.file("c.md", `# card\ncap text\n${CRITERIA}`);
    expect((await t.spec(path, "A-4")).code).toBe(0);
    const again = await t.spec(path, "A-4");
    expect(again.err).toContain("spec-unchanged");
    expect(again.out).toContain("VERDICT: PASS");
    expect(t.reviewer.prompts).toHaveLength(1);
  });
});

describe("devd card edit when the readback fails", () => {
  test("does not claim the stored text matches", async () => {
    const t = setup();
    t.fake.rewrite = (text) => {
      t.fake.failOps.add("card");
      return text;
    };
    const res = await t.edit("# card\nplain text\n");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("could not be read back");
    expect(res.out).not.toContain("stored_matches");
  });
});

describe("devd review spec reuse of a stored PASS", () => {
  test("labels a stored PASS whose reply said FAIL", async () => {
    const t = setup();
    const path = t.file("l.md", `# card\nlabel text\n${CRITERIA}`);
    await t.spec(path, "A-4");
    const db = new Database(t.dbPath);
    db.run("UPDATE spec_reviews SET reply = 'VERDICT: FAIL\nx' WHERE card_id = 'w_A-4'");
    db.close();
    const again = await t.spec(path, "A-4");
    expect(again.out).toContain("VERDICT: PASS (stored result)");
    expect(again.code).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(1);
  });
});
