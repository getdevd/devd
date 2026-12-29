import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { boxOf, EMPTY, SPINNER, WRAPPED_SECOND_TYPED } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function refuse(pane: string, home: string) {
  const mod = await import("../../../src/cli/pane-typing.ts");
  // biome-ignore lint/suspicious/noExplicitAny: only the parts the refusal path reads
  const deps: any = { env: { HOME: home }, clock: new FakeClock(5) };
  // biome-ignore lint/suspicious/noExplicitAny: only `pane` is read before the refusal
  const runner: any = {
    pane: async () => ok(pane),
    activity: async () => ok({ quiet_s: 0, tool_running: true }),
  };
  // biome-ignore lint/suspicious/noExplicitAny: the row is only passed to `refOf`
  const row: any = { session_id: "s", name: "eng:A-1", runtime: "claude", machine: "hq" };
  // biome-ignore lint/suspicious/noExplicitAny: the store is never reached
  const store: any = {};
  const res = await mod.typeIntoRow(deps, store, runner, row, [], [], "devd: new message 1");
  return { res, text: res !== null && "refused" in res ? mod.refusalText(res) : "" };
}

test("a draft on the second line of a wrapped suggestion is refused as a draft", async () => {
  const { res } = await refuse(WRAPPED_SECOND_TYPED, tempDir());
  expect(res).toMatchObject({ refused: "prompt holds a draft" });
});

test("a foreground spinner is refused even when its input box is empty", async () => {
  const { res } = await refuse(SPINNER, tempDir());
  expect(res).toMatchObject({ refused: "pane shows no empty prompt" });
});

test("two refused sends store two files, each with its own capture and named in its text", async () => {
  const home = tempDir();
  const a = await refuse(WRAPPED_SECOND_TYPED, home);
  const b = await refuse("no box here\nat all", home);
  const pathOf = (r: typeof a) =>
    r.res !== null && "capture" in r.res ? r.res.capture : undefined;
  const [fa, fb] = [pathOf(a), pathOf(b)];
  expect(fa).toBeDefined();
  expect(fb).toBeDefined();
  expect(fa).not.toBe(fb);
  expect(readdirSync(`${home}/.devd/pane-captures`).length).toBe(2);
  expect(existsSync(fa ?? "")).toBe(true);
  expect(readFileSync(fa ?? "", "utf8")).toBe(WRAPPED_SECOND_TYPED);
  expect(readFileSync(fb ?? "", "utf8")).toBe("no box here\nat all");
  expect(a.text).toContain(fa ?? "?");
  expect(b.text).toContain(fb ?? "?");
  expect(a.text).not.toContain(fb ?? "?");
});

test.each([
  { authorized: true, edited: false, sent: true },
  { authorized: false, edited: false, sent: false },
  { authorized: true, edited: true, sent: false },
])("staged retry checks provenance and rechecks the pane before Enter (%j)", async (scenario) => {
  const { typeIntoRow } = await import("../../../src/cli/pane-typing.ts");
  const pointer = "devd: new message 1";
  let captures = 0;
  const keys: unknown[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: only the retry path's dependencies
  const deps: any = { env: { HOME: tempDir() }, clock: new FakeClock(5) };
  // biome-ignore lint/suspicious/noExplicitAny: no real session is started
  const row: any = {
    session_id: "s",
    name: "eng:A-1",
    runtime: "claude",
    machine: "hq",
    status: "running",
    stopping_since: null,
  };
  // biome-ignore lint/suspicious/noExplicitAny: only session lookup is needed
  const store: any = { getSession: () => row, setFirstPrompt: () => {} };
  // biome-ignore lint/suspicious/noExplicitAny: only pane capture and keys are needed
  const runner: any = {
    pane: async () => {
      captures++;
      if (keys.length > 0) return ok(EMPTY);
      return ok(boxOf(scenario.edited && captures > 1 ? "operator draft" : pointer));
    },
    sendKeys: async (_ref: unknown, key: unknown) => {
      keys.push(key);
      return ok(undefined);
    },
  };
  let submissions = 0;
  const result = await typeIntoRow(
    deps,
    store,
    runner,
    row,
    [],
    [],
    pointer,
    () => {
      submissions++;
    },
    scenario.authorized
      ? {
          text: pointer,
          onSubmitted: () => {
            submissions++;
          },
        }
      : undefined,
  );
  expect(keys).toEqual(scenario.sent ? ["Enter"] : []);
  expect(submissions).toBe(scenario.sent ? 1 : 0);
  expect(result === null).toBe(scenario.sent);
});
