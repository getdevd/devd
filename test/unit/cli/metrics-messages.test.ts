/** `devd metrics messages`: counts by kind and recipient role, and the messages with no kind by sender role. */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = Date.parse("2026-12-01T00:00:00Z");
const HOUR = 3_600_000;

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(START - HOUR);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const send = (to: string, kind: "digest-due" | "owner-reminder" | "ready-low" | "card-landed") =>
    store.addDevdMessage({ type: "message", from: "tick", to, text: kind, kind });
  // A row from before every write had a kind: only an old database holds one.
  const bare = (from: string) => {
    const db = new Database(join(home, ".devd", "devd.db"));
    db.run(
      "INSERT INTO messages (type, from_addr, to_addr, text, created_at) VALUES ('message', ?, 'em', 'no kind', ?)",
      [from, clock.now()],
    );
    db.close();
  };
  async function cli(args: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ({ ok: true, value: { exitCode: 0, stdout: "", stderr: "" } }),
      readStdin: async () => "",
    };
    const code = await main(["metrics", "messages", ...args], deps);
    return { code, out, err };
  }
  return { store, clock, send, bare, cli, home };
}

const WINDOW = ["--since", "2026-12-01T00:00:00Z", "--until", "2026-12-02T00:00:00Z"];

describe("devd metrics messages", () => {
  function filled() {
    const w = world();
    w.send("em", "digest-due"); // before the window: not counted
    w.clock.advance(2 * HOUR);
    w.send("em", "digest-due");
    w.send("em", "digest-due");
    w.send("em", "owner-reminder");
    w.send("tl:p", "ready-low");
    w.send("tl:p", "ready-low");
    w.send("tl:p", "ready-low");
    w.bare("tl:p");
    w.bare("tl:p");
    w.clock.advance(30 * HOUR); // after the window: not counted
    w.send("em", "owner-reminder");
    return w;
  }

  test("counts per kind and recipient role; two with no kind from a lead; one outside the window", async () => {
    const w = filled();
    const res = await w.cli([...WINDOW, "--json"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toEqual({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-02T00:00:00.000Z",
      kinds: [
        { kind: "digest-due", recipient_role: "em", count: 2, quiet: 0 },
        { kind: "owner-reminder", recipient_role: "em", count: 1, quiet: 0 },
        { kind: "ready-low", recipient_role: "tl", count: 3, quiet: 0 },
      ],
      no_kind: [{ sender_role: "tl", count: 2 }],
    });
  });

  test("it counts the records that the route table stores quiet, per kind and recipient role", async () => {
    const w = world();
    w.clock.advance(2 * HOUR);
    for (let i = 0; i < 3; i++) w.send("em", "card-landed");
    w.send("em", "owner-reminder");
    w.send("em", "owner-reminder");
    w.send("tl:p", "card-landed");
    const json = JSON.parse((await w.cli([...WINDOW, "--json"])).out);
    expect(json.kinds).toEqual([
      { kind: "card-landed", recipient_role: "em", count: 3, quiet: 3 },
      { kind: "card-landed", recipient_role: "tl", count: 1, quiet: 1 },
      { kind: "owner-reminder", recipient_role: "em", count: 2, quiet: 0 },
    ]);
    const rows = (await w.cli(WINDOW)).out.split("\n").filter((l) => / to (em|tl): /.test(l));
    expect(rows).toEqual([
      "card-landed to em: 3 (3 quiet)",
      "card-landed to tl: 1 (1 quiet)",
      "owner-reminder to em: 2 (0 quiet)",
    ]);
  });

  test("the text form holds the same numbers", async () => {
    const w = filled();
    const res = await w.cli(WINDOW);
    expect(res.out).toBe(
      [
        "messages 2026-12-01T00:00:00.000Z to 2026-12-02T00:00:00.000Z",
        "digest-due to em: 2 (0 quiet)",
        "owner-reminder to em: 1 (0 quiet)",
        "ready-low to tl: 3 (0 quiet)",
        "no kind from tl: 2",
        "",
      ].join("\n"),
    );
  });

  test("a window that is not two UTC times, or ends before it starts, is a usage error", async () => {
    const w = world();
    for (const args of [[], ["--since", "2026-12-01"], [...WINDOW].reverse(), ["--since", "x"]]) {
      const res = await w.cli(args);
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("devd metrics messages");
    }
  });

  test("it writes nothing", async () => {
    const w = filled();
    const before = w.store.maxMessageId();
    await w.cli(WINDOW);
    expect(w.store.maxMessageId()).toBe(before);
  });

  test("it does not migrate an old store, and it creates no database when none exists", async () => {
    const w = filled();
    const path = join(w.home, ".devd", "devd.db");
    w.store.close();
    const db = new Database(path);
    db.run("ALTER TABLE messages DROP COLUMN message_kind");
    db.run("PRAGMA user_version = 111");
    db.close();
    const bytes = readFileSync(path);
    const res = await w.cli(WINDOW);
    expect(res.code).not.toBe(0);
    const after = new Database(path, { readonly: true });
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 111 });
    after.close();
    expect(readFileSync(path).equals(bytes)).toBe(true);

    const empty = world();
    const missing = join(empty.home, ".devd", "devd.db");
    empty.store.close();
    rmSync(missing);
    const none = await empty.cli(WINDOW);
    expect(none.code).not.toBe(0);
    expect(existsSync(missing)).toBe(false);
  });
});
