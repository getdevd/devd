/** The send sites of the review fallback, the machine start and the CI route. */
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { sendFallbackTell } from "../../../src/gates/review/fallback-notice.ts";
import { ensureRunning } from "../../../src/machines/ensure.ts";
import { gceProvider } from "../../../src/machines/gce.ts";
import { routeFailedCi } from "../../../src/ship/ci-failure.ts";
import { ran, sequencedTransport } from "../fake-transport.ts";
import type { Row, Site } from "./kit.ts";
import { NOW } from "./kit.ts";
import { fileStore, ranOn } from "./tick-kit.ts";

const CONFIG: ProviderConfig = {
  kind: "gce",
  project: "proj-1",
  zone: "z",
  instance: "vm1",
  account: "sa@proj-1.iam.gserviceaccount.com",
};
const DENIED =
  "ERROR: (gcloud.compute.instances.start) HTTPError 403: Required 'compute.instances.start' permission for 'projects/proj-1/zones/z/instances/vm1'\nPERMISSION_DENIED";

const row = (kind: string, to: string): Row[] => [{ kind, to, state: "pending" }];

export const MISC_SITES: Site[] = [
  {
    id: "gates/review/fallback-notice.ts:sendFallbackTell:review-fallback",
    rows: row("review-fallback", "em"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      return ranOn(store, () =>
        sendFallbackTell(store, {
          review: "code",
          stopped: "claude",
          until: null,
          answered: "codex",
          at: NOW,
        }),
      );
    },
  },
  {
    id: "machines/ensure.ts:tellMissingPermission:machine-power",
    rows: row("machine-power", "em"),
    run: () => {
      const clock = new FakeClock(0);
      const store = fileStore(clock);
      const provider = gceProvider(CONFIG, {
        clock,
        logger: { log() {} },
        exec: async (req) =>
          (req.args ?? []).includes("describe")
            ? ran(0, JSON.stringify({ status: "TERMINATED" }))
            : ran(1, "", DENIED),
      });
      const transport = sequencedTransport([ran(0)], clock, 0);
      return ranOn(store, () => ensureRunning({ alias: "vm1", provider, transport, store, clock }));
    },
  },
  {
    id: "ship/ci-failure.ts:routeFailedCi:ci-failed",
    rows: row("ci-failed", "eng:A-1"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      return ranOn(store, () =>
        routeFailedCi(
          store,
          { commit: "a".repeat(40), card: "A-1" },
          [{ source: "check-run", id: 1, name: "test", state: "failure", sha: "a".repeat(40) }],
          new Map(),
        ),
      );
    },
  },
];
