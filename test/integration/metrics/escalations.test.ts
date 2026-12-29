import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertSnapshotUnchanged,
  escalationsCommand,
} from "../../../src/cli/metrics-escalations.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

function fixture() {
  const dir = tempDir("escalations-");
  const path = join(dir, "snapshot.db"),
    exported = join(dir, "export.json");
  const db = new Database(path);
  db.exec(`CREATE TABLE events(id INTEGER, at INTEGER, kind TEXT, data TEXT);
    CREATE TABLE sessions(session_id TEXT, card_id TEXT, role TEXT, started_at INTEGER);
    CREATE TABLE handoffs(event_id INTEGER, session_id TEXT, card_id TEXT, attempt INTEGER, form TEXT);
    CREATE TABLE tracker_cards(linear_id TEXT, connection TEXT);`);
  db.exec(`INSERT INTO sessions VALUES ('s1','MOX-1','engineer',0),('s2','MOX-2','engineer',0),('s3','MOX-3','engineer',0);
    INSERT INTO tracker_cards VALUES ('MOX-1','personal'),('MOX-2','personal'),('MOX-3','personal');`);
  const start = Date.parse("2026-01-01T00:00:00Z");
  const event = db.query("INSERT INTO events VALUES (?, ?, ?, ?)");
  const block = (id: number, card: string, session: string | null, at: number) =>
    event.run(id, at, "card.blocked", JSON.stringify({ card, session }));
  block(1, "MOX-1", "s1", start + 100);
  block(2, "MOX-1", "s1", start + 200);
  block(3, "MOX-1", null, start + 300);
  block(4, "MOX-3", "s3", start + 400);
  db.exec(
    `INSERT INTO handoffs VALUES (1,'s1','MOX-1',7,'blocked'),(2,'s1','MOX-1',7,'blocked'),(4,'s3','MOX-3',8,'blocked');`,
  );
  db.close();
  writeFileSync(
    exported,
    JSON.stringify({
      tracker: "personal",
      exportedAt: "2026-01-04T00:00:00Z",
      complete: false,
      coverage: "fixture incomplete",
      issues: [
        { id: "MOX-1", completedAt: "2026-01-02T00:00:00Z" },
        { id: "MOX-2", completedAt: "2026-01-02T00:00:00Z" },
      ],
    }),
  );
  return { path, exported };
}

describe("offline escalations", () => {
  test("counts zero-block issues and distinct attempts, keeps unfinished known blocks and incomplete rate", () => {
    const { path, exported } = fixture();
    let output = "",
      error = "";
    const deps = {
      out: (s: string) => {
        output += s;
      },
      err: (s: string) => {
        error += s;
      },
    };
    const result = escalationsCommand(
      [
        "--db",
        path,
        "--export",
        exported,
        "--start",
        "2026-01-01T00:00:00Z",
        "--end",
        "2026-01-03T00:00:00Z",
        "--cutoff",
        "2026-01-03T00:00:00Z",
        "--snapshot-at",
        "2026-01-04T00:00:00Z",
      ],
      deps,
    );
    expect(error).toBe("");
    expect(result).toBe(0);
    const report = JSON.parse(output);
    expect(report.observed.issues).toBe(2);
    expect(report.observed.episodes).toBe(1);
    expect(report.observed.details[0].unproven).toBe(1);
    expect(report.observed.knownBlockedCards).toContain("MOX-3");
    expect(report.rate).toBeNull();
  });
});

test("excludes ambiguous tracker identity and honors a later clearing event", () => {
  const { path, exported } = fixture();
  const db = new Database(path);
  db.exec(`INSERT INTO tracker_cards VALUES ('MOX-2','other');
    INSERT INTO events VALUES (5,1767225600500,'card.unblocked','{"card":"MOX-3","session":"s3"}');`);
  db.close();
  let output = "";
  const result = escalationsCommand(
    [
      "--db",
      path,
      "--export",
      exported,
      "--start",
      "2026-01-01T00:00:00Z",
      "--end",
      "2026-01-03T00:00:00Z",
      "--cutoff",
      "2026-01-03T00:00:00Z",
      "--snapshot-at",
      "2026-01-04T00:00:00Z",
    ],
    {
      out: (s) => {
        output += s;
      },
      err: () => {},
    },
  );
  expect(result).toBe(0);
  const report = JSON.parse(output);
  expect(report.observed.issues).toBe(1);
  expect(report.observed.excludedIssues).toBe(1);
  expect(report.observed.knownBlockedCards).not.toContain("MOX-3");
});

test("reads more than one hundred blocks and discloses pre-window history", () => {
  const { path, exported } = fixture();
  const db = new Database(path);
  const add = db.query("INSERT INTO events VALUES (?, ?, 'card.blocked', ?)");
  const start = Date.parse("2026-01-01T00:00:00Z");
  for (let n = 0; n < 110; n++)
    add.run(100 + n, start + 1000 + n, JSON.stringify({ card: "MOX-1", session: "s1" }));
  add.run(300, start - 1, JSON.stringify({ card: "MOX-1", session: "s1" }));
  db.close();
  let output = "";
  const result = escalationsCommand(
    [
      "--db",
      path,
      "--export",
      exported,
      "--start",
      "2026-01-01T00:00:00Z",
      "--end",
      "2026-01-03T00:00:00Z",
      "--cutoff",
      "2026-01-03T00:00:00Z",
      "--snapshot-at",
      "2026-01-04T00:00:00Z",
    ],
    {
      out: (s) => {
        output += s;
      },
      err: () => {},
    },
  );
  expect(result).toBe(0);
  const report = JSON.parse(output);
  expect(report.observed.details[0].unproven).toBe(111);
  expect(report.observed.details[0].beforeWindow).toBe(1);
});

test("uses inclusive start, exclusive end, and does not attribute a team lead block to an engineer", () => {
  const { path, exported } = fixture();
  const db = new Database(path);
  const start = Date.parse("2026-01-01T00:00:00Z");
  db.exec("INSERT INTO sessions VALUES ('tl','MOX-1','tl',0)");
  db.query("INSERT INTO events VALUES (?, ?, 'card.blocked', ?)").run(
    40,
    start,
    JSON.stringify({ card: "MOX-1", session: "tl" }),
  );
  db.query("INSERT INTO handoffs VALUES (40,'tl','MOX-1',9,'blocked')").run();
  db.close();
  writeFileSync(
    exported,
    JSON.stringify({
      tracker: "personal",
      exportedAt: "2026-01-04T00:00:00Z",
      complete: true,
      coverage: "fixture",
      issues: [
        { id: "MOX-1", completedAt: "2026-01-01T00:00:00Z" },
        { id: "MOX-2", completedAt: "2026-01-03T00:00:00Z" },
      ],
    }),
  );
  let output = "";
  const result = escalationsCommand(
    [
      "--db",
      path,
      "--export",
      exported,
      "--start",
      "2026-01-01T00:00:00Z",
      "--end",
      "2026-01-03T00:00:00Z",
      "--cutoff",
      "2026-01-03T00:00:00Z",
      "--snapshot-at",
      "2026-01-04T00:00:00Z",
    ],
    {
      out: (s) => {
        output += s;
      },
      err: () => {},
    },
  );
  expect(result).toBe(0);
  const report = JSON.parse(output);
  expect(report.observed.issues).toBe(1);
  expect(report.observed.details[0].episodes).toBe(0);
  expect(report.observed.details[0].unproven).toBe(1);
  expect(report.observedRate).toBeNull();
});

test("refuses a snapshot accompanied by a write-ahead log", () => {
  const { path, exported } = fixture();
  writeFileSync(`${path}-wal`, "not a snapshot");
  let error = "";
  const result = escalationsCommand(
    [
      "--db",
      path,
      "--export",
      exported,
      "--start",
      "2026-01-01T00:00:00Z",
      "--end",
      "2026-01-03T00:00:00Z",
      "--cutoff",
      "2026-01-03T00:00:00Z",
      "--snapshot-at",
      "2026-01-04T00:00:00Z",
    ],
    {
      out: () => {},
      err: (s) => {
        error += s;
      },
    },
  );
  expect(result).not.toBe(0);
  expect(error).toContain("standalone SQLite backup");
});

test("computes a clearly local observed rate only when the supplied cohort has no known gaps", () => {
  const { path, exported } = fixture();
  const db = new Database(path);
  db.exec("DELETE FROM events WHERE id IN (2,3)");
  db.close();
  writeFileSync(
    exported,
    JSON.stringify({
      tracker: "personal",
      exportedAt: "2026-01-04T00:00:00Z",
      complete: true,
      coverage: "fixture",
      issues: [
        { id: "MOX-1", completedAt: "2026-01-02T00:00:00Z" },
        { id: "MOX-2", completedAt: "2026-01-02T00:00:00Z" },
      ],
    }),
  );
  let output = "";
  const result = escalationsCommand(
    [
      "--db",
      path,
      "--export",
      exported,
      "--start",
      "2026-01-01T00:00:00Z",
      "--end",
      "2026-01-03T00:00:00Z",
      "--cutoff",
      "2026-01-03T00:00:00Z",
      "--snapshot-at",
      "2026-01-04T00:00:00Z",
    ],
    {
      out: (s) => {
        output += s;
      },
      err: () => {},
    },
  );
  expect(result).toBe(0);
  const report = JSON.parse(output);
  expect(report.observedRate).toBe(0.5);
  expect(report.rate).toBeNull();
});

test("uses all existing clearing kinds, including equal-timestamp ties", () => {
  for (const kind of [
    "card.unblocked",
    "card.landed",
    "card.finished",
    "card.moved",
    "card.done",
  ]) {
    const { path, exported } = fixture();
    const db = new Database(path);
    db.query("INSERT INTO events VALUES (5, ?, ?, ?)").run(
      Date.parse("2026-01-01T00:00:00Z") + 400,
      kind,
      JSON.stringify({ card: "MOX-3" }),
    );
    db.close();
    let output = "";
    const result = escalationsCommand(
      [
        "--db",
        path,
        "--export",
        exported,
        "--start",
        "2026-01-01T00:00:00Z",
        "--end",
        "2026-01-03T00:00:00Z",
        "--cutoff",
        "2026-01-03T00:00:00Z",
        "--snapshot-at",
        "2026-01-04T00:00:00Z",
      ],
      {
        out: (s) => {
          output += s;
        },
        err: () => {},
      },
    );
    expect(result).toBe(0);
    expect(JSON.parse(output).observed.knownBlockedCards).not.toContain("MOX-3");
  }
});

test("discloses unknown and ambiguous unresolved blocks, malformed rows and missing completion", () => {
  const { path, exported } = fixture();
  const db = new Database(path);
  const t = Date.parse("2026-01-01T00:00:00Z");
  db.query("INSERT INTO tracker_cards VALUES ('MOX-3','other')").run();
  db.query("INSERT INTO events VALUES (?, ?, 'card.blocked', ?)").run(5, t + 500, "invalid JSON");
  db.query("INSERT INTO events VALUES (?, ?, 'card.blocked', ?)").run(
    6,
    t + 600,
    JSON.stringify({ card: "MOX-2", session: null }),
  );
  db.close();
  writeFileSync(
    exported,
    JSON.stringify({
      tracker: "personal",
      exportedAt: "2026-01-04T00:00:00Z",
      complete: true,
      coverage: "fixture",
      issues: [
        { id: "MOX-1", completedAt: "2026-01-02T00:00:00Z" },
        { id: "MOX-2", completedAt: null },
      ],
    }),
  );
  let output = "";
  expect(
    escalationsCommand(
      [
        "--db",
        path,
        "--export",
        exported,
        "--start",
        "2026-01-01T00:00:00Z",
        "--end",
        "2026-01-03T00:00:00Z",
        "--cutoff",
        "2026-01-03T00:00:00Z",
        "--snapshot-at",
        "2026-01-04T00:00:00Z",
      ],
      {
        out: (s) => {
          output += s;
        },
        err: () => {},
      },
    ),
  ).toBe(0);
  const report = JSON.parse(output);
  expect(report.observed.unknownBlockedCards).toContain("MOX-2");
  expect(report.observed.unknownBlockedCards).toContain("MOX-3");
  expect(report.observed.malformedBlocks).toBe(1);
  expect(report.observed.missingCompletion).toBe(1);
  expect(report.observedRate).toBeNull();
  expect(report.source.reportVersion).toBeTruthy();
});

test("distinguishes multiple attempts and excludes blocks beyond the cutoff", () => {
  const { path, exported } = fixture();
  const db = new Database(path);
  const start = Date.parse("2026-01-01T00:00:00Z");
  db.query("INSERT INTO events VALUES (?, ?, 'card.blocked', ?)").run(
    7,
    start + 500,
    JSON.stringify({ card: "MOX-1", session: "s1" }),
  );
  db.query("INSERT INTO handoffs VALUES (7,'s1','MOX-1',8,'blocked')").run();
  db.query("INSERT INTO events VALUES (?, ?, 'card.unblocked', ?)").run(
    8,
    Date.parse("2026-01-04T00:00:00Z"),
    JSON.stringify({ card: "MOX-3", session: "s3" }),
  );
  db.close();
  let output = "";
  expect(
    escalationsCommand(
      [
        "--db",
        path,
        "--export",
        exported,
        "--start",
        "2026-01-01T00:00:00Z",
        "--end",
        "2026-01-03T00:00:00Z",
        "--cutoff",
        "2026-01-03T00:00:00Z",
        "--snapshot-at",
        "2026-01-04T00:00:00Z",
      ],
      {
        out: (s) => {
          output += s;
        },
        err: () => {},
      },
    ),
  ).toBe(0);
  const report = JSON.parse(output);
  expect(report.observed.details[0].episodes).toBe(2);
  expect(report.observed.knownBlockedCards).toContain("MOX-3");
  expect(report.observedRate).toBeNull();
});

test("refuses a cutoff outside the evidence bounds", () => {
  const { path, exported } = fixture();
  for (const cutoff of ["2026-01-02T00:00:00Z", "2026-01-05T00:00:00Z"]) {
    let error = "";
    expect(
      escalationsCommand(
        [
          "--db",
          path,
          "--export",
          exported,
          "--start",
          "2026-01-01T00:00:00Z",
          "--end",
          "2026-01-03T00:00:00Z",
          "--cutoff",
          cutoff,
          "--snapshot-at",
          "2026-01-04T00:00:00Z",
        ],
        {
          out: () => {},
          err: (s) => {
            error += s;
          },
        },
      ),
    ).not.toBe(0);
    expect(error).toContain("invalid window or evidence cutoff");
  }
});

test("the real command routes to the offline report", async () => {
  const { path, exported } = fixture();
  const child = await exec({
    cmd: process.execPath,
    args: [
      join(REPO_ROOT, "src/cli/main.ts"),
      "metrics",
      "escalations",
      "--db",
      path,
      "--export",
      exported,
      "--start",
      "2026-01-01T00:00:00Z",
      "--end",
      "2026-01-03T00:00:00Z",
      "--cutoff",
      "2026-01-03T00:00:00Z",
      "--snapshot-at",
      "2026-01-04T00:00:00Z",
    ],
    purpose: "test: offline escalation entry point",
    // hygiene-allow real-deadline: only a child kill bound; it does not determine the expected output.
    timeoutMs: 10_000,
    env: childEnv(tempDir()),
  });
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout).observed.episodes).toBe(1);
}, 15_000);

test("detects snapshot mutation during a read", () => {
  const { path } = fixture();
  const original = readFileSync(path);
  const db = new Database(path);
  db.exec("INSERT INTO tracker_cards VALUES ('MOX-99','personal')");
  db.close();
  expect(() => assertSnapshotUnchanged(path, original)).toThrow("snapshot changed during read");
});

test("discloses an unmatched session and distinguishes session-after-completion exclusions", () => {
  const { path, exported } = fixture();
  const db = new Database(path);
  db.exec("UPDATE sessions SET started_at = 2000000000000 WHERE session_id = 's2'");
  db.query("INSERT INTO events VALUES (9, ?, 'card.blocked', ?)").run(
    Date.parse("2026-01-01T00:00:00Z") + 900,
    JSON.stringify({ card: "MOX-1", session: "missing" }),
  );
  db.close();
  let output = "";
  expect(
    escalationsCommand(
      [
        "--db",
        path,
        "--export",
        exported,
        "--start",
        "2026-01-01T00:00:00Z",
        "--end",
        "2026-01-03T00:00:00Z",
        "--cutoff",
        "2026-01-03T00:00:00Z",
        "--snapshot-at",
        "2026-01-04T00:00:00Z",
      ],
      {
        out: (s) => {
          output += s;
        },
        err: () => {},
      },
    ),
  ).toBe(0);
  const report = JSON.parse(output);
  expect(report.observed.excludedReasons.sessionAfterCompletion).toBe(1);
  expect(report.observed.details[0].unproven).toBe(2);
  expect(report.observed.unknownBlockedCards).toContain("MOX-1");
});

test("incomplete export alone suppresses the observed rate", () => {
  const { path, exported } = fixture();
  const db = new Database(path);
  db.exec("DELETE FROM events WHERE id IN (2,3)");
  db.close();
  let output = "";
  expect(
    escalationsCommand(
      [
        "--db",
        path,
        "--export",
        exported,
        "--start",
        "2026-01-01T00:00:00Z",
        "--end",
        "2026-01-03T00:00:00Z",
        "--cutoff",
        "2026-01-03T00:00:00Z",
        "--snapshot-at",
        "2026-01-04T00:00:00Z",
      ],
      {
        out: (s) => {
          output += s;
        },
        err: () => {},
      },
    ),
  ).toBe(0);
  const report = JSON.parse(output);
  expect(report.observed.episodes).toBe(1);
  expect(report.observed.issues).toBe(2);
  expect(report.observed.details[0].unproven).toBe(0);
  expect(report.observedRate).toBeNull();
});
