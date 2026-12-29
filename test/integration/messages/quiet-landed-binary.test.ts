/** The compiled devd: a tick sends a landed notice, and the route table stores it as read. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { exec } from "../../helpers/cli.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv } from "../../helpers/env.ts";
import { gateBinary } from "../../helpers/gate-binary.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "b".repeat(40);
const NOTICE = "devd tick: A-1 landed at bbbbbbbbbbbb and is finished.";
const Row = z.strictObject({
  to_addr: z.string(),
  acked_at: z.number().nullable(),
  message_kind: z.string().nullable(),
  quiet: z.number().nullable(),
  urgency: z.string(),
  text: z.string(),
});

/** A temporary home: a file tracker with a landed card, an EM session row and  */
function landedHome(projects?: readonly string[], owner = false): string {
  const root = tempDir("quiet-landed-");
  const home = join(root, "devd-home");
  mkdirSync(join(home, "repo"), { recursive: true });
  const json = join(home, "tracker.json");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: pinnedHq(4) },
      ...(projects === undefined ? {} : { em: { projects } }),
      connections: {
        f: {
          kind: "file",
          file: json,
          states: {
            ready: "Ready",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: {
        p: { repo: join(home, "repo"), connection: "f", teams: ["A"], owns: { teams: ["A"] } },
      },
    }),
  );
  writeFileSync(
    json,
    JSON.stringify({
      states: [
        { id: "s4", name: "Ready", type: "unstarted" },
        { id: "s3", name: "In Progress", type: "started" },
        { id: "s5", name: "In Review", type: "started" },
        { id: "s6", name: "Done", type: "completed" },
      ],
      projects: [{ id: "pp", name: "p" }],
      cards: [{ id: "A-1", title: "t", state: "In Review", project: "p" }],
    }),
  );
  const opened = Store.open(join(home, "devd.db"), realClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const s = opened.value;
  s.insertSession({
    session_id: "em-1",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "local",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: realClock.now(),
    secret_hash: hashSessionSecret("sec"),
  });
  if (owner)
    s.insertSession({
      session_id: "tl-1",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: realClock.now(),
      secret_hash: hashSessionSecret("sec"),
    });
  s.appendEvent("card.landed", { card: "A-1", connection: "f" });
  s.recordLanding(CardId.parse("A-1"), COMMIT);
  s.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  s.close();
  return home;
}

async function devd(home: string, args: string[], role: "em" | "tl" | null, limitMs: number) {
  const env = childEnv(join(home, ".."), {
    DEVD_HOME: home,
    ...(role ? { DEVD_SESSION_ID: `${role}-1`, DEVD_SESSION_SECRET: "sec", DEVD_ROLE: role } : {}),
  });
  return await exec({
    cmd: gateBinary(process.env),
    args,
    cwd: home,
    purpose: "test compiled quiet landed notice",
    // hygiene-allow real-deadline: a kill limit for a child that exits after reporting; no assertion waits for it.
    timeoutMs: limitMs,
    env,
  });
}

function rows(home: string) {
  const db = new Database(join(home, "devd.db"), { readonly: true });
  try {
    return z
      .array(Row)
      .parse(
        db
          .query(
            "SELECT to_addr, acked_at, message_kind, quiet, urgency, text FROM messages ORDER BY id",
          )
          .all(),
      );
  } finally {
    db.close();
  }
}

// Whole test: 5 s setup + two 15 s tick limits + four 5 s CLI limits = 55 s; the manifest adds 5 s.
test("compiled tick: the landed notice is a record: read and quiet, whoever it goes to", async () => {
  const quiet = landedHome();
  const tick = await devd(quiet, ["tick"], null, 15_000);
  console.log(`binary ${gateBinary(process.env)} home ${quiet}\n${tick.stdout}${tick.stderr}`);
  expect(tick.exitCode).toBe(0);
  const inbox = await devd(quiet, ["inbox"], "em", 5_000);
  expect(inbox).toMatchObject({ exitCode: 0, stderr: "" });
  expect(inbox.stdout.trim()).toBe("no messages");
  const listed = await devd(quiet, ["messages", "em"], "em", 5_000);
  expect(listed.stdout).toContain(`owner -> em [acked]  ${NOTICE}`);
  const [row, ...more] = rows(quiet);
  expect(more).toEqual([]);
  expect(row).toMatchObject({
    to_addr: "em",
    message_kind: "card-landed",
    quiet: 1,
    text: NOTICE,
  });
  expect(row?.acked_at).not.toBeNull();

  // These isolated routing cases run in parallel within the same tick and inbox limits.
  const cases = [
    { projects: ["other"], owner: false, recipient: null },
    { projects: ["p"], owner: true, recipient: "tl:p" },
    { projects: ["p"], owner: false, recipient: "em" },
    { projects: undefined, owner: false, recipient: "em" },
  ];
  const results = await Promise.all(
    cases.map(async ({ projects, owner }) => {
      const home = landedHome(projects, owner);
      expect((await devd(home, ["tick"], null, 15_000)).exitCode).toBe(0);
      const notices = rows(home).filter((row) => row.message_kind === "card-landed");
      const [manager, lead] = await Promise.all([
        devd(home, ["inbox"], "em", 5_000),
        owner ? devd(home, ["inbox"], "tl", 5_000) : undefined,
      ]);
      expect(manager.exitCode).toBe(0);
      if (lead) expect(lead.exitCode).toBe(0);
      return { manager, lead, notices };
    }),
  );
  for (const [i, { manager, lead, notices }] of results.entries()) {
    const recipient = cases[i]?.recipient;
    expect(manager.stdout.trim()).toBe("no messages");
    if (lead) expect(lead.stdout.trim()).toBe("no messages");
    expect(notices).toEqual(
      recipient === null
        ? []
        : [
            expect.objectContaining({
              to_addr: recipient,
              quiet: 1,
              text: NOTICE,
            }),
          ],
    );
  }
}, 60_000);
