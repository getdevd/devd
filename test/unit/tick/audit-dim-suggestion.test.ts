/** The audit reports unsent text only for typed text, not for a dim suggested prompt. */

import { describe, expect, test } from "bun:test";
import { ENG, say, triageWorld } from "../../helpers/triage-world.ts";

const FRAME = "─".repeat(40);
const STATUS = "  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage";
const UNSENT = "text is waiting unsent at the prompt";
const SUGGESTION = "run the review for the card";
const box = (input: string) => `work\n${FRAME}\n${input}\n${FRAME}\n${STATUS}\n`;
const dim = `\x1b[0m❯ \x1b[2m${SUGGESTION}\x1b[0m`;
const typed = `\x1b[0m❯ ${SUGGESTION}`;

async function run(pane: string) {
  const w = triageWorld();
  w.session(ENG, "engineer", "A-1");
  w.panes.set(ENG, pane);
  w.answers.push(say("working"));
  await w.settle();
  await w.pass();
  return w;
}

describe("a dim suggestion in the input box", () => {
  test("gives no unsent text finding, and the model does not read it", async () => {
    const w = await run(box(dim));
    expect(w.sent.filter((s) => s.includes(UNSENT))).toEqual([]);
    expect(w.prompts.join("\n")).not.toContain(SUGGESTION);
  });

  test("the same text not dim gives the finding", async () => {
    const w = await run(box(typed));
    expect(w.sent.filter((s) => s.includes(UNSENT))).toHaveLength(1);
    expect(w.prompts).toHaveLength(0);
  });
});
