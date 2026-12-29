/** The EM role text holds the wait rules. A model cannot be unit tested, so this checks the text. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const lines = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8").split("\n");

test("the EM runs no wait longer than 5 minutes in its own turn", () => {
  expect(lines).toContain(
    "- Keep each wait in your own turn to 5 minutes or less. Why: a long wait blocks messages.",
  );
});

test("a longer wait goes to a background script that wakes the EM every 5 minutes", () => {
  expect(lines).toContain(
    "- Put a longer wait in a background script that checks the state every 5 minutes and sends you a message every 5 minutes while the wait lasts, even when the state is unchanged, and when the wait ends; run your timer audits and owner updates on those wakes. Why: the messages wake you for the audits.",
  );
});

test("the owner gets a one-line status at 10 minutes and every 30 minutes", () => {
  expect(lines).toContain(
    '- When a wait reaches 10 minutes, send the owner a one-line status with `devd tell owner "<status>" --kind owner-finding`, and again every 30 minutes while the wait lasts. Why: a silent long wait looks like a stall.',
  );
});

test("asks are triaged first and never delay an audit or a status line", () => {
  expect(lines).toContain(
    "- At the start of each turn and each wake, triage every open TL ask and every spec-cap or review-cap decision: answer at once the ones you can settle, and record the rest as open with a reason; an ask that needs investigation goes after a timer audit or a status line. Why: a TL waits on each open ask.",
  );
});

test("asking does not stop independent supervision or introduce an answer polling loop", () => {
  expect(lines.join("\n")).not.toContain("then end your turn. The answer comes");
  expect(lines.join("\n")).not.toContain('`devd ask owner "<question>"`, then end your turn');
  expect(lines.join("\n").match(/only the dependent work waits/g)).toHaveLength(1);
  expect(lines.join("\n")).toContain("Never sleep or poll for an answer in the turn");
});

test("assembled TL prompts preserve release approval without stopping independent supervision", () => {
  for (const authority of ["owner", "em"] satisfies ("owner" | "em")[]) {
    const path = writeRolePrompt(tempDir(), "tl", { mode: "ask", authority });
    const prompt = readFileSync(path, "utf8");
    expect(prompt).toContain("Only the release waits; continue independent supervision");
    expect(prompt).toContain("reply_to");
    expect(prompt).not.toContain("Then end your turn.");
    expect(prompt).not.toContain("note the id, and end your turn.");
  }
});
