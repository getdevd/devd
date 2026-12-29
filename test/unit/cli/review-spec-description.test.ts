import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { admit } from "../../../src/sessions/admit.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BODY =
  "## Goal\nKeep café working.\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: works\n";

function world() {
  const home = tempDir();
  const clock = new FakeClock(1000);
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "TEST_KEY",
          states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
        },
      },
      projects: { p: { repo: "/r/o/r", connection: "one" } },
    }),
  );
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "backlog", name: "Backlog", type: "backlog" },
  ]);
  tracker.put("A-1", "Todo", "Card", BODY);
  tracker.comments.push({ id: "A-1", body: "Comment text must never enter the spec." });
  const { factory } = fakeFactory({ one: tracker });
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: null }));
  async function cli(args: string[]) {
    let out = "",
      error = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, TEST_KEY: "test" },
      cwd: home,
      out: (s) => {
        out += s;
      },
      err: (s) => {
        error += s;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      git: gitRunner,
      runner: () => {
        throw new Error("no session launch");
      },
      codeHost: () => {
        throw new Error("no shipping");
      },
      readStdin: async () => "",
    };
    return { code: await main(args, deps), out, error };
  }
  const store = () => {
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error("cannot open test store");
    return opened.value;
  };
  return { home, tracker, reviewer, cli, store };
}

test("stored-description review admits those exact bytes and a later real edit refuses", async () => {
  const w = world();
  const result = await w.cli(["review", "spec", "--card", "A-1", "--project", "p"]);
  expect(result).toMatchObject({ code: 0 });
  const s = w.store();
  try {
    expect(s.specReviewsForCard("w_A-1").at(-1)?.draft).toBe(BODY);
    expect(s.latestCardText("w_A-1")?.description).toBe(BODY);
    expect(w.reviewer.prompts[0]).not.toContain("Comment text must never");
    expect(admit("spawn", { role: "engineer", card_id: "w_A-1" }, { store: s })).toBeNull();
  } finally {
    s.close();
  }
  const edit = join(w.home, "changed.md");
  writeFileSync(edit, BODY.replace("works", "different requirement"));
  expect((await w.cli(["card", "edit", "A-1", "--body-file", edit, "--project", "p"])).code).toBe(
    0,
  );
  const changed = w.store();
  try {
    expect(admit("spawn", { role: "engineer", card_id: "w_A-1" }, { store: changed })).toContain(
      "devd review spec --card w_A-1",
    );
  } finally {
    changed.close();
  }
});

test("a failed, empty or oversized tracker read calls no reviewer and records no approval", async () => {
  for (const failure of ["read", "empty", "oversize"]) {
    const w = world();
    if (failure === "read") w.tracker.failOps.add("card");
    else w.tracker.descriptions.set("A-1", failure === "empty" ? "  " : "é".repeat(100_001));
    const result = await w.cli(["review", "spec", "--card", "A-1", "--project", "p"]);
    expect(result.code).not.toBe(0);
    expect(w.reviewer.prompts).toHaveLength(0);
    const s = w.store();
    try {
      expect(s.specReviewsForCard("w_A-1")).toHaveLength(0);
    } finally {
      s.close();
    }
  }
});

test("an explicit draft review is no pass of the text that card edit saves later", async () => {
  const w = world();
  const draft = BODY.replace("works", "new approved requirement");
  const file = join(w.home, "draft.md");
  writeFileSync(file, draft);
  expect((await w.cli(["review", "spec", file, "--card", "A-1", "--project", "p"])).code).toBe(0);
  expect(w.tracker.descriptions.get("A-1")).toBe(BODY);
  expect((await w.cli(["card", "edit", "A-1", "--body-file", file, "--project", "p"])).code).toBe(
    0,
  );
  // The reviewed draft was no stored text, so the saved edit is a new revision with no pass.
  const edited = w.store();
  try {
    expect(admit("spawn", { role: "engineer", card_id: "w_A-1" }, { store: edited })).toContain(
      "devd review spec --card w_A-1",
    );
  } finally {
    edited.close();
  }
  expect((await w.cli(["review", "spec", "--card", "A-1", "--project", "p"])).code).toBe(0);
  const s = w.store();
  try {
    expect(admit("spawn", { role: "engineer", card_id: "w_A-1" }, { store: s })).toBeNull();
  } finally {
    s.close();
  }
});
