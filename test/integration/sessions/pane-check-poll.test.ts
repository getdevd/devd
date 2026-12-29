import { expect, test } from "bun:test";
import { join } from "node:path";
import { ok } from "../../../src/core/result.ts";
import { engineerRepo, ID1, ID2 } from "../../helpers/engineer-repo.ts";

const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const IDLE = 2 * 60_000;
const verdicts = (...items: [string, string, string][]) => ({
  verdicts: items.map(([id, state, reason]) => ({ id, state, reason })),
});

test("poll uses tick triage for idle panes, caches answers and observes its daily cap", async () => {
  const t = await engineerRepo();
  expect((await t.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
  await t.spawn("A-1");
  await t.runner.drain();
  t.runner.paneReading = { quiet_s: 600, tool_running: false };
  const configPath = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(await Bun.file(configPath).text());
  await Bun.write(
    configPath,
    JSON.stringify({ ...config, tick: { triage: { model: "test-model", daily_cap: 2 } } }),
  );
  const pane = (id: string, text: string) => t.runner.panes.set(id, `${text}\n`);
  const answer = (...items: [string, string, string][]) => {
    t.runner.onceResult = ok({ value: verdicts(...items), usage: USAGE });
  };
  pane(ID1, "TL working");
  pane(ID2, "Engineer working");
  answer([ID1, "working", "working"], [ID2, "working", "working"]);
  const poll = async () => {
    const result = await t.cli(["poll"]);
    expect(result.code).toBe(0);
  };
  /** A poll that sees the panes, then one 2 minutes later that finds them idle. */
  const idlePoll = async () => {
    await poll();
    t.clock.advance(IDLE);
    await poll();
  };
  await idlePoll();
  expect(t.runner.onceRequests).toHaveLength(1);
  expect(t.runner.onceRequests.every((r) => r.model === "test-model")).toBe(true);
  await poll();
  expect(t.runner.onceRequests).toHaveLength(1);
  pane(ID2, "Which branch should I use?");
  answer([ID2, "asking", "needs a branch decision"]);
  await idlePoll();
  expect(t.runner.onceRequests).toHaveLength(2);
  expect(t.runner.onceRequests[1]?.prompt).not.toContain(`BEGIN PANE ${ID1}`);
  const messages = t.db((s) => s.messagesOf(["tl:p1"]));
  expect(messages.some((m) => m.text.includes("needs a branch decision"))).toBe(true);
  pane(ID2, "Different question?");
  await idlePoll();
  expect(t.runner.onceRequests).toHaveLength(2);
  expect(
    t.db((s) => s.eventsOfKind("audit.triage-unsure")).some((e) => e.data.reason === "triage cap"),
  ).toBe(true);
}, 20_000);

test("poll passes legacy cases and ambiguous text to the configured classifier", async () => {
  const t = await engineerRepo();
  expect((await t.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
  await t.spawn("A-1");
  await t.runner.drain();
  const configPath = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(await Bun.file(configPath).text());
  await Bun.write(
    configPath,
    JSON.stringify({ ...config, tick: { triage: { model: "test-model" } } }),
  );
  t.runner.panes.set(ID1, "TL working\n");
  t.runner.panes.set(ID2, "Starting\n");
  t.runner.onceResult = ok({
    value: verdicts([ID1, "working", "working"], [ID2, "working", "working"]),
    usage: USAGE,
  });
  expect((await t.cli(["poll"])).code).toBe(0);
  t.clock.advance(IDLE);
  expect((await t.cli(["poll"])).code).toBe(0);
  const cases: [string, string, string][] = [
    ["Which branch should I use?", "asking", "branch decision"],
    ["Allow this tool?", "asking", "permission needed"],
    ["error: retry failed\nerror: retry failed", "stuck", "repeated error"],
    ["Waiting on the startup screen", "stuck", "startup screen"],
    ["A quiet pane with an unclear state", "unsure", "uncertain"],
  ];
  // A wake is sent when the state word changes; a new reason with the same word sends nothing.
  let last = "";
  for (const [pane, state, reason] of cases) {
    const before = t.runner.onceRequests.length;
    t.runner.panes.set(ID2, `${pane}\n`);
    t.runner.onceResult = ok({ value: verdicts([ID2, state, reason]), usage: USAGE });
    expect((await t.cli(["poll"])).code).toBe(0);
    t.clock.advance(IDLE);
    const result = await t.cli(["poll"]);
    expect(result.code).toBe(0);
    expect(t.runner.onceRequests.length - before).toBe(1);
    const request = t.runner.onceRequests.at(-1);
    expect(request?.model).toBe("test-model");
    expect(request?.prompt).toContain(pane);
    expect(request?.prompt).toContain("permission");
    expect(request?.prompt).toContain("repeats an error");
    expect(request?.prompt).toContain("startup");
    if (state !== "unsure") {
      const sent = t.db((s) => s.messagesOf(["tl:p1"])).some((m) => m.text.includes(reason));
      expect(sent).toBe(state !== last);
      last = state;
    } else {
      expect(t.db((s) => s.messagesOf(["tl:p1"])).some((m) => m.text.includes(reason))).toBe(false);
      expect(t.db((s) => s.eventsOfKind("audit.triage-unsure")).at(-1)?.data.reason).toBe("other");
    }
  }
}, 20_000);
