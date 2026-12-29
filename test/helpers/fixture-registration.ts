import type { Clock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";

/** A gone, diagnostic-only row cannot by itself make worker-live report a session. */
export function registerFixture(dbPath: string, fixture: string, clock: Clock): void {
  if (!/^fixture-[a-zA-Z0-9-]+$/.test(fixture)) throw new Error("invalid fixture ID");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("cannot open isolated fixture store");
  const store = opened.value;
  try {
    if (store.listSessions().length !== 0) throw new Error("fixture store must start empty");
    store.insertSession({
      session_id: fixture,
      name: `diagnostic:${fixture}`,
      role: "groomer",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "diagnostic-fixture",
      handle: fixture,
      cwd: "/diagnostic-fixture",
      status: "gone",
      started_at: clock.now(),
    });
    const row = store.getSession(fixture);
    if (row?.status !== "gone" || row.runtime !== "diagnostic-fixture")
      throw new Error("fixture registration failed");
  } finally {
    store.close();
  }
}
