import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a stored message whose kind left the list reads with no kind", () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const id = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "em",
    text: "q",
  });
  const older = new Database(path);
  older.run("UPDATE messages SET message_kind = 'kind-no-longer-listed' WHERE id = ?", [id]);
  older.close();

  const row = store.getMessage(id);
  expect(row?.to_addr).toBe("em");
  expect(row?.message_kind ?? null).toBeNull();
  expect(store.unackedMessages().map((m) => m.id)).toContain(id);
  store.close();
});
