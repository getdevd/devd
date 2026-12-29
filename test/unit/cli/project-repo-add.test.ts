/** `devd project repo add`: the checks, the no-op, the audit event, the roles, the schema guard. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);
const SID = "66666666-6666-4666-8666-666666666666";

function checkout(): string {
  const dir = tempDir();
  mkdirSync(join(dir, ".git"));
  return dir;
}

function world(role: "em" | "engineer" = "em", project: object = {}) {
  const main = checkout();
  const home = homeWith({ projects: { devd: { repo: main, ...project } } });
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "locks"));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: SID,
    name: "s",
    role,
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  opened.value.setSessionSecretHash(SID, hashSessionSecret("s"));
  opened.value.close();
  return { home, dir, file: join(dir, "config.json"), main };
}
type World = ReturnType<typeof world>;

const env = { DEVD_SESSION_ID: SID, DEVD_SESSION_SECRET: "s" };
const add = (w: World, args: string[], e: Record<string, string> = env) =>
  run(["project", "repo", "add", ...args], { home: w.home, clock, env: e });
const events = (w: World) => {
  const s = Store.open(join(w.dir, "devd.db"), clock);
  if (!s.ok) throw new Error("store");
  try {
    return s.value.eventsOfKind("config.repo-added");
  } finally {
    s.value.close();
  }
};
const text = (w: World) => readFileSync(w.file, "utf8");

test("creates the repos map with the one key", async () => {
  const w = world();
  const path = checkout();
  const r = await add(w, ["devd", "alpha", path]);
  expect(r.code).toBe(0);
  expect(JSON.parse(text(w)).projects.devd.repos).toEqual({ alpha: { path } });
});

test("each bad request is refused naming the check and leaves the file as it was", async () => {
  const w = world();
  const before = text(w);
  const bare = tempDir();
  const cases: [string[], string][] = [
    [["devd", "k", "relative/dir"], "not absolute"],
    [["devd", "k", join(bare, "missing")], "does not exist"],
    [["devd", "k", bare], "not a git checkout"],
    [["devd", "k", w.main], "already the repo of devd"],
    [["devd", "a b", checkout()], "key"],
    [["nope", "k", checkout()], "no project named"],
  ];
  for (const [args, why] of cases) {
    const r = await add(w, args);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(why);
    expect(text(w)).toBe(before);
  }
  expect(events(w)).toHaveLength(0);
});

test("the same key and path is a no-op; another path for the key is refused", async () => {
  const w = world();
  const path = checkout();
  await add(w, ["devd", "alpha", path]);
  const after = text(w);
  const again = await add(w, ["devd", "alpha", path]);
  expect(again.code).toBe(0);
  expect(again.out).toContain("unchanged");
  expect(events(w)).toHaveLength(1);
  const other = await add(w, ["devd", "alpha", checkout()]);
  expect(other.code).not.toBe(0);
  expect(other.err).toContain("different path");
  expect(text(w)).toBe(after);
  expect(events(w)).toHaveLength(1);
});

test("a write adds one event; a dry run adds none and writes nothing", async () => {
  const w = world();
  const before = text(w);
  const path = checkout();
  const dry = await add(w, ["devd", "alpha", path, "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(text(w)).toBe(before);
  expect(events(w)).toHaveLength(0);
  await add(w, ["devd", "alpha", path, "--reason", "register alpha"]);
  const [e] = events(w);
  expect(events(w)).toHaveLength(1);
  expect(e?.data).toEqual({
    project: "devd",
    key: "alpha",
    path,
    session: SID,
    reason: "register alpha",
  });
});

test("an Engineer session may dry-run but not write", async () => {
  const w = world("engineer");
  const before = text(w);
  const path = checkout();
  expect((await add(w, ["devd", "alpha", path, "--dry-run"])).code).toBe(0);
  const r = await add(w, ["devd", "alpha", path]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("Engineer");
  expect(text(w)).toBe(before);
  expect(events(w)).toHaveLength(0);
});

test("a path used by another key is refused", async () => {
  const w = world();
  const path = checkout();
  await add(w, ["devd", "one", path]);
  const after = text(w);
  const r = await add(w, ["devd", "two", path]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("already the repo key one");
  expect(text(w)).toBe(after);
  expect(events(w)).toHaveLength(1);
});

test("an edit the schema rejects leaves the file and the events alone", async () => {
  const w = world();
  // The key of another project's repo with a different path breaks the config check.
  const other = checkout();
  const home = homeWith({ projects: { devd: { repo: w.main }, alpha: { repo: other } } });
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "locks"));
  const x = { ...w, home, dir, file: join(dir, "config.json") };
  const s = Store.open(join(dir, "devd.db"), clock);
  if (!s.ok) throw new Error("store");
  s.value.close();
  const before = text(x);
  const r = await add(x, ["devd", "alpha", checkout()], {});
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("schema");
  expect(text(x)).toBe(before);
  expect(events(x)).toHaveLength(0);
});

test("keys named like object properties are ordinary keys", async () => {
  const w = world();
  await add(w, ["devd", "one", checkout()]);
  for (const key of ["constructor", "toString"]) {
    const path = checkout();
    expect((await add(w, ["devd", key, path])).code).toBe(0);
    expect(JSON.parse(text(w)).projects.devd.repos[key]).toEqual({ path });
  }
  expect((await add(w, ["constructor", "k", checkout()])).err).toContain("no project named");
});
