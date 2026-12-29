import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

function tracker(...ids: string[]) {
  const fake = new FakeTracker([{ id: "s", name: "Parked", type: "backlog" }]);
  for (const id of ids) fake.put(id, "Parked", id, "text");
  return fake;
}

const states = {
  ready: "Queued",
  in_progress: "Doing",
  in_review: "Checking",
  done: "Done",
  backlog: "Parked",
};
const config = {
  connections: {
    one: { kind: "linear", workspace: "w", team: "MOX", api_key_env: "DEVD_TEST_KEY", states },
  },
  projects: { p1: { repo: "/r/o/one", connection: "one" } },
};

function setup(role: "tl") {
  const fake = tracker("MOX-9", "MOX-5");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: "s1",
    name: `${role}:x`,
    role,
    card_id: null,
    project: "p1",
    machine: "m",
    runtime: "claude",
    handle: "s1",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  opened.value.close();
  const { factory } = fakeFactory({ one: fake });
  async function edit(text: string) {
    const body = join(home, "body.md");
    writeFileSync(body, text);
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_TEST_KEY: "sekret",
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "s1",
      },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const argv = ["card", "edit", "MOX-9", "--body-file", body, "--project", "p1"];
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  return { fake, edit };
}

const BODY = (line: string) =>
  `text\n\n${line}\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n`;
const adds = (f: FakeTracker) => f.calls.filter((c) => c.op === "addBlocks");

describe("a card edit that names a dependency", () => {
  test("adds no relation for a TL", async () => {
    const { fake, edit } = setup("tl");
    const r = await edit(BODY("Needs MOX-5"));
    expect(r.code).toBe(0);
    expect(adds(fake)).toHaveLength(0);
  });
});
