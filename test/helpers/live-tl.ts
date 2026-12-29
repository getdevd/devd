import { ok } from "../../src/core/result.ts";
import type { Store } from "../../src/core/store.ts";
import { StubRunner } from "./stub-runner.ts";

/** Explicit positive TL fixtures for tests of unrelated scheduling rules. Never revives an existing row. */
export function addLiveTl(
  store: Store,
  projects: readonly string[],
  at: number,
  runner = new StubRunner(),
): StubRunner {
  for (const project of projects) {
    if (store.newestSessionNamed(`tl:${project}`) !== null) continue;
    const id = `test-tl-${project}`;
    store.insertSession({
      session_id: id,
      name: `tl:${project}`,
      role: "tl",
      card_id: null,
      project,
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/unused",
      status: "running",
      started_at: at,
      secret_hash: "a".repeat(64),
    });
    runner.status_.set(id, "running");
  }
  runner.probeLive = async () => ok(true);
  return runner;
}
