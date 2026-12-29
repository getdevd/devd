/** The cap question is asked again after an answer: the second ask stays unread for the EM. */
import { expect, test } from "bun:test";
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

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA = "\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

test("a cap ask repeated after the answer to the first one is stored unread, with no copy", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, spec: { rounds: 2 } }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const reviewer = new FakeSpecReviewer((prompt) => {
    const quote = /\n```\n([^\n]*)\n/.exec(prompt)?.[1] ?? "";
    return ok({ message: `VERDICT: FAIL\n- [high] f \`${quote}\`\n`, usage: USAGE });
  });
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let n = 0;
  const spec = async () => {
    n += 1;
    const path = join(dir, `draft-${n}`);
    writeFileSync(path, `draft ${n}\n${CRITERIA}`);
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    return main(["review", "spec", path, "--card", "A-1"], deps);
  };
  const withStore = <T>(f: (s: Store) => T): T => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  };

  await spec();
  await spec();
  const first = withStore((s) => Number(s.eventsOfKind("spec.cap-asked").at(-1)?.data.message));
  expect(first).toBeGreaterThan(0);
  withStore((s) => s.answerMessage(first, "tl:devd", "go on"));
  await spec();
  const second = withStore((s) => Number(s.eventsOfKind("spec.cap-asked").at(-1)?.data.message));
  expect(second).not.toBe(first);
  withStore((s) => {
    expect(s.getMessage(second)?.acked_at).toBeNull();
    expect(s.messagesOf(["em"]).filter((m) => m.reply_to === second)).toEqual([]);
    expect(s.pendingMessages(["em"]).map((m) => m.id)).toContain(second);
  });
});
