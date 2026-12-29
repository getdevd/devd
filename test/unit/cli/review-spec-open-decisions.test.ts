import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const NEW = "ABC-5000";

function setup(decisions?: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  if (decisions !== undefined) writeFileSync(join(home, ".devd", "decisions.md"), decisions);
  const dir = checkoutDir();
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let n = 0;
  async function spec(card: string, draft: string) {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, draft);
    let out = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    const code = await main(["review", "spec", path, "--card", card], deps);
    return { code, out };
  }
  return { reviewer, spec };
}

const draft = (open: string | null) =>
  `## Goal\n\ng\n\n${open === null ? "" : `## Open decisions\n\n${open}\n\n`}## Acceptance criteria\n\nC1 | kind: unit | assert: x\n   pass: it works\n`;

describe("devd review spec: open decisions", () => {
  test("a card with no section fails with no model call, old number or new", async () => {
    const t = setup();
    const bad = await t.spec(NEW, draft(null));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("VERDICT: FAIL");
    expect(bad.out).toContain("## Open decisions");
    expect(t.reviewer.prompts).toHaveLength(0);
    const old = await t.spec("ABC-5", draft(null));
    expect(old.code).toBe(1);
    expect(old.out).toContain("## Open decisions");
    expect(t.reviewer.prompts).toHaveLength(0);
  });

  test("an open owner line fails; a tl line and none do not", async () => {
    const t = setup();
    const owner = await t.spec(NEW, draft("O1 | who: owner | topic: spend cap | needed: a yes"));
    expect(owner.code).toBe(1);
    expect(owner.out).toContain("owner decision open: spend cap");
    expect(t.reviewer.prompts).toHaveLength(0);
    const tl = await t.spec(NEW, draft("O1 | who: tl | topic: a | needed: b"));
    expect(tl.code).toBe(0);
    const none = await t.spec(NEW, draft("none"));
    expect(none.code).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(2);
  });

  test("the prompt holds the standing decisions of the card's scope only", async () => {
    const line = (text: string, id: string, scope: string) =>
      `- ${text} (decision d-${id}, added 2026-11-01, scope ${scope})`;
    const t = setup(
      `${line("engineers may spend 5 USD per card", "aaaaaaaa", "engineer")}\n${line("the EM files release asks", "bbbbbbbb", "em")}\n`,
    );
    const r = await t.spec(NEW, draft("none"));
    expect(r.code).toBe(0);
    expect(t.reviewer.prompts[0]).toContain("engineers may spend 5 USD per card");
    expect(t.reviewer.prompts[0]).not.toContain("the EM files release asks");
  });
});
