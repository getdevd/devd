import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { gceProvider } from "../../../src/machines/gce.ts";
import type { ObservedState } from "../../../src/machines/provider.ts";
import { ran } from "../../helpers/fake-transport.ts";

const CONFIG: ProviderConfig = {
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
};

function provider(answer: ReturnType<typeof ran> | { ok: false; error: RunError }) {
  const requests: RunRequest[] = [];
  const p = gceProvider(CONFIG, {
    clock: new FakeClock(0),
    logger: { log() {} },
    exec: async (req) => {
      requests.push(req);
      return answer;
    },
  });
  return { p, requests };
}

const out = (over: Partial<RunOutput>) => ok({ ...ran(0).value, ...over });

describe("gce provider", () => {
  const cases: [string, ObservedState][] = [
    ["RUNNING", "running"],
    ["TERMINATED", "stopped"],
    ["STAGING", "changing"],
    ["STOPPING", "changing"],
  ];
  for (const [text, state] of cases) {
    test(`status ${text} is ${state}`, async () => {
      const { p } = provider(ran(0, JSON.stringify({ status: text })));
      expect(await p.status()).toEqual(ok({ state, raw: text }));
    });
  }

  test("each call runs gcloud with the exact argv and a 120 s timeout", async () => {
    const calls: ["status" | "start" | "stop", string][] = [
      ["status", "describe"],
      ["start", "start"],
      ["stop", "stop"],
    ];
    for (const [method, verb] of calls) {
      const { p, requests } = provider(ran(0, '{"status":"RUNNING"}'));
      await p[method]();
      expect(requests[0]?.cmd).toBe("gcloud");
      expect(requests[0]?.args).toEqual(
        `compute instances ${verb} vm1 --project p --zone z --account a@b.c --format json`.split(
          " ",
        ),
      );
      expect(requests[0]?.timeoutMs).toBe(120_000);
    }
  });

  test("start and stop are ok on exit 0", async () => {
    const { p } = provider(ran(0));
    expect((await p.start()).ok).toBe(true);
    expect((await p.stop()).ok).toBe(true);
  });

  test("exit 1 is failed with the trimmed stderr", async () => {
    const { p } = provider(ran(1, "", "ERROR: not found\n"));
    expect(await p.start()).toEqual(
      err({ kind: "failed", exitCode: 1, detail: "ERROR: not found" }),
    );
    const long = provider(ran(1, "", "x".repeat(300)));
    const res = await long.p.stop();
    expect(!res.ok && res.error.kind === "failed" && res.error.detail.length).toBe(200);
    const empty = await provider(ran(2)).p.status();
    expect(!empty.ok && empty.error.kind === "failed" && empty.error.detail).toBe("no output");
  });

  test("a timeout, a spawn failure and bad output are told apart", async () => {
    expect(await provider(out({ timedOut: true, exitCode: null })).p.status()).toEqual(
      // hygiene-allow real-deadline: an expected value, not a wait.
      err({ kind: "timeout", timeoutMs: 120_000 }),
    );
    const spawn = await provider(
      err({ kind: "spawn-failed", executable: "gcloud", detail: "ENOENT" }),
    ).p.status();
    expect(!spawn.ok && spawn.error.kind).toBe("spawn-failed");
    for (const stdout of ["not json", "{}"]) {
      const res = await provider(ran(0, stdout)).p.status();
      expect(!res.ok && res.error.kind).toBe("bad-output");
    }
  });

  test("identity is the describe id and the metadata probe", async () => {
    const { p, requests } = provider(ran(0, JSON.stringify({ status: "RUNNING", id: "123456" })));
    const res = await p.identity();
    expect(res.ok && res.value.id).toBe("123456");
    expect(res.ok && res.value.probe.at(-1)).toBe(
      "http://metadata.google.internal/computeMetadata/v1/instance/id",
    );
    expect(requests[0]?.args?.[2]).toBe("describe");
  });

  test("identity without an id is bad output", async () => {
    const { p } = provider(ran(0, '{"status":"RUNNING"}'));
    expect(await p.identity()).toEqual(err({ kind: "bad-output", detail: "no id field" }));
  });
});
