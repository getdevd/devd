import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

// `devd review spec` reads the card's project repo, not the caller's folder, when the caller
// stands outside a git checkout (a TL or the EM in its session folder).

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const DRAFT =
  "# card\n\nEdit `src/a.ts`.\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a unit check.\n";
const TOUCH = "test test/a.test.ts uses src/a.ts";

/**
 * Repo R of project p, a store where card A-1 has a session of p (unless `bare`), and a CLI.
 * With `tilde`, R lies under HOME and the config names it as `~/clone`.
 */
function setup(bare = false, tilde = false) {
  const home = tempDir();
  const repo = markCheckout(tilde ? join(home, "clone") : tempDir());
  mkdirSync(join(repo, "src"));
  mkdirSync(join(repo, "test"));
  mkdirSync(join(repo, ".devd"));
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "test", "a.test.ts"), 'import { a } from "../src/a";\n');
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: { p: { repo: tilde ? "~/clone" : repo } } }),
  );
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!store.ok) throw new Error(store.error.kind);
  if (!bare)
    store.value.insertSession({
      session_id: "s-eng",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "gone",
      started_at: 1,
    });
  store.value.close();
  const outside = tempDir();
  writeFileSync(join(outside, "draft.md"), DRAFT);
  writeFileSync(join(repo, "draft.md"), DRAFT);

  /** `devd review spec draft.md --card A-1 ...` from `cwd`; the draft path is relative to it. */
  async function spec(cwd: string, ...extra: string[]) {
    const reviewer = new FakeSpecReviewer(() =>
      ok({ message: "VERDICT: PASS\nfine", usage: USAGE }),
    );
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd,
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) }).factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      // The names of the draft are read in the repo by the fake; the folder is no real checkout.
      git: () => async (req) => {
        const out = fakeNameGit({ "src/a.ts": "export const a = 1;\n" })(req.args);
        return ok({ exitCode: out === null ? 128 : 0, stdout: out ?? "", stderr: "" });
      },
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(["review", "spec", "draft.md", "--card", "A-1", ...extra], deps);
    const touch = err.split("\n").filter((l) => l.startsWith("test "));
    return { code, err, touch };
  }
  return { repo, outside, spec };
}

describe("devd review spec: the repo folder", () => {
  test("from a non-git folder, the touch lines come from the card's project repo", async () => {
    const t = setup();
    const r = await t.spec(t.outside);
    expect(r.code).toBe(0);
    expect(r.touch.some((l) => l.startsWith(TOUCH))).toBe(true);
  });

  test("from R's root, the same lines", async () => {
    const t = setup();
    const inRepo = await t.spec(t.repo);
    const outside = await setup().spec(t.outside);
    expect(inRepo.code).toBe(0);
    expect(inRepo.touch.some((l) => l.startsWith(TOUCH))).toBe(true);
    expect(outside.touch).toEqual(inRepo.touch);
  });

  test("a repo configured as ~/... is found under HOME", async () => {
    const t = setup(false, true);
    const r = await t.spec(t.outside);
    expect(r.code).toBe(0);
    expect(r.touch.some((l) => l.startsWith(TOUCH))).toBe(true);
  });

  test("with no project for the card and no --project, exit 2 asking for --project", async () => {
    const t = setup(true);
    const r = await t.spec(t.outside);
    expect(r.code).toBe(2);
    expect(r.err).toContain("pass --project <name>");
    expect(r.err.trim().split("\n")).toHaveLength(1);
    expect(r.touch).toEqual([]);
  });

  test("with --project p from the non-git folder, the same lines as from R", async () => {
    const t = setup(true);
    const named = await t.spec(t.outside, "--project", "p");
    const fromRepo = await setup(true).spec(t.repo);
    expect(named.code).toBe(0);
    expect(named.touch.some((l) => l.startsWith(TOUCH))).toBe(true);
    expect(named.touch).toEqual(fromRepo.touch);
  });
});
