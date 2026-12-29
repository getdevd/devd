import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxCommand } from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL = "11111111-1111-4111-8111-111111111111";

test("a stale wait lock does not print the active-wait line", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ inbox: { wait_minutes: 1 } }));
  writeFileSync(
    join(home, ".devd", "waits", `${encodeURIComponent(TL)}.lock`),
    JSON.stringify({ pid: 2_000_000_000 }),
  );
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: TL,
    name: "tl:P",
    role: "tl",
    card_id: null,
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  let out = "";
  const env = {
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: TL,
    DEVD_ROLE: "tl",
    DEVD_PROJECT: "P",
  };
  const code = await inboxCommand(
    ["--wait"],
    depsFor(
      { home, clock, env },
      (t) => {
        out += t;
      },
      () => {},
    ),
  );
  store.close();
  expect(code).toBe(0);
  expect(out).toBe("no messages\n");
});
