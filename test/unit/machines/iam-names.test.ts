import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { gceProvider } from "../../../src/machines/gce.ts";
import { ran } from "../../helpers/fake-transport.ts";

const BASE: ProviderConfig = { kind: "gce", zone: "z", instance: "vm1", project: "", account: "" };
const STDERR_FULL =
  "ERROR: HTTPError 403: Required 'compute.instances.start' permission for 'projects/err-proj/zones/z/instances/vm1' by err-sa@err-proj.iam.gserviceaccount.com";
const STDERR_BARE = "HTTPError 403: Required 'compute.instances.start' permission";

async function startLine(config: Partial<ProviderConfig>, stderr: string): Promise<string> {
  const p = gceProvider(
    { ...BASE, ...config },
    {
      clock: new FakeClock(0),
      logger: { log() {} },
      exec: async () => ran(1, "", stderr),
    },
  );
  const res = await p.start();
  if (res.ok || res.error.kind !== "missing-permission") throw new Error("no permission line");
  return res.error.line;
}

const line = (account: string, project: string) =>
  `missing permission compute.instances.start for ${account}; the owner grants role roles/compute.instanceAdmin.v1 on project ${project}`;

describe("names in the missing permission line", () => {
  test("a 403 without PERMISSION_DENIED still gives the line", async () => {
    expect(await startLine({ account: "a@b.c", project: "p" }, STDERR_BARE)).toBe(
      line("a@b.c", "p"),
    );
  });

  test("the config wins when config and stderr disagree", async () => {
    expect(await startLine({ account: "cfg@x.y", project: "cfg-proj" }, STDERR_FULL)).toBe(
      line("cfg@x.y", "cfg-proj"),
    );
  });

  test("stderr names fill in when the config has none", async () => {
    expect(await startLine({}, STDERR_FULL)).toBe(
      line("err-sa@err-proj.iam.gserviceaccount.com", "err-proj"),
    );
  });

  test("a partial config takes the other name from stderr", async () => {
    expect(await startLine({ account: "cfg@x.y" }, STDERR_FULL)).toBe(line("cfg@x.y", "err-proj"));
  });

  test("with no name anywhere the line says <unknown>, never undefined", async () => {
    const got = await startLine({}, STDERR_BARE);
    expect(got).toBe(line("<unknown>", "<unknown>"));
    expect(got).not.toContain("undefined");
  });
});
