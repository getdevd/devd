import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = {
  ready: "Queued",
  in_progress: "Doing",
  in_review: "Checking",
  done: "Done",
  backlog: "Parked",
};
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states,
};
const config = {
  connections: { one: { ...connection } },
  projects: { p1: { repo: "/r/o/one", connection: "one" } },
};

function setup(over?: TrackerFactory) {
  const fake = new FakeTracker([
    { id: "parked", name: "Parked", type: "backlog" },
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Parked", "old title", "old text");
  fake.put("A-2", "Queued", "ready one", "old text");
  fake.put("A-3", "Done", "done one", "old text");
  fake.put("A-4", "Doing", "busy one", "old text");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const body = join(home, "body.md");
  writeFileSync(body, "new text\n");
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(5_000);
  const { factory } = fakeFactory({ one: fake });
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "sekret", ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: over ?? factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(["card", ...argv], deps);
    return { code, out, err };
  }
  const edit = (id: string, ...more: string[]) =>
    cli(["edit", id, "--body-file", body, "--project", "p1", ...more]);
  function withStore<T>(f: (s: Store) => T): T {
    const store = Store.open(dbPath, clock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return f(store.value);
    } finally {
      store.value.close();
    }
  }
  const saved = (id: string) => withStore((s) => s.getCardText(`w_${id}`, "one"));
  function session(id: string, role: "engineer" | "tl") {
    withStore((s) =>
      s.insertSession({
        session_id: id,
        name: `${role}:x`,
        role,
        card_id: null,
        project: "p1",
        machine: "m",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
  }
  return { fake, cli, edit, body, home, clock, saved, session, withStore };
}

const ops = (f: FakeTracker) => f.calls.map((c) => c.op);

describe("devd card edit", () => {
  test("a backlog card gets the new text, saved for HQ, and stays put", async () => {
    const t = setup();
    const res = await t.edit("A-1");
    expect(res.code).toBe(0);
    expect(t.fake.calls.filter((c) => c.op === "updateCard")).toEqual([
      { op: "updateCard", id: "A-1", description: "new text\n" },
    ]);
    expect(t.fake.calls.some((c) => c.op === "setState")).toBe(false);
    expect((await t.cli(["show", "A-1", "--body", "--project", "p1"])).out).toContain("new text");
    expect(t.saved("A-1")).toMatchObject({
      title: "old title",
      description: "new text\n",
      saved_at: 5_000,
    });
  });

  test("--title is sent and saved", async () => {
    const t = setup();
    expect((await t.edit("A-1", "--title", "New")).code).toBe(0);
    expect(t.fake.calls.find((c) => c.op === "updateCard")).toMatchObject({ title: "New" });
    expect(t.saved("A-1")?.title).toBe("New");
  });

  test("a bad title, a missing body file and an empty one exit 2 with no call", async () => {
    const t = setup();
    expect((await t.edit("A-1", "--title", "a\nb")).code).toBe(2);
    expect(
      (await t.cli(["edit", "A-1", "--body-file", join(t.home, "unwritten.md"), "--project", "p1"]))
        .code,
    ).toBe(2);
    writeFileSync(t.body, "  \n");
    expect((await t.edit("A-1")).code).toBe(2);
    expect(t.fake.calls).toEqual([]);
  });

  test("a ready card goes to the named backlog state, in order", async () => {
    const t = setup();
    const res = await t.edit("A-2");
    expect(res.code).toBe(0);
    expect(ops(t.fake)).toEqual(["card", "updateCard", "card", "states", "card", "setState"]);
    expect(t.fake.calls.at(-1)).toEqual({ op: "setState", id: "A-2", stateId: "parked" });
    expect(res.out).toContain("backlog");
    expect(res.out).toContain("a spec review must pass before the card is ready again");
    expect(t.fake.cards.get("A-2")?.state.name).toBe("Parked");
  });

  test("a done card is refused; an in-progress card keeps its state", async () => {
    const t = setup();
    expect((await t.edit("A-3")).code).toBe(1);
    expect(t.fake.calls.some((c) => c.op === "updateCard")).toBe(false);
    expect((await t.edit("A-4")).code).toBe(0);
    expect(t.fake.calls.filter((c) => c.op === "updateCard")).toHaveLength(1);
    expect(t.fake.calls.some((c) => c.op === "setState")).toBe(false);
  });

  test("an engineer session is refused before any call", async () => {
    const t = setup();
    t.session("s-eng", "engineer");
    const res = await t.edit("A-2");
    expect(res.code).toBe(0);
    t.fake.calls.length = 0;
    const refused = await t.cli(["edit", "A-2", "--body-file", t.body, "--project", "p1"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s-eng",
    });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("edit");
    expect(t.fake.calls).toEqual([]);
  });

  test("a failed move says the text changed and the card is still ready", async () => {
    const t = setup();
    t.fake.failOps.add("setState");
    const res = await t.edit("A-2");
    expect(res.code).toBe(1);
    expect(res.err).toContain("changed and the card is still ready");
    expect(res.err).toContain("the fake tracker is down");
    expect(res.out).not.toContain("edited");
    expect(t.saved("A-2")?.description).toBe("new text\n");
  });

  test("a failed card read or update leaves the saved text alone", async () => {
    const t = setup();
    const seed = {
      card_id: "w_A-2",
      connection: "one",
      title: "kept",
      description: "kept text",
      saved_at: 7,
    };
    t.withStore((s) => s.saveCardText(seed));
    t.fake.failOps.add("card");
    expect((await t.edit("A-2")).code).toBe(1);
    expect(t.fake.calls.some((c) => c.op === "updateCard")).toBe(false);
    expect(t.saved("A-2")).toEqual(seed);
    t.fake.failOps.delete("card");
    t.fake.failOps.add("updateCard");
    expect((await t.edit("A-2")).code).toBe(1);
    expect(t.fake.calls.some((c) => c.op === "setState")).toBe(false);
    expect(t.saved("A-2")).toEqual(seed);
  });

  test("a failed save still moves the ready card, then reports the stale copy", async () => {
    const t = setup();
    t.withStore(() => {});
    const db = new Database(join(t.home, ".devd", "devd.db"));
    db.run("DROP TABLE card_texts");
    db.close();
    const res = await t.edit("A-2");
    expect(t.fake.cards.get("A-2")?.state.name).toBe("Parked");
    expect(res.code).toBe(1);
    expect(res.err).toContain("saved copy");
    expect(res.err).toContain("stale");
    expect(res.err).toContain("card_texts");
  });
});

describe("the Linear adapter's updateCard", () => {
  const issue = (title: string) => ({
    identifier: "A-1",
    title,
    url: "https://linear.test/x",
    sortOrder: 1,
    priority: 0,
    state: { id: "s1", name: "Parked" },
    projectMilestone: null,
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
  });
  function rig(answer: unknown) {
    const sent: { query: string; variables: Record<string, unknown> }[] = [];
    const send: Send = async (query, variables) => {
      sent.push({ query, variables });
      return answer;
    };
    return { sent, tracker: createLinearTracker(connection, send) };
  }
  const id = LinearId.parse("A-1");

  test("sends one issueUpdate with the title only when given", async () => {
    const reply = {
      issueUpdate: { success: true, issue: { ...issue("Server"), description: "Srv" } },
    };
    const a = rig(reply);
    expect(typeof a.tracker.updateCard).toBe("function");
    const res = await a.tracker.updateCard(id, { description: "d" });
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]?.query).toContain("issueUpdate(id: $id, input: {");
    expect(a.sent[0]?.variables).toEqual({ id: "A-1", description: "d" });
    expect(res.ok && res.value.title).toBe("Server");
    expect(res.ok && res.value.description).toBe("Srv");
    const b = rig(reply);
    await b.tracker.updateCard(id, { title: "T", description: "d" });
    expect(b.sent[0]?.variables).toEqual({ id: "A-1", description: "d", title: "T" });
  });

  test("success false or a null issue is request-failed", async () => {
    for (const reply of [
      { issueUpdate: { success: false, issue: null } },
      { issueUpdate: { success: true, issue: null } },
      { issueUpdate: { success: false, issue: { ...issue("T"), description: "d" } } },
    ]) {
      const { tracker } = rig(reply);
      expect(typeof tracker.updateCard).toBe("function");
      const res = await tracker.updateCard(id, { description: "d" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("request-failed");
    }
  });
});

describe("devd card edit on the Linear adapter", () => {
  test("saves the title and description the tracker returned", async () => {
    const reply = {
      issueUpdate: {
        success: true,
        issue: {
          identifier: "A-1",
          title: "Server title",
          description: "Server text",
          url: "https://linear.test/x",
          sortOrder: 1,
          priority: 0,
          state: { id: "parked", name: "Parked" },
          projectMilestone: null,
          inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      },
    };
    const card = {
      issue: {
        ...reply.issueUpdate.issue,
        description: "Server text",
        comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    };
    const send: Send = async (query) => (query.includes("issueUpdate") ? reply : card);
    const t = setup(() => createLinearTracker(connection, send));
    const res = await t.edit("A-1", "--title", "Asked title");
    expect(res.code).toBe(0);
    expect(res.out).toContain("Server title");
    expect(t.saved("A-1")).toMatchObject({ title: "Server title", description: "Server text" });
  });
});

describe("the TL role text", () => {
  const text = readFileSync(
    join(import.meta.dir, "../../../roles/tl-reference.md"),
    "utf8",
  ).replace(/\s+/g, " ");
  test("the card-edit workflow preserves failure and review ordering", () => {
    const phrases = [
      "write new text to a file outside every repo",
      "devd card edit <id> --body-file <file>",
      "on failure stop before review and move",
      "devd review spec <file> --card <id>",
      "ready the card after PASS",
    ];
    const input = text.indexOf("Take the input of");
    expect(input).toBeGreaterThanOrEqual(0);
    expect(text.slice(input, text.indexOf("Why:", input))).toContain(
      "devd card show <id> --body --json --project <p> | jq -j .description > <file>",
    );
    let at = text.indexOf("For a malformed Decided section");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(input).toBeLessThan(at);
    for (const p of phrases.slice(1)) {
      const i = text.indexOf(p, at);
      expect(i).toBeGreaterThanOrEqual(0);
      at = i;
    }
    expect(text).toContain(phrases[0] ?? "");
    const tl = readFileSync(join(import.meta.dir, "../../../roles/tl.md"), "utf8");
    expect(tl).toContain("except through the card-edit rule");
  });
});
