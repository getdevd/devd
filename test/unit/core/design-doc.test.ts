import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { specPrompt } from "../../../src/cli/review-spec.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { verifierMessage } from "../../../src/sessions/verifier-message.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const DOC_ID = "28e8514f-d119-4f9d-a4fc-80065831b50f";
const T = "2026-12-01T10:20:30.000Z";
const S1 = "## Summary\nS1-TEXT the core of the design.";
const S2 = "## Reference · Card\nS2-TEXT the `card_state` table is the one place of the phase.";
const S3 = "## Reference · Tick\nS3-TEXT the tick reads `pass_budget` and nothing else.";
const DOC = `# Title line\n\n${S1}\n\n${S2}\n\n${S3}\n`;
const TITLES = ["Summary", "Reference · Card", "Reference · Tick"];
const CARD =
  "## Goal\nChange `card_state` so that a card has one phase.\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a phase test\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

function world(content = DOC, withDesign = true) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "TEST_KEY",
          states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
        },
      },
      projects: { p: { repo: "/r/o/r", connection: "one" } },
      ...(withDesign ? { design_doc: { id: DOC_ID, connection: "one" } } : {}),
    }),
  );
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.documents.set(DOC_ID, { title: "devd state machine", content, updatedAt: T });
  const { factory } = fakeFactory({ one: tracker });
  let out = "";
  let error = "";
  const reviewer = new FakeReviewer(() =>
    ok({
      message: "VERDICT: PASS\nfine",
      usage: USAGE,
      structured: {
        verdict: "PASS",
        review_text: "VERDICT: PASS\nfine",
        untagged_slow_criteria: [],
        real_run_criteria: [1],
        long_wait_criteria: [],
        beyond_title_criteria: [],
      },
    }),
  );
  const dir = checkoutDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, TEST_KEY: "test" },
    cwd: dir,
    out: (s) => {
      out += s;
    },
    err: (s) => {
      error += s;
    },
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no shipping");
    },
    readStdin: async () => "",
  };
  return {
    home,
    dir,
    tracker,
    deps,
    reviewer,
    db: join(home, ".devd", "devd.db"),
    output: () => out,
    errors: () => error,
    reset: () => {
      out = "";
      error = "";
    },
  };
}

function rows(path: string, sql: string): Record<string, unknown>[] {
  const db = new Database(path, { readonly: true });
  const found = z.array(z.record(z.string(), z.unknown())).parse(db.query(sql).all());
  db.close();
  return found;
}

function openStore(w: ReturnType<typeof world>): Store {
  const opened = Store.open(w.db, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

// The module is loaded inside each test, so a base without it fails by assertion.
type DesignModule = typeof import("../../../src/core/design-doc.ts");
async function designModule(): Promise<DesignModule> {
  const mod = await import("../../../src/core/design-doc.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("src/core/design-doc.ts is missing");
  return mod;
}
const sha256Of = (content: string): string => createHash("sha256").update(content).digest("hex");

const count = (text: string, part: string) => text.split(part).length - 1;

async function designOf(w: ReturnType<typeof world>, card: string) {
  const store = openStore(w);
  try {
    const read = await (await designModule()).readDesign({
      store,
      docId: DOC_ID,
      source: w.tracker,
    });
    if (read === null) throw new Error("no design");
    return (await designModule()).renderDesign(read, card);
  } finally {
    store.close();
  }
}

const facts = (design?: string) => ({
  card: "A-1",
  records: [],
  landed: [],
  ...(design === undefined ? {} : { design }),
});

test("C1: the prompt and the verifier message hold the version, the list and the touched sections", async () => {
  await designModule();
  const w = world();
  const design = await designOf(w, CARD);
  const prompt = specPrompt(
    CARD,
    undefined,
    null,
    [],
    false,
    [],
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    false,
    [],
    design,
  );
  const message = verifierMessage(facts(design));
  for (const text of [prompt, message]) {
    expect(count(text, T)).toBe(1);
    for (const title of TITLES) expect(text).toContain(title);
    expect(text).toContain("S1-TEXT");
    expect(text).toContain("S2-TEXT");
    expect(text).not.toContain("S3-TEXT");
  }
  expect(prompt.indexOf(T)).toBeLessThan(prompt.indexOf("Change `card_state`"));
  expect(prompt).toContain("devd design show");
  expect(prompt).toContain("contradicts this design");
});

test("C1: with no design the outputs are as before", () => {
  const without = specPrompt(CARD, undefined, null, []);
  expect(
    specPrompt(
      CARD,
      undefined,
      null,
      [],
      false,
      [],
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      false,
      [],
      undefined,
    ),
  ).toBe(without);
  expect(without).not.toContain("Design updatedAt");
  expect(verifierMessage(facts())).not.toContain("Approved design");
  expect(verifierMessage(facts())).toBe(verifierMessage({ ...facts(), design: undefined }));
});

test("C2: a card with no matching name gets the list and the core sections only", async () => {
  await designModule();
  const design = await designOf(world(), "Change `unknown_name` only.");
  for (const title of TITLES) expect(design).toContain(title);
  expect(design).toContain("S1-TEXT");
  expect(design).not.toContain("S2-TEXT");
  expect(design).not.toContain("S3-TEXT");
});

test("C2: a name found in more than 3 sections marks none", async () => {
  await designModule();
  const many = [
    "## Summary\nx",
    ...[1, 2, 3, 4].map((n) => `## Reference · ${n}\nR${n} the \`shared_name\``),
  ];
  const design = await designOf(world(`${many.join("\n\n")}\n`), "Use `shared_name`.");
  expect(design).not.toContain("R1 the");
});

test("C2: a document with no `## ` heading is sent whole", async () => {
  await designModule();
  const design = await designOf(world("just one block\nof text, with `card_state`\n"), CARD);
  expect(design).toContain("just one block");
  expect(design).toContain("The whole design");
});

test("C2: a document with no Reference heading is sent whole", async () => {
  await designModule();
  const design = await designOf(world("## Summary\nA\n\n## Other\nB-TEXT\n"), "x");
  expect(design).toContain("B-TEXT");
});

test("C2: a heading inside a code fence does not split", async () => {
  const parts = (await designModule()).splitDesign("## A\n```\n## not a heading\n```\n## B\nb");
  expect(parts.map((s) => s.title)).toEqual(["A", "B"]);
});

test("C2: two reads of the same content add one snapshot; new content adds a second", async () => {
  await designModule();
  const w = world();
  const store = openStore(w);
  const read = async () =>
    (await designModule()).readDesign({ store, docId: DOC_ID, source: w.tracker });
  await read();
  await read();
  expect(rows(w.db, "SELECT * FROM design_snapshots")).toHaveLength(1);
  w.tracker.documents.set(DOC_ID, {
    title: "devd state machine",
    content: `${DOC}more\n`,
    updatedAt: "2026-12-02T00:00:00.000Z",
  });
  await read();
  expect(rows(w.db, "SELECT * FROM design_snapshots")).toHaveLength(2);
  store.close();
});

test("C2: the stored review row holds the sha256 and updatedAt of its snapshot", async () => {
  await designModule();
  const w = world();
  const file = join(w.dir, "spec.md");
  writeFileSync(file, CARD);
  const code = await main(["review", "spec", "--card", "A-1", file], w.deps);
  expect(code).toBe(0);
  expect(w.reviewer.prompts).toHaveLength(1);
  const prompt = w.reviewer.prompts[0] ?? "";
  expect(count(prompt, T)).toBe(1);
  expect(prompt).toContain("S2-TEXT");
  expect(prompt).not.toContain("S3-TEXT");
  const review = rows(w.db, "SELECT design_sha256, design_updated_at FROM spec_reviews")[0];
  expect(review?.design_sha256).toBe(sha256Of(DOC));
  expect(review?.design_updated_at).toBe(T);
  const snap = rows(
    w.db,
    `SELECT updated_at FROM design_snapshots WHERE sha256 = '${sha256Of(DOC)}'`,
  );
  expect(snap).toHaveLength(1);
});

test("C2: the verdict row holds the design version of its verifier's start", async () => {
  await designModule();
  const w = world();
  const store = openStore(w);
  const read = await (await designModule()).readDesign({ store, docId: DOC_ID, source: w.tracker });
  if (read === null) throw new Error("no design");
  const commit = "a".repeat(40);
  const card = CardId.parse("A-1");
  store.insertSession({
    session_id: "ver-1",
    name: "ver:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "ver-1",
    cwd: w.home,
    status: "running",
    started_at: 1_000,
    verifier: true,
    design: { sha256: read.sha256, updated_at: read.updatedAt, in_message: true },
    by: { by: "owner" },
  });
  store.appendEvent("card.landed", { card: "A-1", connection: "c", seq: 1, commit, repos: [] });
  store.recordLanding(card, commit);
  store.appendEvent("verify.started", { card: "A-1", commit, round: 1, seq: 1, session: "ver-1" });
  store.recordPmvVerdict(
    {
      card_id: card,
      commit_sha: commit,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    USAGE,
    1,
    "ver-1",
  );
  store.close();
  const verdict = rows(w.db, "SELECT design_sha256, design_updated_at FROM pmv_verdicts")[0];
  expect(verdict?.design_sha256).toBe(read.sha256);
  expect(verdict?.design_updated_at).toBe(T);
  const start = rows(w.db, "SELECT data FROM events WHERE kind = 'session.start'")[0];
  expect(JSON.parse(String(start?.data))).toMatchObject({
    design_sha256: read.sha256,
    design_updated_at: T,
    design_in_message: true,
  });
});

test("C2: with the tracker failing and one snapshot the design is stale with its updatedAt", async () => {
  await designModule();
  const w = world();
  const store = openStore(w);
  await (await designModule()).readDesign({ store, docId: DOC_ID, source: w.tracker });
  w.tracker.documents.delete(DOC_ID);
  const read = await (await designModule()).readDesign({ store, docId: DOC_ID, source: w.tracker });
  store.close();
  if (read === null) throw new Error("no stored design");
  expect(read.stale).toBe(true);
  const text = (await designModule()).renderDesign(read, CARD);
  expect(text).toContain("stale");
  expect(text).toContain(T);
  expect(text).toContain("S2-TEXT");
  expect(rows(w.db, "SELECT * FROM events WHERE kind = 'design.unreadable'")).toHaveLength(0);
});

test("C2: with the tracker failing and none stored the review has no design and one event", async () => {
  await designModule();
  const w = world();
  w.tracker.documents.delete(DOC_ID);
  const file = join(w.dir, "spec.md");
  writeFileSync(file, CARD);
  await main(["review", "spec", "--card", "A-1", file], w.deps);
  const prompt = w.reviewer.prompts[0] ?? "";
  expect(prompt).not.toContain("Design updatedAt");
  expect(prompt).not.toContain("Approved design");
  expect(rows(w.db, "SELECT * FROM events WHERE kind = 'design.unreadable'")).toHaveLength(1);
  expect(rows(w.db, "SELECT design_sha256 FROM spec_reviews")[0]?.design_sha256).toBeNull();
});

test("C2: with design_doc unset the review prompt has no design and nothing is read", async () => {
  await designModule();
  const w = world(DOC, false);
  const file = join(w.dir, "spec.md");
  writeFileSync(file, CARD);
  await main(["review", "spec", "--card", "A-1", file], w.deps);
  expect(w.reviewer.prompts[0] ?? "").not.toContain("Design updatedAt");
  expect(rows(w.db, "SELECT * FROM design_snapshots")).toHaveLength(0);
});

test("C3: design show with no argument prints the version, sha256 and every title", async () => {
  await designModule();
  const w = world();
  const code = await main(["design", "show"], w.deps);
  expect(code).toBe(0);
  expect(w.output()).toContain(T);
  expect(w.output()).toContain(sha256Of(DOC));
  for (const title of TITLES) expect(w.output()).toContain(title);
  expect(rows(w.db, "SELECT * FROM design_snapshots")).toHaveLength(1);
});

test("C3: a title prefix prints that section and no other", async () => {
  await designModule();
  const w = world();
  const code = await main(["design", "show", "reference · c"], w.deps);
  expect(code).toBe(0);
  expect(w.output()).toContain("S2-TEXT");
  expect(w.output()).not.toContain("S1-TEXT");
  expect(w.output()).not.toContain("S3-TEXT");
});

test("C3: an unknown or ambiguous title exits non-zero and lists the titles", async () => {
  await designModule();
  for (const wanted of ["Nope", "Reference"]) {
    const w = world();
    const code = await main(["design", "show", wanted], w.deps);
    expect(code).not.toBe(0);
    for (const title of TITLES) expect(w.errors()).toContain(title);
  }
});

test("C3: --all prints the whole document and --json prints one object", async () => {
  await designModule();
  const w = world();
  expect(await main(["design", "show", "--all"], w.deps)).toBe(0);
  expect(w.output()).toContain("S1-TEXT");
  expect(w.output()).toContain("S3-TEXT");
  w.reset();
  expect(await main(["design", "show", "--json"], w.deps)).toBe(0);
  const parsed = JSON.parse(w.output());
  expect(parsed).toMatchObject({ updatedAt: T, sha256: sha256Of(DOC), sections: TITLES });
});

test("C3: each call with new content adds one snapshot", async () => {
  await designModule();
  const w = world();
  await main(["design", "show"], w.deps);
  await main(["design", "show"], w.deps);
  expect(rows(w.db, "SELECT * FROM design_snapshots")).toHaveLength(1);
  w.tracker.documents.set(DOC_ID, {
    title: "devd state machine",
    content: `${DOC}more\n`,
    updatedAt: T,
  });
  await main(["design", "show"], w.deps);
  expect(rows(w.db, "SELECT * FROM design_snapshots")).toHaveLength(2);
});

test("C2: a message counts as holding the design only with every section title", async () => {
  const mod = await designModule();
  const w = world();
  const read = await mod.readDesign({ store: openStore(w), docId: DOC_ID, source: w.tracker });
  if (read === null) throw new Error("no design");
  const message = mod.renderDesign(read, "change `card_state`");
  expect(mod.designInMessage(read, message)).toBe(true);
  const titles = mod.splitDesign(read.content).map((s) => s.title);
  const missing = message.replace(`- ${titles[0]}\n`, "");
  expect(mod.designInMessage(read, missing)).toBe(false);
  expect(mod.designInMessage(read, "no design here")).toBe(false);
});
