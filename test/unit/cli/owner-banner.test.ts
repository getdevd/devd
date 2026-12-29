/** The owner's prompt hook prints the count of open requests; a session's prompt prints none. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { promptHook } from "../../../src/cli/hook-messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

test("the owner's prompt hook prints the open request count", async () => {
  const home = homeWith({});
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const hook = async () => {
    const out: string[] = [];
    await promptHook({
      ...depsFor(
        { home, clock },
        (t) => out.push(t),
        () => {},
      ),
      readStdin: async () => "",
    });
    return out.join("");
  };
  expect(await hook()).toBe("");
  for (const text of ["one", "two"])
    opened.value.addMessage({ kind: "session-ask", type: "ask", from: "em", to: "owner", text });
  expect(await hook()).toBe("2 open requests; run devd owner\n");
});
