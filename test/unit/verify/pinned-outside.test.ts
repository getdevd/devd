import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { VerifyError, VerifyOutcome } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const CARD = "MOX-1";
const DESCRIPTION =
  "Goal.\n\n## Files\n\n- `src/cli/verify.ts`\n- `test/unit/verify/`\n\n## Other\n";

const failing = (...files: string[]): VerifyError => ({
  kind: "tests-failed",
  detail: "the test command exited with code 1",
  output: [
    "(fail) roles/tl.md stays under its size pin",
    "test-run FAILED:",
    ...files.map((f) => `  ${f} failed (exit 1)`),
  ].join("\n"),
});

let home: string;
let check: string;
let next: VerifyError;

beforeEach(() => {
  home = tempDir("verify-pinned-");
  mkdirSync(join(home, ".devd"));
  check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  s.value.saveCardText({
    card_id: LinearId.parse(CARD),
    connection: "c",
    title: "t",
    description: DESCRIPTION,
    saved_at: 1,
  });
  const sessions: { id: string; name: string; role: "engineer" | "tl"; card: string | null }[] = [
    { id: "s-eng", name: `eng:${CARD}`, role: "engineer", card: CARD },
    { id: "s-tl", name: "tl:p", role: "tl", card: null },
  ];
  for (const { id, name, role, card } of sessions) {
    s.value.insertSession({
      session_id: id,
      name,
      role,
      card_id: card === null ? null : LinearId.parse(card),
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  }
  s.value.close();
});

async function verify() {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-eng" },
    cwd: markCheckout(home),
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async (): Promise<VerifyOutcome> => ({ result: null, error: next }),
  };
  const code = await main(["verify", "--card", CARD, "--check", check], deps);
  return { code, out, err };
}

function withStore<T>(f: (s: Store) => T): T {
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return f(s.value);
  } finally {
    s.value.close();
  }
}
const failures = () => withStore((s) => s.verifyBudget(CardId.parse(CARD)).failures);
const asks = () => withStore((s) => s.pendingMessages(["tl:p"]).filter((m) => m.type === "ask"));

describe("a gate failure only outside the card's Files list", () => {
  test("ends as pinned-outside-scope, names the file and sends one ask", async () => {
    next = failing("test/integration/pin/roles-size.test.ts");
    const res = await verify();
    expect(res.out).toContain("pinned-outside-scope");
    expect(res.out).toContain("test/integration/pin/roles-size.test.ts");
    expect(asks()).toHaveLength(1);
    expect(asks()[0]?.text).toContain("test/integration/pin/roles-size.test.ts");
    expect(asks()[0]?.text).toContain("roles/tl.md stays under its size pin");
  });

  test("a repeat run with the same test sends no second ask", async () => {
    next = failing("test/integration/pin/roles-size.test.ts");
    await verify();
    const again = await verify();
    expect(again.out).toContain("pinned-outside-scope");
    expect(asks()).toHaveLength(1);
  });

  test("does not count toward the verify cap", async () => {
    next = failing("test/integration/pin/roles-size.test.ts");
    for (let i = 0; i < 4; i++) await verify();
    expect(failures()).toBe(0);
  });
});

describe("a gate failure inside the Files list", () => {
  test("is a normal failure and counts", async () => {
    next = failing("test/unit/verify/foo.test.ts");
    const res = await verify();
    expect(res.out).not.toContain("pinned-outside-scope");
    expect(res.err).toContain("tests-failed");
    expect(failures()).toBe(1);
    expect(asks()).toHaveLength(0);
  });

  test("with a failure outside it too is a normal failure and counts", async () => {
    next = failing("test/integration/pin/roles-size.test.ts", "test/unit/verify/foo.test.ts");
    const res = await verify();
    expect(res.out).not.toContain("pinned-outside-scope");
    expect(failures()).toBe(1);
    expect(asks()).toHaveLength(0);
  });
});
