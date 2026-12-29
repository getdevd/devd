/**
 * The program that DEVD_TEST_BINARY names runs `card propose` as an Engineer session and `card
 * reject` as the owner, on a disposable devd home with the file tracker. The message that ends the
 * proposal has the ask of the proposal as `reply_to`, so the wait on that ask ends.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Two children run in turn; their deadlines sum to less than the 5 s budget of the file.
const CHILD_MS = 2_000;
setDefaultTimeout(5_000);
const OLD = "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n";
const NEW = "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: b\n";

test("the end of a proposal answers the ask of the proposal", async () => {
  const binary = await buildHostBinary();
  const home = tempDir("proposal-end-reply-");
  mkdirSync(join(home, ".devd"));
  const trackerFile = join(home, "tracker.json");
  writeFileSync(
    trackerFile,
    JSON.stringify({
      id_prefix: "T",
      states: [
        { id: "r", name: "Ready", type: "unstarted" },
        { id: "d", name: "Doing", type: "started" },
        { id: "v", name: "Review", type: "started" },
        { id: "x", name: "Done", type: "completed" },
      ],
      cards: [{ id: "T-1", title: "card one", state: "Doing", description: OLD }],
    }),
  );
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        f: {
          kind: "file",
          file: trackerFile,
          states: { ready: "Ready", in_progress: "Doing", in_review: "Review", done: "Done" },
        },
      },
      projects: {
        p: { repo: join(home, "repo"), connection: "f", teams: ["T"], owns: { teams: ["T"] } },
      },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: "eng-1",
    name: "eng:T-1",
    role: "engineer",
    card_id: "T-1",
    project: "p",
    machine: "m",
    runtime: "claude",
    handle: "eng-1",
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("sec"),
  });
  opened.value.close();
  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, NEW);

  const devd = async (extra: Record<string, string>, ...args: string[]) => {
    const res = await exec({
      cmd: binary,
      args,
      purpose: `test: devd ${args.slice(0, 2).join(" ")}`,
      timeoutMs: CHILD_MS,
      cwd: home,
      env: childEnv(home, extra),
    });
    if (res.timedOut) throw new Error(`child hung: devd ${args.join(" ")}`);
    return res;
  };
  const engineer = {
    DEVD_SESSION_ID: "eng-1",
    DEVD_SESSION_SECRET: "sec",
    DEVD_PROJECT: "p",
    DEVD_ROLE: "engineer",
  };

  const proposed = await devd(
    engineer,
    "card",
    "propose",
    "T-1",
    "--body-file",
    bodyFile,
    "--reason",
    "C1 cannot hold",
    "--project",
    "p",
  );
  expect({ code: proposed.exitCode, err: proposed.stderr }).toEqual({ code: 0, err: "" });
  const proposal = /proposal (\d+)/.exec(proposed.stdout)?.[1];
  const ask = /ask (\d+)/.exec(proposed.stdout)?.[1];
  expect(proposal).toBeDefined();
  expect(ask).toBeDefined();

  const rejected = await devd({}, "card", "reject", String(proposal), "--reason", "keep the text");
  expect({ code: rejected.exitCode, err: rejected.stderr }).toEqual({ code: 0, err: "" });

  const reread = Store.open(dbPath, new FakeClock(2_000));
  if (!reread.ok) throw new Error(reread.error.kind);
  const end = reread.value.answersTo(Number(ask));
  reread.value.close();
  expect(end.map((m) => [m.message_kind, m.to_addr, m.reply_to])).toEqual([
    ["card-proposal-rejected", "eng:T-1", Number(ask)],
  ]);
});
