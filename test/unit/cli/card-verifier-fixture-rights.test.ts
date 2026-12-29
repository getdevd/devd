/** Card rights: a TL writes the cards of its own project; a verifier writes only its own Backlog cards. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { trackerId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const BODY =
  "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n\n## No real run\n\nThe store runs as a fake.\n";
const EDIT = `${BODY}\nmore\n`;

type Who = "tl-p" | "eng-p" | "ver-1" | "ver-2";

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = checkoutDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, "k\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "FAKE",
          api_key_env: "DEVD_TEST_LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo, connection: "c" } },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (id: Who, role: "tl" | "engineer", verifier: boolean) =>
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : `eng:${id}`,
      role,
      card_id: role === "engineer" ? `w_${id}` : null,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(`s-${id}`),
      ...(verifier ? { verifier: true } : {}),
    });
  add("tl-p", "tl", false);
  add("eng-p", "engineer", false);
  add("ver-1", "engineer", true);
  add("ver-2", "engineer", true);
  const fake = new FakeTracker([
    { id: "s-back", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
    { id: "s-canc", name: "Canceled", type: "canceled" },
  ]);
  fake.put("FAKE-1", "Backlog", "other card", BODY);
  const { factory } = fakeFactory({ c: fake });
  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, BODY);
  async function cli(who: Who, argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_TEST_LINEAR_KEY: "k",
        DEVD_SESSION_ID: who,
        DEVD_SESSION_SECRET: `s-${who}`,
        DEVD_PROJECT: "p",
        ...(who === "tl-p" ? {} : { DEVD_ROLE: "engineer" }),
      },
      cwd: repo,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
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
    return { code: await main(["card", ...argv], deps), out, err };
  }
  const create = (who: Who) =>
    cli(who, [
      "create",
      "Fixture",
      "--body-file",
      bodyFile,
      "--type",
      "bug",
      "--priority",
      "low",
      "--project",
      "p",
    ]);
  const edit = (who: Who, id: string) => {
    writeFileSync(bodyFile, EDIT);
    return cli(who, ["edit", id, "--body-file", bodyFile, "--project", "p"]);
  };
  const cancel = (who: Who, id: string) => cli(who, ["move", id, "canceled", "--project", "p"]);
  return { create, edit, cancel, fake };
}

test("a verifier creates, edits and cancels the Backlog card it filed, and no other card", async () => {
  const r = rig();
  const made = await r.create("ver-1");
  expect(made.code).toBe(0);
  const id = /\b[A-Z]+-\d+\b/.exec(made.out)?.[0] ?? "";
  expect(id).not.toBe("");
  const ed = await r.edit("ver-1", id);
  expect(ed.code).toBe(0);
  expect(r.fake.descriptions.get(id)).toContain("more");
  // Another verifier session and the seeded card are refused for edit and cancel.
  expect((await r.edit("ver-2", id)).code).not.toBe(0);
  expect((await r.cancel("ver-2", id)).code).not.toBe(0);
  expect((await r.edit("ver-1", "FAKE-1")).code).not.toBe(0);
  expect((await r.cancel("ver-1", "FAKE-1")).code).not.toBe(0);
  expect((await r.cancel("ver-1", id)).code).toBe(0);
  const read = await r.fake.card(trackerId(id));
  expect(read.ok && read.value.state.type).toBe("canceled");
});

test("an Engineer is refused to edit a card; the TL of the project writes", async () => {
  const r = rig();
  expect((await r.edit("eng-p", "FAKE-1")).code).not.toBe(0);
  expect((await r.edit("tl-p", "FAKE-1")).code).toBe(0);
});
