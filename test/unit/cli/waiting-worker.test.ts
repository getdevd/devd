import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor, HQ_SSH, HqWorld, homeWith, run, SESSION_ENV } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

/** `devd waiting` from a session on a worker machine: the real router, HQ's real store. */
test("devd waiting from a worker session opens a wait on HQ and sessions shows it", async () => {
  const clock = new FakeClock(1_800_000_000_000);
  const hq = new HqWorld(clock);
  const worker = { home: homeWith({ hq: HQ_SSH }), clock, env: SESSION_ENV, transport: hq };
  const res = await run(
    ["waiting", "the nightly build", "--until", "need:1", "--minutes", "20"],
    worker,
  );
  expect(res).toMatchObject({
    code: 0,
    out: "waiting: the nightly build until need:1 (at most 20 minutes)\n",
  });
  const file = join(hq.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...config, claude_model: "claude-opus-5-5" }));
  let out = "";
  const deps = {
    ...depsFor(
      { home: hq.home, clock },
      (t) => {
        out += t;
      },
      () => {},
    ),
    runner: () => new StubRunner(),
  };
  expect(await main(["sessions", "--json"], deps)).toBe(0);
  const listed: {
    sessions: { session_id: string; wait: { reason: string; minutes_left: number } | null }[];
  } = JSON.parse(out);
  const rows = listed.sessions;
  const row = rows.find((r) => r.session_id === SESSION_ENV.DEVD_SESSION_ID);
  expect(row?.wait).toEqual({ reason: "the nightly build", minutes_left: 20 });
});
