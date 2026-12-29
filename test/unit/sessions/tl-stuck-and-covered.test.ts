/**
 * Two TL rules: act on what a stuck Engineer's pane shows, and look for a covering card before
 * a follow-up goes to the owner. Each rule is one list item and its parts keep their order.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const text = readFileSync(join(REPO_ROOT, "roles", "tl-reference.md"), "utf8");

const STUCK = [
  "quiet",
  "stuck",
  "waiting",
  "hung",
  "`devd pane <session>`",
  "the output file it names",
  "the command it waits for has finished",
  "`devd tell eng:<card>` with the result and the file path",
  "it still runs",
  "wait for the next tell",
  "no running command and no progress",
  '`devd resume eng:<card> --message "go on from the last step in the pane output"`',
  "one such resume per card",
  "a resume for another reason (a wall-time stop, an answered block) neither uses it nor is blocked by it",
  "read the pane again",
  "on a later tell",
  "it still shows no command and no progress",
  "`devd ask owner` once per card",
];

const COVERED = [
  "`devd card list --project <p>`",
  "`devd card show <covering-card-id> --body --project <p>`",
  '`devd followup drop <followup-id> --reason "covered by <covering-card-id>"`',
  "tell the owner nothing",
  "when the step is still needed",
  "`devd tell owner",
];

function item(source: string, start: string): string {
  const items = source.split("\n- ").filter((i) => i.includes(start));
  expect(items.length).toBe(1);
  return items[0] ?? "";
}

/** The first part that is missing or out of order, or undefined when all hold in order. */
function firstBroken(body: string, parts: readonly string[]): string | undefined {
  let at = 0;
  for (const part of parts) {
    const i = body.indexOf(part, at);
    if (i < 0) return part;
    at = i + part.length;
  }
  return undefined;
}

const stuck = (source: string) => item(source, "run `devd pane <session>`");
const covered = (source: string) => item(source, "For each follow-up tell");

describe("the stuck-Engineer rule", () => {
  test("holds every part in order, in one list item", () => {
    expect(firstBroken(stuck(text), STUCK)).toBeUndefined();
  });
});

describe("the follow-up rule", () => {
  test("holds every part in order, in one list item", () => {
    expect(firstBroken(covered(text), COVERED)).toBeUndefined();
  });

  test("uses two distinct placeholders", () => {
    const body = covered(text);
    expect(body).toContain("<followup-id>");
    expect(body).toContain("<covering-card-id>");
    expect(body.slice(0, body.indexOf("Otherwise, when"))).not.toContain("<id>");
  });
});

const MUTATIONS: [string, "stuck" | "covered", (s: string) => string][] = [
  [
    "finished condition",
    "stuck",
    (s) => s.replace("If the command it waits for has finished, run", "Run"),
  ],
  [
    "still-running condition",
    "stuck",
    (s) => s.replace("If it still runs, wait for the next tell.", ""),
  ],
  [
    "repeated no-progress guard",
    "stuck",
    (s) => s.replace("and when it still shows no command and no progress run", "run"),
  ],
  [
    "no-command guard",
    "stuck",
    (s) => s.replace("no running command and no progress since", "since"),
  ],
  ["result and path payload", "stuck", (s) => s.replace(" with the result and the file path", "")],
  ["second pane read", "stuck", (s) => s.replace("read the pane again", "")],
  ["once per card", "stuck", (s) => s.replace("once per card", "")],
  ["budget sentence", "stuck", (s) => s.replace(/; a resume for another reason[^.]*\./, ".")],
  ["--project on card list", "covered", (s) => s.replace("card list --project <p>", "card list")],
  ["--body", "covered", (s) => s.replace(" --body", "")],
  [
    "distinct placeholders",
    "covered",
    (s) => s.replaceAll("<followup-id>", "<id>").replaceAll("<covering-card-id>", "<id>"),
  ],
];

function broken(kind: "stuck" | "covered", source: string): boolean {
  if (kind === "stuck") return firstBroken(stuck(source), STUCK) !== undefined;
  const body = covered(source);
  const clause = body.slice(0, body.indexOf("Otherwise, when"));
  return (
    firstBroken(body, COVERED) !== undefined ||
    !clause.includes("<followup-id>") ||
    !clause.includes("<covering-card-id>")
  );
}

describe("mutated copies of the rules", () => {
  test.each(MUTATIONS)("%s removed fails the assertions", (_name, kind, mutate) => {
    const body = kind === "stuck" ? stuck(text) : covered(text);
    const mutated = text.replace(body, mutate(body));
    expect(mutated).not.toBe(text);
    expect(broken(kind, mutated)).toBe(true);
  });
});
