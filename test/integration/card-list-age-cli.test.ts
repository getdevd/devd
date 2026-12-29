import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../helpers/cli.ts";
import { childEnv, wallSeconds } from "../helpers/env.ts";
import { tempDir } from "../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../src/cli/main.ts");

const DAY = 86_400_000;

test("card list --backlog ends each line in the card's age", async () => {
  const home = tempDir("card-list-age-");
  const trackerFile = join(home, "tracker.json");
  const now = wallSeconds() * 1000;
  const card = (id: string, created_at: number) => ({
    id,
    title: `card ${id}`,
    state: "Backlog",
    created_at,
  });
  writeFileSync(
    trackerFile,
    JSON.stringify({
      id_prefix: "T",
      states: [
        { id: "b", name: "Backlog", type: "backlog" },
        { id: "r", name: "Ready", type: "unstarted" },
        { id: "d", name: "Doing", type: "started" },
        { id: "v", name: "Review", type: "started" },
        { id: "x", name: "Done", type: "completed" },
      ],
      cards: [
        card("T-1", now - 3 * DAY - 1_000),
        card("T-2", now - 7 * DAY - 1_000),
        card("T-3", 0),
      ],
    }),
  );
  mkdirSync(join(home, ".devd"));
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
      projects: { p: { repo: "/r/o/p", connection: "f", teams: ["T"], owns: { teams: ["T"] } } },
    }),
  );
  const res = await exec({
    cmd: process.execPath,
    args: [MAIN, "card", "list", "--backlog", "--project", "p"],
    purpose: "test: devd card list --backlog against a file tracker",
    // hygiene-allow real-deadline: the run ends in about a second; the deadline only cuts a hung child.
    timeoutMs: 20_000,
    cwd: home,
    env: childEnv(home),
  });
  expect({ code: res.exitCode, err: res.stderr }).toEqual({ code: 0, err: "" });
  const out = res.stdout;
  const lines = out.trimEnd().split("\n");
  const ageOf = (id: string) =>
    lines
      .find((l) => l.startsWith(`${id}  `))
      ?.split("  ")
      .at(-1);
  expect([ageOf("T-1"), ageOf("T-2"), ageOf("T-3")]).toEqual(["3d", "7d", "unknown"]);
});
