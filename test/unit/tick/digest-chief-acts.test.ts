/** The owner digest shows each stop and each named repair card of the chief of staff, with its reason. */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = Date.UTC(2026, 11, 8);
const CONFIG: Config = {
  em: { quiet_start: "10:00", quiet_end: "10:00" },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "t",
      api_key_env: "KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
};

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const clock = new FakeClock(DAY);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const rows: { id: string; role: "em" | "tl" }[] = [
    { id: "em1", role: "em" },
    { id: "tl1", role: "tl" },
  ];
  for (const { id, role } of rows)
    store.insertSession({
      session_id: id,
      name: role,
      role,
      card_id: null,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: DAY,
    });
  clock.advance(8 * 3_600_000);
  return { store, clock, home };
}

const moved = (w: ReturnType<typeof world>) =>
  buildOwnerDigest(w.store, CONFIG, { HOME: w.home }, DAY + 9 * 3_600_000, {
    write: false,
  }).lines.find((l) => l.startsWith("Moved:")) ?? "";

test("Moved shows a stop by the chief of staff with its reason", () => {
  const w = world();
  w.store.appendEvent("session.stop-reason", {
    session: "eng:A-9",
    actor: "em1",
    reason: "the tick did not end its wait",
  });
  expect(moved(w)).toContain("chief of staff stopped eng:A-9: the tick did not end its wait");
});

test("Moved does not show a stop by a tech lead", () => {
  const w = world();
  w.store.appendEvent("session.stop-reason", {
    session: "eng:A-9",
    actor: "tl1",
    reason: "done",
  });
  expect(moved(w)).toBe("Moved: nothing.");
});

test("Moved shows a repair card named by the chief of staff, and not one the tick filed", () => {
  const w = world();
  w.store.appendEvent("red-main.repair", {
    card: "A-7",
    caller: "chief-of-staff",
    reason: "its review passed",
  });
  w.store.appendEvent("red-main.repair", { card: "A-8", reason: "filed by the tick" });
  const line = moved(w);
  expect(line).toContain("chief of staff named A-7 as repair card: its review passed");
  expect(line).not.toContain("A-8");
});

test("Moved keeps both acts when many cards are in progress and the reasons are long", () => {
  const w = world();
  const long = "the reason is long and goes on and on and on and on and on and on and on and on";
  w.store.appendEvent("session.stop-reason", { session: "eng:A-9", actor: "em1", reason: long });
  w.store.appendEvent("red-main.repair", { card: "A-7", caller: "chief-of-staff", reason: long });
  const line = moved(w);
  expect(line).toContain("chief of staff stopped eng:A-9");
  expect(line).toContain("chief of staff named A-7 as repair card");
  expect(line).not.toContain("more");
});
