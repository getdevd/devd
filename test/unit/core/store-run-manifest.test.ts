import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { type RunManifestRow, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const blobKey = (text: string): string => createHash("sha256").update(text).digest("hex");

const FILES = { "engineer.md": "engineer text\n", "autonomy.md": "autonomy text\n" };

function manifest(runId: string, card = "A-1"): RunManifestRow {
  return {
    run_id: runId,
    card_id: card,
    card_title: "Title",
    card_description: "Body",
    acceptance_criteria: "1. x",
    base_sha: "abc",
    model: "m",
    effort: "high",
    first_message: "go",
    devd_version: "1.0.0",
    created_at: 1,
  };
}

function open() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  // A base without the manifest fails here by assertion.
  expect(typeof opened.value.recordRunManifest).toBe("function");
  const raw = new Database(path, { strict: true });
  const count = (table: string): number =>
    z.strictObject({ n: z.number() }).parse(raw.query(`SELECT count(*) AS n FROM ${table}`).get())
      .n;
  return { store: opened.value, raw, count };
}

describe("run manifest readiness", () => {
  test("a manifest whose blobs are present with matching keys is replayable", () => {
    const { store } = open();
    expect(typeof store.recordRunManifest).toBe("function");
    store.recordRunManifest(manifest("r1"), FILES);
    expect(store.isReplayable("r1")).toBe(true);
    expect(store.isCardReplayable("A-1")).toBe(true);
    expect(store.getRunManifest("r1")?.blobs).toEqual({
      "engineer.md": blobKey(FILES["engineer.md"]),
      "autonomy.md": blobKey(FILES["autonomy.md"]),
    });
  });

  test("a manifest with a missing blob is not replayable", () => {
    const { store, raw } = open();
    store.recordRunManifest(manifest("r1"), FILES);
    raw.run("DELETE FROM role_blobs WHERE sha256 = ?", [blobKey(FILES["autonomy.md"])]);
    expect(store.isReplayable("r1")).toBe(false);
  });

  test("a blob whose bytes do not match its key is not replayable", () => {
    const { store, raw } = open();
    store.recordRunManifest(manifest("r1"), FILES);
    raw.run("UPDATE role_blobs SET content = ? WHERE sha256 = ?", [
      Buffer.from("tampered"),
      blobKey(FILES["engineer.md"]),
    ]);
    expect(store.isReplayable("r1")).toBe(false);
  });

  test("a card with no manifest is not replayable", () => {
    const { store } = open();
    expect(store.isCardReplayable("A-1")).toBe(false);
    expect(store.isReplayable("none")).toBe(false);
  });

  test("a manifest write that fails leaves no row", () => {
    const { store, count } = open();
    store.recordRunManifest(manifest("r1"), FILES);
    expect(() => store.recordRunManifest(manifest("r1"), { "x.md": "x" })).toThrow();
    expect(count("run_manifests")).toBe(1);
    expect(count("run_manifest_blobs")).toBe(2);
    expect(store.getRoleBlob(blobKey("x"))).toBeNull();
  });
});

describe("the store prune and run manifests", () => {
  test("deleteSessions keeps a referenced blob and removes an unreferenced one", () => {
    const { store, raw, count } = open();
    expect(typeof store.recordRunManifest).toBe("function");
    store.recordRunManifest(manifest("r1"), FILES);
    raw.run("INSERT INTO role_blobs (sha256, content) VALUES ('orphan', x'00')");
    store.insertSession({
      session_id: "00000000-0000-4000-8000-000000000001",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    raw.run("UPDATE sessions SET status = 'gone'");
    expect(
      store.deleteSessions(
        store.listSessions().map((s) => s.session_id),
        "2999-01-01T00:00:00.000Z",
      ),
    ).toBe(1);
    expect(store.listSessions()).toEqual([]);
    expect(count("role_blobs")).toBe(2);
    expect(store.getRoleBlob("orphan")).toBeNull();
    expect(store.isReplayable("r1")).toBe(true);
  });
});
