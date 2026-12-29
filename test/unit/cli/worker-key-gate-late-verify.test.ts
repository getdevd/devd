import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { HqWorld, run } from "../../helpers/hq-world.ts";

const ENG = "11111111-1111-4111-8111-111111111111";
const SECRET = "engineer-secret";
const SSH = { SSH_ORIGINAL_COMMAND: "printf x; 'sh' 'env'" };

test("a stopped Engineer's late verify calls pass the worker-key gate; other calls do not", async () => {
  const hq = new HqWorld(new FakeClock(1_000_000));
  hq.store((s) => {
    s.insertSession({
      session_id: ENG,
      name: "eng:MOX-9",
      role: "engineer",
      card_id: "MOX-9",
      project: "devd",
      machine: "w1",
      runtime: "claude",
      handle: ENG,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(SECRET),
    });
    s.recordSessionExit(ENG, "stop");
  });
  const env = { ...SSH, DEVD_SESSION_ID: ENG, DEVD_SESSION_SECRET: SECRET };
  const at = (argv: readonly string[]) =>
    run(argv, { home: hq.home, clock: hq.clock, env, hqOps: hq.hqOps });
  const attempt = JSON.stringify({ kind: "verify.attempt", data: { card: "MOX-9" } });
  const other = JSON.stringify({ kind: "command.ok", data: { card: "MOX-9" } });
  expect((await at(["hq-store", "appendEvent", attempt])).code).toBe(0);
  expect((await at(["hq-store", "appendEvent", other])).code).toBe(126);
});
