import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SINCE = 1000;
type Fixture = [number, string, string | null, string, string, number];
const ROWS: Fixture[] = [
  [4919, "ask", "tl:devd", "owner", "Ship MOX-1000 now? Also MOX-2.", 2000],
  [13149, "message", "em", "tl:devd", "Please groom the backlog", 3000],
  [15000, "message", "tl:devd", "em", "Card MOX-77 is ready", 4000],
  [16326, "message", "owner", "em", "escalated from ask 4919, unanswered: Ship?", 5000],
  [7000, "message", "tl:devd", "eng:MOX-1", "do the thing", 2100],
  [7001, "message", "owner", "em", "escalated from ask 7000, unanswered: do it", 2200],
  [7002, "message", "owner", "em", "escalated from ask 7000, unanswered: do it", 2300],
  [20001, "message", "em", "eng:MOX-1", "hello", 6000],
  [20002, "message", "tl:devd", "em", "too old", 500],
];

function makeDb(extra: Fixture[] = []): string {
  const path = join(tempDir(), "devd.db");
  const db = new Database(path);
  // No NOT NULL on from_addr and text: the run must survive rows the live store would refuse.
  db.run(
    `CREATE TABLE messages (id INTEGER PRIMARY KEY, type TEXT, from_addr TEXT, to_addr TEXT,
      text TEXT, reply_to INTEGER, created_at INTEGER, acked_at INTEGER)`,
  );
  const ins = db.prepare(
    "INSERT INTO messages (id, type, from_addr, to_addr, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const r of [...ROWS, ...extra]) ins.run(...r);
  db.close();
  return path;
}

function run(args: readonly string[]) {
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(SINCE + 7 * 24 * 3600 * 1000),
    env: { HOME: "/nonexistent" },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("not used");
    },
    reviewer: () => {
      throw new Error("not used");
    },
    verifyResults: () => {
      throw new Error("not used");
    },
    runner: () => {
      throw new Error("not used");
    },
    git: () => {
      throw new Error("not used");
    },
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
  };
  return main(["eval", "extract", ...args], deps).then((code) => ({ code, err }));
}

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const files = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);

const EXPECTED: Record<string, string> = {
  "case-4919.json": `{
  "id": 4919,
  "type": "ask",
  "from": "tl:devd",
  "to": "owner",
  "card": "MOX-1000",
  "text": "Ship MOX-1000 now? Also MOX-2.",
  "decisions": null,
  "sessions": null
}
`,
  "case-13149.json": `{
  "id": 13149,
  "type": "message",
  "from": "em",
  "to": "tl:devd",
  "card": null,
  "text": "Please groom the backlog",
  "decisions": null,
  "sessions": null
}
`,
  "case-15000.json": `{
  "id": 15000,
  "type": "message",
  "from": "tl:devd",
  "to": "em",
  "card": "MOX-77",
  "text": "Card MOX-77 is ready",
  "decisions": null,
  "sessions": null
}
`,
  "case-7001.json": `{
  "id": 7001,
  "type": "message",
  "from": "owner",
  "to": "em",
  "card": null,
  "text": "escalated from ask 7000, unanswered: do it",
  "decisions": null,
  "sessions": null
}
`,
};

describe("devd eval extract", () => {
  test("writes exactly the eligible, deduplicated cases byte for byte", async () => {
    const out = join(tempDir(), "cases");
    const { code } = await run(["--db", makeDb(), "--out", out, "--since", String(SINCE)]);
    expect(code).toBe(0);
    expect(files(out)).toEqual(Object.keys(EXPECTED).sort());
    for (const [name, text] of Object.entries(EXPECTED)) {
      expect(readFileSync(join(out, name), "utf8")).toBe(text);
    }
  });

  test("defaults --since to seven days before now", async () => {
    const out = join(tempDir(), "cases");
    const { code } = await run(["--db", makeDb(), "--out", out]);
    expect(code).toBe(0);
    expect(files(out)).toEqual(Object.keys(EXPECTED).sort());
  });

  test("an escalation of an eligible ask, a higher duplicate and ineligible rows get no file", async () => {
    const out = join(tempDir(), "cases");
    await run(["--db", makeDb(), "--out", out, "--since", String(SINCE)]);
    for (const id of [16326, 7002, 7000, 20001, 20002]) {
      expect(existsSync(join(out, `case-${id}.json`))).toBe(false);
    }
    expect(existsSync(join(out, "case-15000.json"))).toBe(true);
    expect(existsSync(join(out, "case-13149.json"))).toBe(true);
  });

  test("skips a row with empty text or a null from_addr and still exits 0", async () => {
    const out = join(tempDir(), "cases");
    const db = makeDb([
      [30001, "message", "owner", "em", "", 3000],
      [30002, "message", null, "em", "no sender", 3000],
      [30003, "message", null, "eng:MOX-1", "malformed, not a target", 3000],
      [30004, "message", "owner", "em", "  ", 3000],
    ]);
    const { code, err } = await run(["--db", db, "--out", out, "--since", String(SINCE)]);
    expect(code).toBe(0);
    expect(err).toMatch(/skipped 30001: .+/);
    expect(err).toMatch(/skipped 30002: .+/);
    expect(err).toMatch(/skipped 30003: .+/);
    expect(err).not.toMatch(/skipped 30004/);
    expect(files(out)).toEqual([...Object.keys(EXPECTED), "case-30004.json"].sort());
    expect(readFileSync(join(out, "case-30004.json"), "utf8")).toBe(`{
  "id": 30004,
  "type": "message",
  "from": "owner",
  "to": "em",
  "card": null,
  "text": "  ",
  "decisions": null,
  "sessions": null
}
`);
  });

  test("a missing database exits 1 and writes nothing", async () => {
    const dir = tempDir();
    const out = join(dir, "cases");
    const missing = join(dir, "none.db");
    const { code, err } = await run(["--db", missing, "--out", out]);
    expect(code).toBe(1);
    expect(err).toContain(`devd eval extract: cannot open ${missing}`);
    expect(files(out)).toEqual([]);
  });

  test("leaves the database untouched and a rerun writes the same bytes", async () => {
    const db = makeDb();
    const out = join(tempDir(), "cases");
    const before = sha(db);
    const args = ["--db", db, "--out", out, "--since", String(SINCE)];
    expect((await run(args)).code).toBe(0);
    expect(files(out)).toEqual(Object.keys(EXPECTED).sort());
    const first = files(out).map((f) => readFileSync(join(out, f), "utf8"));
    expect((await run(args)).code).toBe(0);
    expect(sha(db)).toBe(before);
    expect(files(out).map((f) => readFileSync(join(out, f), "utf8"))).toEqual(first);
  });

  test("every case validates against the schema", async () => {
    expect(existsSync("schemas/eval-case.schema.json")).toBe(true);
    const schema = JSON.parse(readFileSync("schemas/eval-case.schema.json", "utf8"));
    const out = join(tempDir(), "cases");
    expect((await run(["--db", makeDb(), "--out", out, "--since", String(SINCE)])).code).toBe(0);
    expect(files(out)).toEqual(Object.keys(EXPECTED).sort());
    // Test-local check: the repo has no JSON Schema validator.
    expect(Object.keys(schema.properties)).toEqual(schema.required);
    for (const f of files(out)) {
      const c = JSON.parse(readFileSync(join(out, f), "utf8"));
      expect(Object.keys(c)).toEqual(schema.required);
      expect(Number.isInteger(c.id)).toBe(true);
      expect(["message", "ask"]).toContain(c.type);
      for (const k of ["from", "to", "text"]) {
        expect(typeof c[k]).toBe("string");
        expect(c[k].length).toBeGreaterThan(0);
      }
      expect(c.card === null || /^MOX-[0-9]+$/.test(c.card)).toBe(true);
      expect(c.decisions).toBeNull();
      expect(c.sessions).toBeNull();
    }
  });
});
