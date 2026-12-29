import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const CRITERIA = "\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const FAIL = "VERDICT: FAIL\n- [high] always `draft`\n";

function setup(config: object = { spec: { rounds: 2 }, projects: { p: { repo: "/o/one" } } }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, ...config }),
  );
  const dir = checkoutDir();
  const reviewer = new FakeSpecReviewer((prompt) =>
    ok({
      message: FAIL.replaceAll("`draft`", `\`${/\n```\n([^\n]*)\n/.exec(prompt)?.[1] ?? ""}\``),
      usage: USAGE,
    }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: dir,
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
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function withStore<T>(f: (s: Store) => T): T {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  }
  let n = 0;
  /** Reviews until the cap refuses; returns the number of rounds that ran. */
  async function roundsUntilRefused(card: string, ...more: string[]): Promise<number> {
    for (let i = 0; i < 12; i++) {
      const path = join(dir, `d${++n}`);
      writeFileSync(path, `draft ${n}\n${CRITERIA}`);
      const res = await cli(["review", "spec", path, "--card", card, ...more]);
      if (res.err.includes("refused spec-cap") || res.err.includes("spec-cap asked"))
        return withStore((s) => s.specReviewsForCard(card).length);
    }
    throw new Error("the cap never refused");
  }
  const session = (id: string, role: "em" | "tl" | "engineer") =>
    withStore((s) =>
      s.insertSession({
        session_id: id,
        name: `${role}:${id}`,
        role,
        card_id: role === "engineer" ? "A-1" : null,
        project: "p",
        machine: "m",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
  return { cli, withStore, roundsUntilRefused, session };
}

describe("devd card set-spec-rounds", () => {
  test("the owner sets a cap; the review gives that many rounds, else the global value", async () => {
    const t = setup();
    expect((await t.cli(["card", "set-spec-rounds", "A-1", "6"])).code).toBe(0);
    expect(t.withStore((s) => s.cardSpecRounds("A-1"))).toBe(6);
    expect(t.withStore((s) => s.cardSpecRounds("A-2"))).toBeNull();
    expect(await t.roundsUntilRefused("A-1")).toBe(6);
    expect(await t.roundsUntilRefused("A-2")).toBe(2);
  });

  test("a TL, EM and Engineer session is refused with exit 1 and the cap stays", async () => {
    const t = setup();
    await t.cli(["card", "set-spec-rounds", "A-1", "4"]);
    const roles: ("tl" | "em" | "engineer")[] = ["tl", "em", "engineer"];
    for (const role of roles) {
      t.session(`s-${role}`, role);
      const res = await t.cli(["card", "set-spec-rounds", "A-1", "9"], {
        DEVD_SESSION_ID: `s-${role}`,
      });
      expect(res.err).toContain("only the owner");
      expect(res.code).toBe(1);
      expect(t.withStore((s) => s.cardSpecRounds("A-1"))).toBe(4);
    }
  });

  test("a bad count is refused", async () => {
    const t = setup();
    for (const bad of ["0", "x", "1.5"]) {
      const res = await t.cli(["card", "set-spec-rounds", "A-1", bad]);
      expect(res.err).toContain("must be a whole number of 1 or more");
      expect(res.code).not.toBe(0);
    }
    expect(t.withStore((s) => s.cardSpecRounds("A-1"))).toBeNull();
  });

  test("a cap wins over a project override and the follow-up limit; no cap keeps both", async () => {
    const t = setup({
      spec: { rounds: 4 },
      projects: { p: { repo: tempDir(), spec: { rounds: 2 } } },
    });
    t.withStore((s) => {
      for (const filed of ["F-1", "F-2"]) {
        const id = s.addFollowup("c", "A-9", `later ${filed}`);
        const claim = s.claimFollowup("c", id, false);
        if (!claim.ok) throw new Error("claim");
        s.finishFiling("c", id, claim.token, filed);
      }
    });
    await t.cli(["card", "set-spec-rounds", "A-1", "6"]);
    await t.cli(["card", "set-spec-rounds", "F-1", "6"]);
    expect(await t.roundsUntilRefused("A-1", "--project", "p")).toBe(6);
    expect(await t.roundsUntilRefused("F-1")).toBe(6);
    expect(await t.roundsUntilRefused("A-2", "--project", "p")).toBe(2);
    expect(await t.roundsUntilRefused("F-2")).toBe(3);
  });
});
