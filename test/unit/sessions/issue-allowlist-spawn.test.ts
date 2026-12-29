/** A start of an Engineer honors the project's issue allowlist at the final start boundary. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { spawnSession } from "../../../src/sessions/spawn.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function start(card: string, list: string[] | undefined) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const res = await spawnSession(
    {
      target: { role: "engineer", card: LinearId.parse(card) },
      prompt: undefined,
      cwd: tempDir(),
      env: {},
      project: "p1",
      repo: null,
    },
    {
      store,
      runner: new StubRunner(),
      clock,
      logger: new MemoryLogger(clock),
      lockDir: tempDir(),
      rolesDir: tempDir(),
      projects: { p1: { repo: "/r", ...(list === undefined ? {} : { issue_allowlist: list }) } },
    },
  );
  return { res, sessions: store.listSessions().length };
}

// The fixture has no git checkout: a card that passes the boundary fails later, at its worktree.
test("a listed card, or an absent list, passes the boundary and reaches the worktree", async () => {
  for (const list of [["A-1"], undefined]) {
    const w = await start("A-1", list);
    expect(JSON.stringify(w.res)).not.toContain("allowlist");
    expect(w.res.ok === false && w.res.error.kind).toBe("worktree");
  }
});

test("an unlisted card and an empty list start nothing and add no session", async () => {
  for (const list of [["A-2"], []]) {
    const w = await start("A-1", list);
    expect(w.res.ok === false && w.res.error.kind).toBe("automatic");
    expect(JSON.stringify(w.res)).toContain("allowlist");
    expect(w.sessions).toBe(0);
  }
});
