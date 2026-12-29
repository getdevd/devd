/** `devd owner withdraw` closes an open owner request for its sender only. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

test("only the sender withdraws its owner-decision; the Needs list then drops it", async () => {
  const home = homeWith({});
  const clock = new FakeClock(1_800_000_000_000);
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const names: Record<string, string> = { ops1: "ops", ops2: "other" };
  for (const [id, name] of Object.entries(names))
    store.insertSession({
      session_id: id,
      name,
      role: "operator",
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
     VALUES ('message', 'ops1', 'em', 'moot config ask', ?, ?, 'owner-decision')`,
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
    const code = await main(["owner", "withdraw", String(id)], {
      ...deps,
      env: { ...deps.env, DEVD_SESSION_ID: as, DEVD_SESSION_SECRET: "s" },
    });
    return { code, out: out.join(""), err: err.join("") };
  };
  const refused = await run("ops2");
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("only the sender");
  expect(store.openOwnerMessages()).toHaveLength(1);
  const done = await run("ops1");
  expect(done.out).toBe(`withdrawn ${id}\n`);
  expect(store.openOwnerMessages()).toHaveLength(0);
});
