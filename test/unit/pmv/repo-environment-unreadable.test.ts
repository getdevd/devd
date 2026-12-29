import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { noEnvironmentNow, repoEnvironment } from "../../../src/pmv/landed-env.ts";
import { adoptLandedCards } from "../../../src/tick/adopt-landed.ts";
import { finishLanded } from "../../../src/tick/done.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const COMMIT = "a".repeat(40);
const folders: string[] = [];

afterEach(() => {
  // The temp folders are removed by the helper: make them readable again first.
  for (const f of folders.splice(0)) chmodSync(f, 0o755);
});

/** A repo whose config folder cannot be entered, so its file cannot be read. */
function repoWithClosedFolder(): string {
  const repo = tempDir();
  const devd = join(repo, ".devd");
  mkdirSync(devd);
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  chmodSync(devd, 0o000);
  folders.push(devd);
  return repo;
}

const asRoot = process.getuid?.() === 0;

describe("repoEnvironment", () => {
  test.skipIf(asRoot)("a config that cannot be read is an error, not no environment", () => {
    const repo = repoWithClosedFolder();
    expect(repoEnvironment(repo).ok).toBe(false);
  });

  test("a readable config with no environment is no environment", () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
    );
    expect(repoEnvironment(repo)).toEqual({ ok: true, value: undefined });
  });

  test("a missing config file is no environment", () => {
    const repo = tempDir();
    expect(repoEnvironment(repo)).toEqual({ ok: true, value: undefined });
  });

  test.skipIf(asRoot)("noEnvironmentNow is false", () => {
    const repo = repoWithClosedFolder();
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const card = CardId.parse("A-1");
    store.recordMerge({ card_id: card, repo, merge_time: 1, card_class: "1-3" });
    store.recordLanding(card, COMMIT);
    expect(noEnvironmentNow({}, store, "A-1")).toBe(false);
  });

  test("noEnvironmentNow is true for a readable config with no environment", () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
    );
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const card = CardId.parse("A-1");
    store.recordMerge({ card_id: card, repo, merge_time: 1, card_class: "1-3" });
    store.recordLanding(card, COMMIT);
    expect(noEnvironmentNow({}, store, "A-1")).toBe(true);
  });

  test.skipIf(asRoot)("the tick accepts nothing while the config cannot be read", async () => {
    const w = world("no commit here", null);
    const dir = w.ctx.env.HOME ?? "";
    const keyFile = join(dir, "linear.key");
    writeFileSync(keyFile, "key\n");
    Object.assign(w.ctx.config, { linear: { key_file: keyFile } });
    const fake = new FakeTracker([
      { id: "s-todo", name: "Todo" },
      { id: "s-review", name: "In Review" },
      { id: "s-done", name: "Done", type: "completed" },
    ]);
    fake.put("A-1", "In Review", "T", "## Goal\n\nx\n");
    Object.assign(w.ctx, { tracker: fakeFactory({ c: fake }).factory });
    w.store.saveCardText({
      card_id: "A-1",
      connection: "c",
      title: "T",
      description: "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n",
      saved_at: 2,
    });
    w.engineer();
    const head = "e".repeat(40);
    w.store.appendEvent("ship.checks-read", {
      card: "A-1",
      head,
      rule: "all-runs",
      outcome: "merge",
      results: [],
    });
    w.store.appendEvent("ship.merged", {
      card: "A-1",
      head,
      merge_commit: C1,
      no_environment: true,
    });
    w.land(C1);
    const folder = join(w.ctx.config.projects?.p?.repo ?? "", ".devd");
    folders.push(folder);
    chmodSync(folder, 0o000);
    adoptLandedCards(w.ctx);
    await w.run();
    await finishLanded(w.ctx, w.clock, "p");
    expect(w.store.eventsOfKind("card.accepted")).toEqual([]);
    expect(fake.cards.get("A-1")?.state.name).toBe("In Review");
  });
});
