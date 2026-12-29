import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type KeyConfig, type KeySource, trackerKey } from "../../../src/trackers/key.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NAME = "DEVD_TEST_LINEAR_KEY";
const WORKER: KeyConfig = { hq: { host: "hq.invalid", user: "nobody", key: "/no-key" } };

/** A home whose poll env file and key file hold different keys, and a reader that records each path. */
function rig() {
  const home = tempDir();
  const keyFile = join(home, "linear.key");
  writeFileSync(join(home, "poll.env"), `OTHER=1\n${NAME}=from-poll\n`);
  writeFileSync(keyFile, "from-key-file\n");
  const reads: string[] = [];
  const readFile = (path: string): string => {
    reads.push(path);
    return readFileSync(path, "utf8");
  };
  return { home, keyFile, reads, readFile };
}

/** An env map that holds `values` and records every lookup of the key name. */
function recordingEnv(values: Record<string, string>) {
  const looked: string[] = [];
  const env = new Proxy(values, {
    get(target, prop) {
      if (prop === NAME) looked.push("get");
      return typeof prop === "string" ? target[prop] : undefined;
    },
    has(target, prop) {
      if (prop === NAME) looked.push("has");
      return prop in target;
    },
  });
  return { env, looked };
}

describe("trackerKey on a worker", () => {
  test("each source is refused before anything is read", () => {
    const t = rig();
    const { env, looked } = recordingEnv({ [NAME]: "from-env", DEVD_ROLE: "tl" });
    const sources: KeySource[] = [
      { kind: "env", env },
      { kind: "env-or-poll", env, home: t.home },
      { kind: "key-file", home: t.home },
      { kind: "poll-only", home: t.home },
    ];
    for (const from of sources) {
      const config: KeyConfig = { ...WORKER, linear: { key_file: t.keyFile } };
      const read = trackerKey(config, NAME, from, t.readFile);
      expect(read).toEqual({ ok: false, error: { kind: "on-worker" } });
    }
    expect(t.reads).toEqual([]);
    expect(looked).toEqual([]);
  });
});

describe("trackerKey on HQ", () => {
  test("env wins for env; the file wins for env-or-poll of a TL", () => {
    const t = rig();
    const env = { [NAME]: "from-env", DEVD_ROLE: "tl" };
    expect(trackerKey({}, NAME, { kind: "env", env }, t.readFile)).toEqual({
      ok: true,
      value: { value: "from-env", from: "env" },
    });
    expect(trackerKey({}, NAME, { kind: "env-or-poll", env, home: t.home }, t.readFile)).toEqual({
      ok: true,
      value: { value: "from-poll", from: "poll" },
    });
    expect(t.reads).toHaveLength(1);
  });

  test("env-or-poll reads the poll env file only for a TL or an EM", () => {
    const t = rig();
    for (const role of ["tl", "em"]) {
      const read = trackerKey(
        {},
        NAME,
        { kind: "env-or-poll", env: { DEVD_ROLE: role }, home: t.home },
        t.readFile,
      );
      expect(read).toEqual({ ok: true, value: { value: "from-poll", from: "poll" } });
    }
    const engineer = trackerKey(
      {},
      NAME,
      { kind: "env-or-poll", env: { DEVD_ROLE: "engineer" }, home: t.home },
      t.readFile,
    );
    expect(engineer).toEqual({ ok: true, value: { value: null, from: null } });
    expect(t.reads).toEqual([join(t.home, "poll.env"), join(t.home, "poll.env")]);
  });

  test("key-file prefers linear.key_file, then the poll env file", () => {
    const t = rig();
    const withFile = trackerKey(
      { linear: { key_file: t.keyFile } },
      NAME,
      { kind: "key-file", home: t.home },
      t.readFile,
    );
    expect(withFile).toEqual({ ok: true, value: { value: "from-key-file", from: "key-file" } });
    const noFile = trackerKey({}, NAME, { kind: "key-file", home: t.home }, t.readFile);
    expect(noFile).toEqual({ ok: true, value: { value: "from-poll", from: "poll" } });
  });

  test("poll-only reads the poll env file whatever env holds, and returns its whole text", () => {
    const t = rig();
    const read = trackerKey({}, NAME, { kind: "poll-only", home: t.home }, t.readFile);
    expect(read).toEqual({
      ok: true,
      value: { value: "from-poll", from: "poll", text: `OTHER=1\n${NAME}=from-poll\n` },
    });
  });
});
