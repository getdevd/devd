/** `devd owner close` closes an em-addressed owner-decision row for the session at em only. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

test("the session at em closes an acked em owner-decision row; an operator is refused", async () => {
  const home = homeWith({});
  const clock = new FakeClock(1_800_000_000_000);
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const sessions: [string, string, "em" | "operator"][] = [
    ["em1", "em", "em"],
    ["ops1", "ops", "operator"],
  ];
  for (const [id, name, role] of sessions)
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  new Database(path).run(
    `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at, message_class)
     VALUES ('message', 'ops', 'em', 'push proof?', ?, ?, 'owner-decision')`,
    [clock.now(), clock.now()],
  );
  const id = store.openOwnerMessages()[0]?.id ?? 0;
  const run = async (as: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const deps = depsFor(
      { home, clock },
      (t) => out.push(t),
      (t) => err.push(t),
    );
    const code = await main(["owner", "close", String(id)], {
      ...deps,
      env: { ...deps.env, DEVD_SESSION_ID: as, DEVD_SESSION_SECRET: "s" },
    });
    return { code, out: out.join(""), err: err.join("") };
  };
  expect((await run("ops1")).code).not.toBe(0);
  expect(store.openOwnerMessages()).toHaveLength(1);
  const res = await run("em1");
  expect(res.out).toBe(`closed ${id}\n`);
  expect(store.openOwnerMessages()).toHaveLength(0);
});
