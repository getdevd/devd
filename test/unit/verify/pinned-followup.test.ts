import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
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
  command: "bash scripts/test-run.sh --all",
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
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY",
          states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: { p: { repo: "/r/o/one", connection: "one" } },
    }),
  );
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
const asks = () => withStore((s) => s.pendingMessages(["tl:p"]).filter((m) => m.type === "ask"));

const followups = () =>
  withStore((s) => s.listFollowups({ connection: "one", card: CARD }).map((f) => f));
const claims = () =>
  withStore((s) => s.cardEvents(CARD).filter((e) => e.kind === "verify.pinned-outside-scope"));

describe("the repair of a failure outside the Files list", () => {
  test("is recorded once as a follow-up that the claim names", async () => {
    next = failing("test/integration/pin/roles-size.test.ts");
    await verify();
    const rows = followups();
    expect(rows).toHaveLength(1);
    const text = rows[0]?.text ?? "";
    expect(text).toContain("test/integration/pin/roles-size.test.ts");
    expect(text).toContain("roles/tl.md stays under its size pin");
    expect(text).toContain("bash scripts/test-run.sh --all failed in");
    expect(claims().at(-1)?.data.followup).toBe(rows[0]?.id);
    expect(asks()[0]?.text).toContain(`follow-up ${rows[0]?.id}`);
  });

  test("a second verify with the same files adds none and names the same id", async () => {
    next = failing("test/integration/pin/roles-size.test.ts");
    const first = await verify();
    const second = await verify();
    const id = followups()[0]?.id;
    expect(followups()).toHaveLength(1);
    expect(first.out).toContain(`follow-up ${id}`);
    expect(second.out).toContain(`follow-up ${id}`);
  });

  test("a failed save still asks once and the next verify saves the follow-up", async () => {
    const path = join(home, ".devd", "config.json");
    const config = readFileSync(path, "utf8");
    rmSync(path);
    next = failing("test/integration/pin/roles-size.test.ts");
    const first = await verify();
    expect(first.err).toContain("was not recorded");
    expect(followups()).toHaveLength(0);
    expect(asks()).toHaveLength(1);
    writeFileSync(path, config);
    const second = await verify();
    const third = await verify();
    expect(followups()).toHaveLength(1);
    expect(second.out).toContain(`follow-up ${followups()[0]?.id}`);
    expect(third.out).toContain(`follow-up ${followups()[0]?.id}`);
    expect(asks()).toHaveLength(1);
  });
});
