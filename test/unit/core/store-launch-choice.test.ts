import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, Store } from "../../../src/core/store.ts";
import { refOf } from "../../../src/sessions/ref.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The version before the one that adds the launch choice columns. */
const BEFORE = 86;

test("an old store migrates, keeps its rows, and old rows have no tools or model", () => {
  const path = join(tempDir(), "devd.db");
  const db = new Database(path, { create: true, strict: true });
  for (const m of MIGRATIONS.filter((m) => m.version <= BEFORE)) {
    db.run(m.sql);
    m.after?.(db, 1);
  }
  db.run(`PRAGMA user_version = ${BEFORE}`);
  for (const [id, name, role, card] of [
    ["s1", "eng:A-1", "engineer", "'A-1'"],
    ["s2", "tl:p1", "tl", "NULL"],
  ])
    db.run(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at) VALUES ('${id}', '${name}', '${role}', ${card}, 'p1', 'hq',
        'claude', 'h', '/w', 'running', 1)`,
    );
  db.close();
  const store = Store.open(path, new FakeClock(5_000));
  if (!store.ok) throw new Error(store.error.kind);
  expect(store.value.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
  for (const id of ["s1", "s2"]) {
    const row = store.value.getSession(id);
    expect(row?.session_id).toBe(id);
    expect(row?.extra_tools).toBeUndefined();
    expect(row?.launch_model).toBeUndefined();
    expect(row?.launch_runner).toBeUndefined();
    expect(row?.launch_provider).toBeUndefined();
    expect(row?.native_session_id).toBeUndefined();
  }
  store.value.insertSession({
    session_id: "s3",
    name: "eng:A-2",
    role: "engineer",
    card_id: "A-2",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 2,
    extra_tools: ["Artifact"],
    launch_model: "m2",
  });
  expect(store.value.getSession("s3")).toMatchObject({
    extra_tools: ["Artifact"],
    launch_model: "m2",
  });
  store.value.close();
});

test("Codex native identity binds once to the current attempt and survives reopening", () => {
  const path = join(tempDir(), "devd.db");
  const clock = new FakeClock(5_000);
  const before = Store.open(path, clock);
  if (!before.ok) throw new Error(before.error.kind);
  const store = before.value;
  const firstHash = "a".repeat(64);
  const activeHash = "b".repeat(64);
  const native = "01a22261-6a1d-7831-bab3-018e88e3c803";
  const other = "01a22263-4d11-75e2-9055-773e51148c38";
  const initial: Parameters<Store["insertSession"]>[0] = {
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "worker",
    runtime: "remote",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
    launch_runner: "codex",
    launch_provider: "openai",
    launch_model: "gpt-6.1-sol",
    secret_hash: firstHash,
  };
  expect(typeof store.bindNativeSession).toBe("function");
  store.insertSession(initial);
  store.insertSession({ ...initial, session_id: "pending", name: "eng:A-2", runtime: "pending" });
  expect(store.bindNativeSession("pending", other, firstHash, true)).toBe(false);
  store.setSessionSecretHash("s1", activeHash);
  expect(store.bindNativeSession("s1", other, firstHash)).toBe(false);
  expect(store.bindNativeSession("s1", native, activeHash)).toBe(true);
  expect(store.bindNativeSession("s1", native, activeHash)).toBe(true);
  expect(store.bindNativeSession("s1", other, activeHash)).toBe(false);
  expect(store.codexStartConfirmed("s1", native, activeHash)).toBe(false);
  expect(store.bindNativeSession("s1", native, activeHash, true)).toBe(true);
  expect(store.codexStartConfirmed("s1", native, activeHash)).toBe(true);
  const resumeHash = "c".repeat(64);
  store.setSessionSecretHash("s1", resumeHash);
  expect(store.codexStartConfirmed("s1", native, activeHash)).toBe(false);
  expect(store.bindNativeSession("s1", native, activeHash, true)).toBe(false);
  expect(store.bindNativeSession("s1", other, resumeHash, true)).toBe(false);
  expect(store.bindNativeSession("s1", native, resumeHash)).toBe(true);
  expect(store.codexStartConfirmed("s1", native, resumeHash)).toBe(false);
  expect(store.bindNativeSession("s1", native, resumeHash, true)).toBe(true);
  expect(store.codexStartConfirmed("s1", native, resumeHash)).toBe(true);
  store.close();
  const after = Store.open(path, clock);
  if (!after.ok) throw new Error(after.error.kind);
  const row = after.value.getSession("s1");
  if (row === null) throw new Error("missing session");
  expect(row).toMatchObject({
    launch_runner: "codex",
    launch_provider: "openai",
    launch_model: "gpt-6.1-sol",
  });
  expect(refOf(row)).toMatchObject({ sessionId: "s1", nativeSessionId: native, runtime: "remote" });
  after.value.close();
});

test("setLaunchChoice replaces both columns; an absent field reads back as none", () => {
  const store = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!store.ok) throw new Error(store.error.kind);
  const s = store.value;
  s.insertSession({
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "gone",
    started_at: 1,
    extra_tools: ["Artifact"],
  });
  s.setLaunchChoice("s1", { extra_tools: ["Artifact", "WebSearch"], launch_model: "m2" });
  expect(s.getSession("s1")).toMatchObject({
    extra_tools: ["Artifact", "WebSearch"],
    launch_model: "m2",
  });
  s.setLaunchChoice("s1", { launch_model: "m3" });
  expect(s.getSession("s1")?.extra_tools).toBeUndefined();
  expect(s.getSession("s1")?.launch_model).toBe("m3");
  s.close();
});
