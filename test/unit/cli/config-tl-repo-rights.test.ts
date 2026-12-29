/** A TL changes and repairs the repo settings of its own project only; the write is a record. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

function world(projects: object) {
  const clock = new FakeClock(1_800_000_000_000);
  const root = homeWith({ connections: { c: CONN }, projects });
  const home = join(root, ".devd");
  const file = join(home, "config.json");
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const add = (id: string, role: "tl" | "engineer", project: string) =>
    store.insertSession({
      session_id: id,
      name: id,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project,
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(`s-${id}`),
    });
  add("tl-p", "tl", "p");
  add("eng-p", "engineer", "p");
  const set = (who: string, key: string, value: string) =>
    run(["config", "set", key, value], {
      home: root,
      clock,
      env: {
        DEVD_ROLE: who.startsWith("tl") ? "tl" : "engineer",
        DEVD_SESSION_ID: who,
        DEVD_SESSION_SECRET: `s-${who}`,
        DEVD_PROJECT: "p",
      },
    });
  return { store, file, set };
}

const good = tempDir();
const other = tempDir();

test("a TL writes repo and repos of its own project, refused for q and for an Engineer", async () => {
  const w = world({
    p: { repo: tempDir(), connection: "c" },
    q: { repo: tempDir(), connection: "c" },
  });
  const after = w.store.maxMessageId();
  const first = await w.set("tl-p", "projects.p.repo", good);
  expect(first.code).toBe(0);
  const repos = JSON.stringify({ web: { path: other } });
  expect((await w.set("tl-p", "projects.p.repos", repos)).code).toBe(0);
  const loaded = loadConfig(w.file);
  expect(loaded.ok && loaded.value.projects?.p?.repo).toBe(good);
  expect(loaded.ok && loaded.value.projects?.p?.repos).toEqual({ web: { path: other } });

  const before = readFileSync(w.file, "utf8");
  expect((await w.set("tl-p", "projects.q.repo", good)).code).not.toBe(0);
  expect((await w.set("tl-p", "projects.q.repos", repos)).code).not.toBe(0);
  expect((await w.set("eng-p", "projects.p.repo", other)).code).not.toBe(0);
  expect((await w.set("eng-p", "projects.p.repos", repos)).code).not.toBe(0);
  expect(readFileSync(w.file, "utf8")).toBe(before);

  const rows = w.store.messagesSince(after).filter((m) => m.message_kind?.startsWith("config-"));
  expect(rows.map((m) => m.message_kind)).toEqual(["config-recorded", "config-recorded"]);
  expect(rows.every((m) => m.acked_at !== null && m.to_addr === "tl-p")).toBe(true);
  expect(rows.some((m) => ["ops", "em", "owner"].includes(m.to_addr))).toBe(false);
});

test("a TL repairs an invalid repo or repos and writes nothing when the result stays invalid", async () => {
  for (const bad of [
    { p: { repo: 5, connection: "c" } },
    { p: { repo: tempDir(), repos: { web: 5 }, connection: "c" } },
  ]) {
    const w = world(bad);
    expect(loadConfig(w.file).ok).toBe(false);
    const before = readFileSync(w.file, "utf8");
    const key = "repos" in bad.p ? "projects.p.repos" : "projects.p.repo";
    const stillBad = key.endsWith("repos") ? "[1]" : "[1]";
    expect((await w.set("tl-p", key, stillBad)).code).not.toBe(0);
    expect(readFileSync(w.file, "utf8")).toBe(before);
    const fix = key.endsWith("repos") ? JSON.stringify({ web: { path: good } }) : good;
    expect((await w.set("tl-p", key, fix)).code).toBe(0);
    expect(loadConfig(w.file).ok).toBe(true);
  }
});
