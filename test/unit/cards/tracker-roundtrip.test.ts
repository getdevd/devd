import { describe, expect, test } from "bun:test";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "AGX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

/** What Linear does to plain text: it parses markdown escapes, then writes `\` and `~` escaped. */
const linearStores = (sent: string): string => {
  let fenced = false;
  return sent
    .split("\n")
    .map((line) => {
      if (line.startsWith("```")) fenced = !fenced;
      if (fenced || line.startsWith("```")) return line;
      return line
        .split(/(`[^`]*`)/)
        .map((part, i) =>
          i % 2 === 1 ? part : part.replace(/\\([\\~*_])/g, "$1").replace(/[\\~]/g, "\\$&"),
        )
        .join("");
    })
    .join("\n");
};

const issue = (description: string) => ({
  identifier: "AGX-1",
  title: "T",
  url: "https://linear.test/AGX-1",
  sortOrder: 1,
  priority: 0,
  state: { id: "s", name: "Todo", type: "unstarted" },
  description,
  inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
});

/** A fake tracker: one issue whose description Linear escapes on every write. */
function fakeLinear() {
  let stored = "";
  const send = async (query: string, variables: Record<string, unknown>) => {
    if (query.includes("issueUpdate")) {
      stored = linearStores(String(variables.description));
      return { issueUpdate: { success: true, issue: issue(stored) } };
    }
    return {
      issue: {
        ...issue(stored),
        comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    };
  };
  return { tracker: createLinearTracker(connection, send), stored: () => stored };
}

const TEXTS = [
  "output: ~/.devd/x",
  "path ~/.devd/x, back\\slash, a | pipe",
  "literal \\~ and \\\\ and \\* stay",
  "code `~/x \\ y` and ~/z\n```\n~/fenced \\ block\n```\nafter ~/w",
];

describe("a card text through the tracker", () => {
  for (const text of TEXTS) {
    test(`the description read back equals the stored text: ${JSON.stringify(text)}`, async () => {
      const { tracker } = fakeLinear();
      const id = LinearId.parse("AGX-1");
      const written = await tracker.updateCard(id, { description: text });
      if (!written.ok) throw new Error(JSON.stringify(written.error));
      expect(written.value.description).toBe(text);
      const read = await tracker.card(id);
      if (!read.ok) throw new Error("read failed");
      expect(read.value.description).toBe(text);
    });
  }

  test("the fake tracker really escapes `~`", async () => {
    const { tracker, stored } = fakeLinear();
    await tracker.updateCard(LinearId.parse("AGX-1"), { description: "~/x" });
    expect(stored()).toBe("\\~/x");
  });
});
