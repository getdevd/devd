import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { CardId } from "../../../src/core/ids.ts";
import { type SessionSpec, sessionEnv } from "../../../src/sessions/runner.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";

const promptSha = (text: string) => createHash("sha256").update(text).digest("hex");

type T = Awaited<ReturnType<typeof engineerRepo>>;

/** The stored owner_prompt events, read by SQL: the kind is not valid in code without the change. */
function owner(t: T) {
  t.db((s) => s.schemaVersion());
  const db = new Database(t.dbPath, { strict: true });
  try {
    return z
      .array(z.strictObject({ data: z.string() }))
      .parse(db.query("SELECT data FROM events WHERE kind = 'owner_prompt' ORDER BY id").all())
      .map((r) => ({ data: z.record(z.string(), z.json()).parse(JSON.parse(r.data)) }));
  } finally {
    db.close();
  }
}
/** The first_prompts table, through plain SQL. Every SQL error fails the case. */
function sql(t: T, query: string, params: Record<string, string | null>): string[] {
  t.db((s) => s.schemaVersion()); // opening the store creates the schema
  const db = new Database(t.dbPath, { strict: true });
  try {
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    // Asserted, so code without the table fails the case by assertion, not by an SQL error.
    expect(JSON.stringify(tables)).toContain("first_prompts");
    return z
      .array(z.strictObject({ sha: z.string() }))
      .parse(db.query(query).all(params))
      .map((r) => r.sha);
  } finally {
    db.close();
  }
}
const rowOf = (t: T, name = "eng:A-1"): string | null =>
  sql(t, "SELECT sha FROM first_prompts WHERE name = $name", { name })[0] ?? null;
const setRow = (t: T, name: string, sha: string | null) => {
  sql(t, "DELETE FROM first_prompts WHERE name = $name", { name });
  if (sha !== null)
    sql(t, "INSERT INTO first_prompts (name, sha) VALUES ($name, $sha)", { name, sha });
};
const typed = (id: string, prompt: unknown) =>
  JSON.stringify({ session_id: id, cwd: "/w", hook_event_name: "UserPromptSubmit", prompt });

/** Runs the real UserPromptSubmit hook as the session `spec` describes. */
function hookAs(t: T, spec: SessionSpec, id: string, stdin: string) {
  const env = { ...sessionEnv(spec, id), DEVD_SESSION_SECRET: t.runner.secretOf(id) };
  return t.cli(["hook", "UserPromptSubmit"], t.repo.dir, env, stdin);
}

/**
 * Makes the runner call the hook with the message from inside start or resume, as a real
 * runtime may, and note what the store held at that moment.
 */
function hookInside(t: T, which: "start" | "resume") {
  const seen: { row: string | null; session: boolean }[] = [];
  // The fake runner's own resume already runs the hook with the message, inside the call.
  const run = async (spec: SessionSpec, id: string) => {
    seen.push({
      row: rowOf(t, "eng:A-1"),
      session: t.db((s) => s.getSession(id)) !== null,
    });
    if (which === "start") await hookAs(t, spec, id, typed(id, spec.firstMessage));
    seen.push({ row: rowOf(t), session: false });
  };
  if (which === "start") {
    const orig = t.runner.start.bind(t.runner);
    t.runner.start = async (spec) => {
      await run(spec, ID1);
      return orig(spec);
    };
  } else {
    const orig = t.runner.resume.bind(t.runner);
    t.runner.resume = async (ref, spec) => {
      await run(spec, ref.sessionId);
      return orig(ref, spec);
    };
  }
  return seen;
}

const specOf = (t: T): SessionSpec => {
  const spec = t.runner.specs[0];
  if (spec === undefined) throw new Error("no session started");
  return spec;
};

describe("owner_prompt events", () => {
  test("spawn: the row is there before start; the hook inside start stores nothing; a later identical prompt stores one", async () => {
    const t = await engineerRepo();
    const seen = hookInside(t, "start");
    await t.spawn("A-1");
    expect(seen[0]).toEqual({ row: promptSha(specOf(t).firstMessage), session: false });
    expect(seen[1]?.row).toBeNull();
    expect(owner(t)).toEqual([]);
    const spec = specOf(t);
    await hookAs(t, spec, ID1, typed(ID1, spec.firstMessage));
    expect(owner(t)).toHaveLength(1);
    expect(owner(t)[0]?.data).toEqual({
      session: ID1,
      role: "engineer",
      card: "A-1",
      prompt_length: spec.firstMessage.length,
      source: "person",
    });
  });

  test("the hook with the first message, 10 minutes later, still stores nothing while the row is there", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    setRow(t, "eng:A-1", promptSha("the first message"));
    t.clock.advance(600_000);
    const spec = specOf(t);
    await hookAs(t, spec, ID1, typed(ID1, "the first message"));
    expect(owner(t)).toEqual([]);
    expect(rowOf(t)).toBeNull();
    await hookAs(t, spec, ID1, typed(ID1, "the first message"));
    expect(owner(t)).toHaveLength(1);
  });

  test("manual resume: the row is replaced before resume; the hook inside resume stores nothing; a later identical prompt stores one", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.cli(["stop", "eng:A-1"]);
    setRow(t, "eng:A-1", promptSha("older"));
    const seen = hookInside(t, "resume");
    expect((await t.cli(["resume", "eng:A-1", "--message", "go on"])).code).toBe(0);
    const spec = t.runner.resumes[0]?.spec;
    expect(spec).toBeDefined();
    if (spec === undefined) throw new Error("no resume");
    const [message, facts, ...extra] = spec.firstMessage.split("\n\nContinuation facts:\n");
    expect(message).toBe("go on");
    expect(extra).toEqual([]);
    expect(facts).toContain("Review: unknown; run devd review --card A-1");
    expect(seen[0]?.row).toBe(promptSha(spec.firstMessage));
    expect(owner(t)).toEqual([]);
    expect(rowOf(t)).toBeNull();
    await hookAs(t, spec, ID1, typed(ID1, spec.firstMessage));
    expect(owner(t)).toHaveLength(1);
  });

  test("devd metrics counts only the typed prompt of a spawned and resumed card", async () => {
    const t = await engineerRepo();
    hookInside(t, "start");
    await t.spawn("A-1");
    await t.cli(["stop", "eng:A-1"]);
    hookInside(t, "resume");
    expect((await t.cli(["resume", "eng:A-1", "--message", "go on"])).code).toBe(0);
    const resumed = t.runner.resumes[0]?.spec;
    if (resumed === undefined) throw new Error("no resume");
    await hookAs(t, resumed, ID1, typed(ID1, "fix the typo"));
    t.db((s) =>
      s.upsertCard({
        card_id: CardId.parse("A-1"),
        repo: "r",
        card_class: null,
        spawn_time: null,
        merge_time: null,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      }),
    );
    const report = JSON.parse((await t.cli(["metrics", "--json"])).out);
    expect(report.cards.map((c: { owner_prompts: number }) => c.owner_prompts)).toEqual([1]);
  });

  test("automatic resume: the same", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, null));
    const seen = hookInside(t, "resume");
    const tell = await t.detachedTell(["tell", "eng:A-1", "use blue"]);
    expect(tell.code).toBe(0);
    expect(tell.launched).toEqual([]);
    expect((await t.cli(["tick"])).code).toBe(0);
    const spec = t.runner.resumes[0]?.spec;
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(seen[0]?.row).toBe(promptSha(spec.firstMessage));
    expect(owner(t)).toEqual([]);
    expect(rowOf(t)).toBeNull();
    await hookAs(t, spec, ID1, typed(ID1, spec.firstMessage));
    expect(owner(t)).toHaveLength(1);
  });

  test("a failed resume puts the earlier row back, or none", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.cli(["stop", "eng:A-1"]);
    setRow(t, "eng:A-1", promptSha("older"));
    t.runner.failingResumes = 1;
    expect((await t.cli(["resume", "eng:A-1", "--message", "go on"])).code).not.toBe(0);
    expect(rowOf(t)).toBe(promptSha("older"));
    setRow(t, "eng:A-1", null);
    t.runner.failingResumes = 1;
    await t.cli(["resume", "eng:A-1", "--message", "go on"]);
    expect(rowOf(t)).toBeNull();
  });

  test("a failed spawn inserts no session and restores the row, or none", async () => {
    const t = await engineerRepo();
    t.runner.refuse = { kind: "start-failed", detail: "no" };
    setRow(t, "eng:A-1", promptSha("older"));
    expect((await t.cli(["spawn", "engineer", "--card", "A-1"])).code).not.toBe(0);
    expect(rowOf(t)).toBe(promptSha("older"));
    expect(t.db((s) => s.getSession(ID1))).toBeNull();
    setRow(t, "eng:A-1", null);
    await t.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(rowOf(t)).toBeNull();
    t.runner.refuse = null;
    await t.cli(["spawn", "engineer", "--card", "A-1"]);
    await t.runner.drain();
    const spec = specOf(t);
    await hookAs(t, spec, ID1, typed(ID1, "Start work on card A-1."));
    expect(owner(t)).toHaveLength(1);
  });

  test("two concurrent hooks with the matching text: one stores nothing, the other one event", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    setRow(t, "eng:A-1", promptSha("same"));
    const spec = specOf(t);
    await Promise.all([
      hookAs(t, spec, ID1, typed(ID1, "same")),
      hookAs(t, spec, ID1, typed(ID1, "same")),
    ]);
    expect(owner(t)).toHaveLength(1);
    expect(rowOf(t)).toBeNull();
  });

  test("bad input keeps the first-prompt row and pending messages while clearing idle", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    const spec = specOf(t);
    const sha = promptSha("same");
    setRow(t, "eng:A-1", sha);
    const cases = [
      typed("other-id", "same"),
      "garbage",
      JSON.stringify({ session_id: ID1, cwd: "/w", hook_event_name: "UserPromptSubmit" }),
      typed(ID1, 42),
    ];
    for (const stdin of cases) {
      t.db((s) => s.setIdleSince(ID1, 5));
      t.db((s) =>
        s.addMessage({
          kind: "owner-line",
          type: "message",
          from: "owner",
          to: "eng:A-1",
          text: "hello",
        }),
      );
      const res = await hookAs(t, spec, ID1, stdin);
      expect(res.out).not.toContain("hello");
      expect(t.db((s) => s.getSession(ID1))?.idle_since).toBeNull();
      expect(t.db((s) => s.pendingMessages(["eng:A-1"]).some((m) => m.text === "hello"))).toBe(
        true,
      );
      expect(owner(t)).toEqual([]);
      expect(rowOf(t)).toBe(sha);
    }
    const { DEVD_SESSION_ID: _id, ...env } = sessionEnv(spec, ID1);
    const outside = await t.cli(["hook", "UserPromptSubmit"], t.repo.dir, env, typed(ID1, "x"));
    expect(outside).toEqual({ code: 0, out: "", err: "" });
    expect(owner(t)).toEqual([]);
  });

  test("the event holds the length and never the prompt text", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await hookAs(t, specOf(t), ID1, typed(ID1, "please rotate the zebracorn"));
    const stored = JSON.stringify(owner(t));
    expect(stored).not.toContain("zebracorn");
    expect(owner(t)[0]?.data.prompt_length).toBe("please rotate the zebracorn".length);
  });
});
