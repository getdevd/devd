/** The role text of a chief of staff that works alone names the commands that list the cards. */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a one-machine install gives its chief of staff a rule for a question about cards", () => {
  const dir = tempDir("cos-card-question-");
  // No machines in the config: one machine, so the chief of staff works alone.
  writeFileSync(join(dir, "config.json"), "{}");
  const file = writeRolePrompt(join(dir, "roles"), "em", undefined, "engineer", true);
  const text = readFileSync(file, "utf8");
  const rule = text.split("\n").find((l) => l.includes("devd card list --backlog")) ?? "";
  expect(rule).toContain("devd card list`");
  expect(rule).toContain("devd card show");
  expect(rule).toContain("its title and its state");
  expect(rule).toMatch(/ Why: [^.]+\.$/);
});
