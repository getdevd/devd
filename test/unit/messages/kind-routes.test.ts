/** The route table: every kind has a handler and one action, and a record is a record everywhere. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";

async function routes() {
  const mod = await import("../../../src/core/message-routes.ts").catch(() => null);
  expect(mod?.KIND_ROUTE).toBeDefined();
  if (mod?.KIND_ROUTE === undefined) throw new Error("no KIND_ROUTE");
  const kinds = await import("../../../src/core/message-kinds.ts");
  const router = await import("../../../src/cli/router.ts");
  return { ...mod, KIND_ROUTE: mod.KIND_ROUTE, kinds, router };
}

const Fixture = z.record(z.string(), z.strictObject({ handler: z.string(), action: z.string() }));
const fixture = Fixture.parse(
  JSON.parse(readFileSync(new URL("../../fixtures/kind-routes.json", import.meta.url), "utf8")),
);

describe("the kind route table", () => {
  test("every kind has one entry, and the table has no entry for another name", async () => {
    const { KIND_ROUTE, kinds } = await routes();
    expect(Object.keys(KIND_ROUTE).sort()).toEqual([...kinds.MESSAGE_KINDS].sort());
  });

  test("handler none, class record and action record go together for every kind", async () => {
    const { KIND_ROUTE, kinds, classOfKind } = await routes();
    for (const kind of kinds.MESSAGE_KINDS) {
      const route = KIND_ROUTE[kind];
      const handlerNone = route.handler === "none";
      expect([kind, classOfKind(kind) === "record"]).toEqual([kind, handlerNone]);
      expect([kind, route.action === "record"]).toEqual([kind, handlerNone]);
    }
  });

  test("the table matches the reviewed fixture entry by entry", async () => {
    const { KIND_ROUTE, kinds } = await routes();
    expect(Object.keys(fixture).sort()).toEqual([...kinds.MESSAGE_KINDS].sort());
    for (const kind of kinds.MESSAGE_KINDS) {
      const { handler, action } = KIND_ROUTE[kind];
      const want: unknown = fixture[kind];
      expect([kind, want]).toEqual([kind, { handler, action }]);
    }
  });

  test("an action names a devd command of the router, or is a question", async () => {
    const { KIND_ROUTE, kinds, router } = await routes();
    for (const kind of kinds.MESSAGE_KINDS) {
      const { action } = KIND_ROUTE[kind];
      if (action === "record") continue;
      const command = /^devd ([a-z][a-z-]*)\b/.exec(action)?.[1];
      const question = action.endsWith("?") && action.split(/\s+/).length >= 4;
      const known = command !== undefined && router.COMMANDS.has(command);
      expect([kind, known || question]).toEqual([kind, true]);
    }
  });

  test("a sender-chosen kind says why, and no other kind does", async () => {
    const { KIND_ROUTE, kinds } = await routes();
    for (const kind of kinds.MESSAGE_KINDS) {
      const route = KIND_ROUTE[kind];
      const reason = "reason" in route ? route.reason : "";
      expect([kind, route.handler === "sender-chosen", reason.length > 0]).toEqual([
        kind,
        route.handler === "sender-chosen",
        route.handler === "sender-chosen",
      ]);
    }
  });

  test("the session kinds are sender-chosen; the engineer exits follow the card", async () => {
    const { KIND_ROUTE, kinds } = await routes();
    for (const name of ["session-ask", "session-tell", "session-answer", "owner-line"])
      expect(KIND_ROUTE[kinds.MessageKind.parse(name)].handler).toBe("sender-chosen");
    expect(KIND_ROUTE["engineer-ended-done"].handler).toBe("none");
    expect(KIND_ROUTE["engineer-ended-other"].handler).toBe("none");
    expect(KIND_ROUTE["engineer-ended-blocked"].handler).toBe("lead");
  });
});
