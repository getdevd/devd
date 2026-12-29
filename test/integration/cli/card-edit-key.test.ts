/** `devd card edit` saves the new text under the key the tick reads, and adds no second row. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const body = (text: string) =>
  `${text}\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: ${text}.`;
const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-prog", name: "In Progress" },
  { id: "s-done", name: "Done", type: "completed" },
];
const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

/** One project on connection `personal`; its cards are keyed `lower-workspace_AGX-120` unless compat is on. */
async function edit(oldKey: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      connections: {
        personal: {
          kind: "linear",
          workspace: "lower-workspace",
          team: "AGX",
          api_key_env: "K",
          states,
        },
      },
      projects: { devd: { repo: "/repo/devd", connection: "personal" } },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.saveCardText({
    card_id: oldKey,
    connection: "personal",
    title: "Card",
    description: "1. old numbered text",
    saved_at: 1,
  });
  opened.value.close();
  const fake = new FakeTracker(STATES);
  fake.put("AGX-120", "Todo", "Card", "1. old numbered text");
  const { factory } = fakeFactory({ personal: fake });
  const file = join(home, "body.md");
  writeFileSync(file, body("new body"));
  const said: string[] = [];
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: (t) => said.push(t),
    err: (t) => said.push(t),
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" })),
    transport: new FakeTransport([]),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
  };
  const code = await main(
    ["card", "edit", "AGX-120", "--project", "devd", "--body-file", file],
    deps,
  );
  if (code !== 0) throw new Error(said.join("\n"));
  const s = Store.open(dbPath, clock);
  if (!s.ok) throw new Error(s.error.kind);
  const at = (key: string) => s.value.getCardText(key, "personal")?.description ?? null;
  const out = { code, at };
  return { ...out, close: () => s.value.close() };
}

describe("with the workspace-prefixed keys", () => {
  beforeAll(() => setBareIdCompat(false));
  afterAll(() => setBareIdCompat(true));

  test("an edit replaces the prefixed row and writes no bare-id row", async () => {
    const r = await edit("lower-workspace_AGX-120");
    expect(r.code).toBe(0);
    expect(r.at("lower-workspace_AGX-120")).toContain("new body");
    expect(r.at("AGX-120")).toBeNull();
    r.close();
  });
});

describe("with bare ids", () => {
  test("an edit replaces the bare row and adds no second row", async () => {
    const r = await edit("AGX-120");
    expect(r.code).toBe(0);
    expect(r.at("AGX-120")).toContain("new body");
    expect(r.at("lower-workspace_AGX-120")).toBeNull();
    r.close();
  });
});
