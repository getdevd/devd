import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { landedHeadsOf } from "../../../src/sessions/relocate.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const config: Config = {
  projects: {
    p: {
      repo: "/r/main",
      repos: { web: { path: "/r/web" }, api: { path: "/r/api" } },
    },
  },
};

function rig(repoKey: string) {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const id = "00000000-0000-4000-8000-0000000000c1";
  insertOpen(store, {
    session_id: id,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: "h",
    cwd: "/w/A-1",
    status: "running",
    started_at: 1,
    repo_key: repoKey,
  });
  const row = store.getSession(id);
  if (row === null) throw new Error("row");
  return { store, row };
}

test("only the head pushed from the session's own repository, with a landing after it", () => {
  const { store, row } = rig("web");
  store.appendEvent("ship.pushed", { card: "A-1", commit: A, branch: "b", repo: "/r/web" });
  store.appendEvent("ship.pushed", { card: "A-1", commit: B, branch: "b", repo: "/r/api" });
  expect(landedHeadsOf(store, config, row)).toEqual([]);
  store.appendEvent("card.landed", { card: "A-1", seq: 1, commit: A, repos: [] });
  expect(landedHeadsOf(store, config, row)).toEqual([A]);
  expect(landedHeadsOf(store, config, { ...row, repo_key: "api" })).toEqual([B]);
});

test("a push after the newest landing is not landed", () => {
  const { store, row } = rig("web");
  store.appendEvent("ship.pushed", { card: "A-1", commit: A, branch: "b", repo: "/r/web" });
  store.appendEvent("card.landed", { card: "A-1", seq: 1, commit: A, repos: [] });
  store.appendEvent("ship.pushed", { card: "A-1", commit: B, branch: "b", repo: "/r/web" });
  expect(landedHeadsOf(store, config, row)).toEqual([]);
});
