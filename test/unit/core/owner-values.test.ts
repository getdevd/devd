/** The product code and the role files hold no value that only the owner has. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { openDecisionFindings } from "../../../src/core/card-sections.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { needsOfFinishedCards, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { stalePrices } from "../../../src/tick/stale-prices.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

// 1. The card id of an ask is any tracker id, not one team key.
test("devd eval extract writes the card of an ask whatever its team key", async () => {
  const path = join(tempDir(), "devd.db");
  const db = new Database(path);
  db.run(
    `CREATE TABLE messages (id INTEGER PRIMARY KEY, type TEXT, from_addr TEXT, to_addr TEXT,
      text TEXT, reply_to INTEGER, created_at INTEGER, acked_at INTEGER)`,
  );
  db.run(
    "INSERT INTO messages (id, type, from_addr, to_addr, text, created_at) VALUES (1, 'ask', 'tl:p', 'owner', 'Ship XYZ-34 now', 2000)",
  );
  db.close();
  const out = join(tempDir(), "cases");
  const deps: CliDeps = {
    clock: new FakeClock(1000 + 7 * 24 * 3600 * 1000),
    env: { HOME: "/nonexistent" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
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
  const code = await main(["eval", "extract", "--db", path, "--out", out, "--since", "1000"], deps);
  expect(code).toBe(0);
  const written = JSON.parse(readFileSync(join(out, readdirSync(out)[0] ?? ""), "utf8"));
  expect(written.card).toBe("XYZ-34");
});

// 2. The price need has a card that no tracker holds.
test("the price need has the card devd-prices, an open blocker, and stays open when another card is Done", async () => {
  const dir = tempDir();
  const clock = new FakeClock(Date.UTC(2026, 11, 2, 12));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const first = Date.UTC(2026, 11, 1, 9);
  store.insertSession(
    {
      session_id: "s1",
      name: "eng:C-1",
      role: "engineer",
      card_id: "C-1",
      project: null,
      machine: "w1",
      runtime: "remote",
      handle: "s1",
      cwd: "/x",
      status: "running",
      started_at: first,
    },
    { at: first },
  );
  const usage = {
    input_tokens: 1000,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 1000,
  };
  store.recordSegmentMessages("s1", [
    { id: "t1", model: "brand-new-model", tool: "claude", cli_version: "1", at: first, usage },
  ]);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config: {},
    env: { HOME: dir, DEVD_HOME: join(dir, ".devd") },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  await stalePrices(ctx, "p");
  const [need] = unmetOwnerNeeds(store);
  expect(need?.card).toBe("devd-prices");
  expect(need?.holder).not.toBeNull();
  // Another card is Done in the tracker; the price need is not of it and stays open.
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("C-1"),
    title: "t",
    state_id: "s-done",
    state_name: "Done",
    url: "u",
    refreshed_at: 1,
  });
  store.setCardStage("C-1", "todo", "done", "test", { connection: "c" });
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "C",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  expect(needsOfFinishedCards(store, config)).toEqual([]);
  expect(unmetOwnerNeeds(store)).toHaveLength(1);
});

// 3. The unlisted-VM list has no default entry.
test("the default list of allowed VMs is empty", async () => {
  const mod = await import("../../../src/tick/orphan-vms.ts");
  expect(mod.DEFAULT_ALLOW_VMS).toEqual([]);
});

// 4. The open-decisions section is needed for every card.
test("a card with no open decisions section gets the missing finding, whatever its number", () => {
  for (const id of ["ABC-5", "ABC-3000"]) {
    const text = `Card ${id}: title\n\n## Goal\n\nx\n`;
    // The card id was once a first argument; passing the text twice keeps the call valid on both shapes.
    const found: string[] = Reflect.apply(openDecisionFindings, undefined, [text, text]);
    expect(found.some((line) => line.includes('missing "## Open decisions" section'))).toBe(true);
  }
});

// 5. The role files name no staging host and no decision id.
const role = (name: string) => readFileSync(join(REPO_ROOT, "roles", name), "utf8");

test("the verifier role says the card names the API host and the session key", () => {
  const text = role("verifier.md").replace(/\s+/g, " ");
  expect(text).toContain("the API host that the card names");
  expect(text).toContain("session key that the card names");
});

test("neither role file holds a staging host or a decision id", () => {
  for (const name of ["verifier.md", "em.md"]) {
    const text = role(name);
    expect(text).not.toMatch(/\bd-[0-9a-f]{8}\b/);
    expect(text).not.toMatch(/api-staging|staging\.[a-z0-9-]+\.[a-z]{2,}/);
  }
});
