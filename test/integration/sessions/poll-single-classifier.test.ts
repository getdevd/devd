import { expect, test } from "bun:test";
import { join } from "node:path";
import { ok } from "../../../src/core/result.ts";
import { engineerRepo, ID2 } from "../../helpers/engineer-repo.ts";

test("poll does not run the legacy pane classifier when tick triage is disabled", async () => {
  const t = await engineerRepo();
  expect((await t.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
  await t.spawn("A-1");
  await t.runner.drain();
  t.runner.paneReading = { quiet_s: 600, tool_running: false };
  t.runner.panes.set(ID2, "A quiet pane awaiting a decision.\n");
  const path = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(await Bun.file(path).text());
  await Bun.write(path, JSON.stringify({ ...config, tick: { triage: { daily_cap: 0 } } }));
  t.runner.onceResult = ok({
    value: { case: "fine", quote: "", suggestion: "" },
    usage: { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  });
  const before = t.runner.onceRequests.length;
  const poll = await t.cli(["poll"]);
  expect(poll.code).toBe(0);
  expect(t.runner.onceRequests.length - before).toBe(0);
});
