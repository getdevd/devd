import { describe, expect, test } from "bun:test";
import { bareIdCompat } from "../../../src/core/card-namespaces.ts";
import type { Connection } from "../../../src/core/config.ts";
import { keyIn } from "../../../src/trackers/cards.ts";
import { isStrictIdFile, STRICT_ID_PATHS } from "../../strict-ids.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

describe("the strict card-id list", () => {
  test("holds the unit cli and core directories", () => {
    expect(STRICT_ID_PATHS).toContain("test/unit/cli");
    expect(STRICT_ID_PATHS).toContain("test/unit/core");
  });

  test("matches by directory prefix, not by name prefix", () => {
    expect(isStrictIdFile("/r/test/unit/cli/card.test.ts", "/r")).toBe(true);
    expect(isStrictIdFile("test/unit/core/x.test.ts")).toBe(true);
    expect(isStrictIdFile("/r/test/unit/cliff/x.test.ts", "/r")).toBe(false);
    expect(isStrictIdFile("/r/test/unit/tick/x.test.ts", "/r")).toBe(false);
  });

  test("the preload sets the switch from the path of this file", () => {
    // This file is outside every strict prefix, so the preload left bare ids on.
    expect(isStrictIdFile(Bun.main)).toBe(false);
    expect(bareIdCompat()).toBe(true);
  });
});

test("outside every prefix keyIn still returns the bare id", () => {
  expect(keyIn({ connection, name: "one" }, "A-1")).toBe("A-1");
});
