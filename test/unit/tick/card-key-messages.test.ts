import { afterAll, beforeAll, expect, test } from "bun:test";
import { type NamespaceConfig, setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { cardLabel } from "../../../src/tick/card-label.ts";

beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

const config: NamespaceConfig = {
  connections: {
    mine: { kind: "linear", workspace: "lower-workspace", team: "MOX", teams: ["MOX"] },
    acmeco: { kind: "linear", workspace: "acme-ai", team: "AGX", teams: ["AGX"] },
    files: { kind: "file" },
  },
  projects: {
    a: { connection: "mine" },
    b: { connection: "acmeco" },
    c: { connection: "files", teams: ["FIL", "AGX"] },
  },
};

test("a team key read by a Linear workspace and a file connection keeps the key", () => {
  expect(cardLabel(config, "acme-ai_AGX-4")).toBe("acme-ai_AGX-4");
});

test("a team key that one namespace reads gives the bare id", () => {
  expect(cardLabel(config, "lower-workspace_MOX-12")).toBe("MOX-12");
});

test("a key of another namespace than the one that reads the team keeps its key", () => {
  expect(cardLabel(config, "other_MOX-12")).toBe("other_MOX-12");
});

test("a value that is not a key stays as it is", () => {
  expect(cardLabel(config, "MOX-12")).toBe("MOX-12");
});
