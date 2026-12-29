import { expect, test } from "bun:test";
import { bareIdCompat } from "../../../src/core/card-namespaces.ts";
import type { Connection } from "../../../src/core/config.ts";
import { keyIn } from "../../../src/trackers/cards.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

test("a file under a strict prefix has card keys: keyIn returns the full key", () => {
  expect(bareIdCompat()).toBe(false);
  expect(keyIn({ connection, name: "one" }, "A-1")).toBe("w_A-1");
});
