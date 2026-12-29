import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");
const CRITERIA = "\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const FAILURE = "# fix\n\nClass of failure: a check runs too late\n";
const VALID = `${FAILURE}\n## Symptom\n\nquery: \`SELECT COUNT(*) FROM events WHERE at > $now - 1000\`\ntoday: 3\n${CRITERIA}`;
const INVALID = `${FAILURE}${CRITERIA}`;

function scratch() {
  const home = tempDir("card-symptom-");
  const trackerFile = join(home, "tracker.json");
  const state = (id: string, name: string, type: string) => ({ id, name, type });
  writeFileSync(
    trackerFile,
    JSON.stringify({
      id_prefix: "T",
      projects: [{ id: "pid", name: "p" }],
      states: [
        state("b", "Backlog", "backlog"),
        state("r", "Ready", "unstarted"),
        state("d", "Doing", "started"),
        state("v", "Review", "started"),
        state("x", "Done", "completed"),
      ],
      cards: [{ id: "T-1", title: "old", state: "Backlog", description: "old text" }],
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
  const devd = (...args: string[]) =>
    exec({
      cmd: process.execPath,
      args: [MAIN, ...args, "--project", "p"],
      purpose: "test: devd card symptom refusal against a file tracker",
      // hygiene-allow real-deadline: each run ends in about a second; the deadline only cuts a hung child.
      timeoutMs: 10_000,
      cwd: home,
      env: childEnv(home),
    });
  const body = (name: string, text: string) => {
    const path = join(home, name);
    writeFileSync(path, text);
    return path;
  };
  return { devd, body };
}

test("create and edit refuse a Class of failure line with no valid Symptom, and store a valid one", async () => {
  const { devd, body } = scratch();
  const create = (path: string) =>
    devd("card", "create", "new card", "--body-file", path, "--type", "bug", "--priority", "low");
  const before = (await devd("card", "list", "--backlog")).stdout;

  const bad = await create(body("bad.md", INVALID));
  expect(bad.exitCode).not.toBe(0);
  expect(bad.stderr).toContain("## Symptom");
  expect(bad.stderr).toContain("query:");
  expect((await devd("card", "list", "--backlog")).stdout).toBe(before);

  const badEdit = await devd("card", "edit", "T-1", "--body-file", body("bad2.md", INVALID));
  expect(badEdit.exitCode).not.toBe(0);
  expect(badEdit.stderr).toContain("## Symptom");
  const kept = await devd("card", "show", "T-1", "--body");
  expect(kept.stdout).toContain("old text");

  const made = await create(body("ok.md", VALID));
  expect({ code: made.exitCode, err: made.stderr }).toEqual({ code: 0, err: "" });
  const after = (await devd("card", "list", "--backlog")).stdout;
  expect(after).not.toBe(before);
  const newId = /\bT-\d+\b/.exec(made.stdout)?.[0] ?? "";
  expect(newId).not.toBe("");
  const created = await devd("card", "show", newId, "--body", "--json");
  expect(JSON.parse(created.stdout).description.trim()).toBe(VALID.trim());

  const edited = await devd("card", "edit", "T-1", "--body-file", body("ok2.md", VALID));
  expect({ code: edited.exitCode, err: edited.stderr }).toEqual({ code: 0, err: "" });
  const shown = await devd("card", "show", "T-1", "--body", "--json");
  expect(JSON.parse(shown.stdout).description.trim()).toBe(VALID.trim());
}, 130_000);
