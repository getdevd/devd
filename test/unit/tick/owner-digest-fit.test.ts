import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 11, 11, 12);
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
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const raw = new Database(path);
  let n = 0;
  const stuck = (id: string, reason: string, title = `title of ${id}`) => {
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(id),
      title,
      state_id: "In Progress",
      state_name: "In Progress",
      url: "u",
      refreshed_at: 1,
    });
    const sid = `s-${id}-${++n}`;
    store.insertSession({
      session_id: sid,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: sid,
      cwd: "/w",
      status: "running",
      started_at: n + 1,
    });
    store.recordSessionExit(sid, "stop", "owner", { actor: "em", reason });
  };
  const request = (text: string, age: number) =>
    raw.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at, message_class)
       VALUES ('message', 'ops', 'em', ?, ?, ?, 'owner-decision')`,
      [text, NOW - age, NOW],
    );
  const digest = () => buildOwnerDigest(store, CONFIG, { HOME: home }, NOW, { write: false });
  const need = (card: string, what: string) =>
    addOwnerNeed(store, {
      card,
      what,
      env: null,
      machine: "hq",
      project: "p",
      by: "eng",
      kind: "decision",
    });
  const landed = (card: string) => store.appendEvent("card.landed", { card });
  const change = (card: string, reason: string) =>
    store.appendEvent("card.override", { card, reason });
  return { store, stuck, request, need, landed, change, digest };
}

const line = (text: string, label: string) =>
  text.split("\n").find((l) => l.startsWith(label)) ?? "";

describe("the digest fits its size limit", () => {
  test("the worst case gives at most 8 lines and no line but Spend over 300 characters", () => {
    const w = world();
    const title = "t".repeat(200);
    for (let i = 0; i < 645; i++) w.stuck(`AGX-${1000 + i}`, "r".repeat(300), title);
    for (let i = 0; i < 28; i++) {
      w.stuck(`AGX-${3000 + i}`, "x", title);
      w.landed(`AGX-${3000 + i}`);
    }
    for (let i = 0; i < 40; i++) w.need(`AGX-${1000 + i}`, "n".repeat(300));
    for (let i = 0; i < 12; i++) w.change(`AGX-${1000 + i}`, "c".repeat(300));
    for (let i = 0; i < 40; i++) w.request(`ask number ${i} `.repeat(30), (i + 1) * 1000);
    const text = w.digest().text;
    const lines = text.split("\n");
    expect(lines.length).toBeLessThanOrEqual(8);
    for (const l of lines) if (!l.startsWith("Spend")) expect(l.length).toBeLessThanOrEqual(300);
    expect(lines.at(-1)).toBe("Spend today: 0.00 USD; 0 tokens per landed card (24 h)");
    expect(w.digest().text).toBe(text);
  }, 60_000);

  test("a newline in a title or a reason gives no extra line", () => {
    const w = world();
    w.stuck("AGX-1", "needs\nMOX-123\na fix", "first\nMOX-123 title");
    w.request("ask\nMOX-123\nagain", 1000);
    w.change("AGX-1", "why\nMOX-123");
    const d = w.digest();
    expect(d.text.split("\n")).toHaveLength(5);
    expect(line(d.text, "Stuck:")).toBe(
      "Stuck: first MOX-123 title (AGX-1): needs MOX-123 a fix (waits on engineer).",
    );
  });

  test("a line over 300 characters first gets 30-character titles, then loses items from the end", () => {
    const w = world();
    for (let i = 1; i <= 5; i++) w.stuck(`AGX-${i}`, "r".repeat(40), "T".repeat(95));
    expect(line(w.digest().text, "Stuck:")).toContain(`${"T".repeat(29)}…`);
    expect(line(w.digest().text, "Stuck:")).not.toContain("T".repeat(30));
    for (let i = 6; i <= 20; i++) w.stuck(`AGX-${i}`, "r", "T".repeat(55));
    const stuck = line(w.digest().text, "Stuck:");
    expect(stuck.length).toBeLessThanOrEqual(300);
    expect(stuck).toMatch(/\(AGX-1\): r+, .*, and \d+ more \(waits on engineer\)\.$/);
  });

  test("a group shows at most 3 items, then a count", () => {
    const w = world();
    for (let i = 1; i <= 5; i++) {
      w.stuck(`AGX-${i}`, "r", `stuck ${i}`);
      w.landed(`AGX-${100 + i}`);
      w.need(`AGX-${200 + i}`, `need ${i}`);
    }
    const text = w.digest().text;
    expect(line(text, "Stuck:")).toBe(
      "Stuck: stuck 1 (AGX-1): r, stuck 2 (AGX-2): r, stuck 3 (AGX-3): r, and 2 more (waits on engineer).",
    );
    expect(line(text, "Moved:")).toContain("and 2 more");
    expect(line(text, "You:")).toContain("and 2 more");
    expect(line(text, "You:").match(/need \d/g)).toHaveLength(3);
  });

  // 645 store inserts and one digest build take about 3 s here; 60 s leaves room under load.
  test("645 stuck cards show 3 items and a count of 642", () => {
    const w = world();
    for (let i = 0; i < 645; i++) w.stuck(`AGX-${1000 + i}`, "r", `card ${i}`);
    const stuck = line(w.digest().text, "Stuck:");
    expect(stuck).toContain("card 0 (AGX-1000)");
    expect(stuck).toContain("card 2 (AGX-1002)");
    expect(stuck).not.toContain("card 3 ");
    expect(stuck).toContain("and 642 more");
  }, 60_000);

  test("a few stuck cards are named, with the reason and who they wait on", () => {
    const w = world();
    w.stuck("AGX-1", "needs a fix", "first");
    w.stuck("AGX-2", "needs a key", "second");
    expect(line(w.digest().text, "Stuck:")).toBe(
      "Stuck: first (AGX-1): needs a fix, second (AGX-2): needs a key (waits on engineer).",
    );
  });

  test("with nothing to report it prints the shortest form", () => {
    const w = world();
    const d = w.digest();
    expect(d.text.length).toBeLessThan(200);
    expect(d.text.split("\n")).toEqual([
      "FYI: Digest 12:00 UTC — nothing needs you.",
      "Moved: nothing.",
      "Stuck: nothing.",
      "You: nothing.",
      "Spend today: 0.00 USD; no card landed (24 h)",
    ]);
  });
});
