import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

test("a stored session row with role groomer loads without error", () => {
  const path = join(tempDir(), "devd.db");
  const first = Store.open(path, new FakeClock(1_000));
  if (!first.ok) throw new Error(first.error.kind);
  first.value.close();
  const raw = new Database(path, { strict: true });
  raw.run(
    "INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle, cwd, status, started_at) VALUES (?, 'groom:p', 'groomer', 'X-1', 'p', 'hq', 'claude', 'h', '/w', 'gone', 1)",
    [ID],
  );
  raw.close();
  const again = Store.open(path, new FakeClock(2_000));
  if (!again.ok) throw new Error(again.error.kind);
  const row = again.value.getSession(ID);
  expect(row?.role).toBe("groomer");
  expect(again.value.listSessions().map((r) => r.session_id)).toContain(ID);
});
