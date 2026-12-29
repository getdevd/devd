import { join } from "node:path";
import { hqCallFor, hqCallOf } from "../../src/cli/hq-call.ts";
import { ledgerOf } from "../../src/cli/ledger-of.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { CardId } from "../../src/core/ids.ts";
import { Store } from "../../src/core/store.ts";
import { ran } from "./fake-transport.ts";
import { depsFor, HQ_SSH, homeWith } from "./hq-world.ts";

export async function routingObservation(configured: boolean, injectLedgerCall = false) {
  const calls: string[] = [];
  const transport = {
    exec: async (_machine: string, argv: readonly string[]) => {
      // The record of a gate command's own result is not part of what is observed here.
      if (!argv.some((a) => a.includes('"kind":"command.')))
        calls.push(argv[argv.indexOf("hq-store") + 1] ?? "unknown");
      return ran(0, "fixture response");
    },
  };
  const home = homeWith(configured ? { hq: HQ_SSH } : {});
  const deps = depsFor(
    { home, clock: new FakeClock(1), transport },
    () => {},
    () => {},
  );
  const call = hqCallFor(deps);
  const configuredResult =
    call === null ? null : await call(["hq-store", "landingCommit"], { timeoutMs: 1000 });
  const configuredCalls = [...calls];
  calls.length = 0;
  const sessionCall = hqCallOf(deps);
  const opened = Store.open(join(home, "fixture-store"), deps.clock);
  if (!opened.ok) throw new Error("fixture store failed to open");
  try {
    let localReads = 0;
    const original = opened.value.landingCommit.bind(opened.value);
    opened.value.landingCommit = (card) => {
      localReads++;
      return original(card);
    };
    if (injectLedgerCall) await transport.exec("hq", ["hq-store", "landingCommit"]);
    const result = await ledgerOf(deps, opened.value).landingCommit(CardId.parse("A-1"));
    return {
      case: "routing",
      configured,
      hqCallFor_nonnull: call !== null,
      hqCallOf_null: sessionCall === null,
      configured_transport_calls: configuredCalls,
      configured_transport_result: configuredResult,
      ledger_transport_calls: [...calls],
      selected_ledger_transport: localReads === 1 ? "local" : "other",
      local_read_result: result,
    };
  } finally {
    opened.value.close();
  }
}
