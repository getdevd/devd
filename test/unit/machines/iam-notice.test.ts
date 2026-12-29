import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { ensureRunning } from "../../../src/machines/ensure.ts";
import { gceProvider } from "../../../src/machines/gce.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONFIG: ProviderConfig = {
  kind: "gce",
  project: "proj-1",
  zone: "z",
  instance: "vm1",
  account: "sa@proj-1.iam.gserviceaccount.com",
};
const LINE =
  "missing permission compute.instances.start for sa@proj-1.iam.gserviceaccount.com; the owner grants role roles/compute.instanceAdmin.v1 on project proj-1";
const DENIED = (perm: string) =>
  `ERROR: (gcloud.compute.instances.start) HTTPError 403: Required '${perm}' permission for 'projects/proj-1/zones/z/instances/vm1'\nPERMISSION_DENIED`;

function rig() {
  const clock = new FakeClock(0);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("open");
  const store = opened.value;
  const told: string[] = [];
  /** One CLI invocation: its own provider and transport, the shared store. */
  async function start(
    alias: string,
    startAnswer: ReturnType<typeof ran>,
    tell: (t: string) => void = (t) => void told.push(t),
  ) {
    const provider = gceProvider(
      { ...CONFIG, instance: alias },
      {
        clock,
        logger: { log() {} },
        exec: async (req) =>
          (req.args ?? []).includes("describe")
            ? ran(0, JSON.stringify({ status: "TERMINATED" }))
            : startAnswer,
      },
    );
    const transport = sequencedTransport([ran(0)], clock, 0);
    return ensureRunning({ alias, provider, transport, store, clock, tell });
  }
  return { clock, store, told, start };
}

const FIXTURE =
  "ERROR: (gcloud.compute.instances.start) HTTPError 403: Required 'compute.instances.start' permission for 'projects/proj-b/zones/us-central1-a/instances/vm1' (caller svc-b@proj-b.iam.gserviceaccount.com)";
const lineFor = (account: string, project: string) =>
  `missing permission compute.instances.start for ${account}; the owner grants role roles/compute.instanceAdmin.v1 on project ${project}`;

describe("missing start permission names", () => {
  async function run(config: Partial<ProviderConfig>, stderr: string) {
    const clock = new FakeClock(0);
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error("open");
    const told: string[] = [];
    // An empty name counts as not configured.
    const named = { ...CONFIG, account: config.account ?? "", project: config.project ?? "" };
    const provider = gceProvider(named, {
      clock,
      logger: { log() {} },
      exec: async (req) =>
        (req.args ?? []).includes("describe")
          ? ran(0, JSON.stringify({ status: "TERMINATED" }))
          : ran(1, "", stderr),
    });
    const res = await ensureRunning({
      alias: "m1",
      provider,
      transport: sequencedTransport([ran(0)], clock, 0),
      store: opened.value,
      clock,
      tell: (t) => void told.push(t),
    });
    expect(res.ok).toBe(false);
    return { error: res.ok ? "" : res.error, told };
  }
  const expectLine = (r: { error: string; told: string[] }, line: string) => {
    expect(r.error).toBe(line);
    expect(r.told).toEqual([line]);
  };

  test("a 403-only stderr with an unquoted permission gets the line", async () => {
    const r = await run({}, "HTTPError 403: Required compute.instances.start permission");
    expectLine(r, lineFor("<unknown>", "<unknown>"));
  });

  test("config names win over stderr names", async () => {
    const r = await run(
      { account: "svc-a@proj-a.iam.gserviceaccount.com", project: "proj-a" },
      FIXTURE,
    );
    expectLine(r, lineFor("svc-a@proj-a.iam.gserviceaccount.com", "proj-a"));
  });

  test("names come from stderr when config has none", async () => {
    expectLine(await run({}, FIXTURE), lineFor("svc-b@proj-b.iam.gserviceaccount.com", "proj-b"));
  });

  test("a config project alone keeps the stderr service account", async () => {
    const r = await run({ project: "proj-a" }, FIXTURE);
    expectLine(r, lineFor("svc-b@proj-b.iam.gserviceaccount.com", "proj-a"));
  });

  test("a config service account alone keeps the stderr project", async () => {
    const r = await run({ account: "svc-a@proj-a.iam.gserviceaccount.com" }, FIXTURE);
    expectLine(r, lineFor("svc-a@proj-a.iam.gserviceaccount.com", "proj-b"));
  });

  test("no names anywhere print <unknown>", async () => {
    const r = await run({}, "ERROR: PERMISSION_DENIED: Required 'compute.instances.start'");
    expectLine(r, lineFor("<unknown>", "<unknown>"));
  });

  test("a stop denial naming the start command keeps its detail and sends no tell", async () => {
    const r = await run(
      {},
      FIXTURE.replace(
        "'compute.instances.start' permission",
        "'compute.instances.stop' permission",
      ),
    );
    expect(r.error).toContain("compute.instances.stop");
    expect(r.error).not.toContain("missing permission");
    expect(r.told).toEqual([]);
  });
});

describe("missing start permission", () => {
  test("a 403 for compute.instances.start prints the grant line", async () => {
    const { start, told } = rig();
    const res = await start("m1", ran(1, "", DENIED("compute.instances.start")));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe(LINE);
    expect(told).toEqual([LINE]);
  });

  test("another permission and a quota error keep their own text and send no tell", async () => {
    const { start, told } = rig();
    const stop = await start("m1", ran(1, "", DENIED("compute.instances.stop")));
    const quota = await start("m1", ran(1, "", "ERROR: Quota 'CPUS' exceeded"));
    for (const r of [stop, quota]) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).not.toContain("missing permission");
    }
    if (!stop.ok) expect(stop.error).toContain("compute.instances.stop");
    if (!quota.ok) expect(quota.error).toContain("Quota");
    expect(told).toEqual([]);
  });

  test("three invocations in an hour send one tell, and one at 61 minutes sends another", async () => {
    const { start, told, clock } = rig();
    const denied = ran(1, "", DENIED("compute.instances.start"));
    for (let i = 0; i < 3; i++) {
      await start("m1", denied);
      clock.advance(60_000);
    }
    expect(told).toHaveLength(1);
    clock.advance(58 * 60_000 + 1);
    await start("m1", denied);
    expect(told).toHaveLength(2);
  });

  test("two machines failing in one hour get one tell each", async () => {
    const { start, told } = rig();
    const denied = ran(1, "", DENIED("compute.instances.start"));
    await start("m1", denied);
    await start("m2", denied);
    await start("m1", denied);
    expect(told).toHaveLength(2);
  });

  test("a failed tell still fails the start, and the next invocation tells again", async () => {
    const { start, told } = rig();
    const denied = ran(1, "", DENIED("compute.instances.start"));
    const res = await start("m1", denied, () => {
      throw new Error("send failed");
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe(LINE);
    await start("m1", denied);
    expect(told).toEqual([LINE]);
  });

  test("a successful start prints no permission line and sends no tell", async () => {
    const { start, told } = rig();
    const res = await start("m1", ran(0, "[]"));
    expect(res.ok).toBe(true);
    expect(told).toEqual([]);
  });

  test("the runbook holds the complete grant command", () => {
    const path = join(import.meta.dir, "../../../docs/vm-start.md");
    expect(existsSync(path)).toBe(true);
    const doc = existsSync(path) ? readFileSync(path, "utf8") : "";
    expect(doc).toContain(
      "gcloud projects add-iam-policy-binding <project> --member=serviceAccount:<service account> --role=roles/compute.instanceAdmin.v1",
    );
    const filled = doc
      .replaceAll("<project>", "proj-1")
      .replaceAll("<service account>", "sa@proj-1.iam.gserviceaccount.com");
    expect(filled).toContain(
      "gcloud projects add-iam-policy-binding proj-1 --member=serviceAccount:sa@proj-1.iam.gserviceaccount.com --role=roles/compute.instanceAdmin.v1",
    );
  });
});
