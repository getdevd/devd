import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ok } from "../../../src/core/result.ts";
import { syncMachine } from "../../../src/machines/sync.ts";
import type { Transport } from "../../../src/remote/transport.ts";

type Reply = { exitCode: number; stdout?: string; stderr?: string };

function rig(over: Record<string, Reply>, dir = "/srv/stage.X1") {
  const calls: string[][] = [];
  let reads = 0;
  const transport: Transport = {
    async exec(_m, argv) {
      calls.push([...argv]);
      const key = argv[0] === "devd" || argv[0] === "env" ? argv[0] : argv.slice(0, 2).join(" ");
      let r: Reply = over[key] ?? { exitCode: 0 };
      if (key === "devd") r = { exitCode: 0, stdout: reads++ === 0 ? "0.9.0" : "0.9.91" };
      if (key === "mktemp -d" && over[key] === undefined) r = { exitCode: 0, stdout: `${dir}\n` };
      return ok({
        exitCode: r.exitCode,
        stdout: r.stdout ?? "",
        stderr: r.stderr ?? "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  };
  const run = () =>
    syncMachine("w1", "0.9.91", {
      transport,
      store: { getMachinePower: () => null, liveSessions: () => [] },
      releaseRepo: "o/r",
    });
  return { calls, run };
}
const names = (c: string[][]) => c.map((a) => a.slice(0, a[0] === "gh" ? 3 : 2).join(" "));
const removal = (dir: string) => ["rm", "-rf", "--", dir];
const lastRemoval = (c: string[][]) => c.filter((a) => a[0] === "rm").at(-1);

describe("sync stages the release with the machine's gh", () => {
  test("downloads, installs from file://, then removes the directory", async () => {
    const r = rig({});
    expect(await r.run()).toBe("installed 0.9.0 -> 0.9.91");
    expect(names(r.calls)).toEqual([
      "devd --version",
      "gh auth status",
      "mktemp -d",
      "mkdir -p",
      "gh release download",
      "env DEVD_RELEASE_REPO=o/r",
      "rm -rf",
      "devd --version",
    ]);
    expect(r.calls[4]).toEqual([
      "gh",
      "release",
      "download",
      "v0.9.91",
      "--repo",
      "o/r",
      "--dir",
      "/srv/stage.X1/v0.9.91",
    ]);
    expect(r.calls[3]).toEqual(["mkdir", "-p", "--", "/srv/stage.X1/v0.9.91"]);
    expect(r.calls[5]).toEqual([
      "env",
      "DEVD_RELEASE_REPO=o/r",
      "DEVD_RELEASE_BASE_URL=file:///srv/stage.X1",
      "bash",
      "-s",
      "--",
      "0.9.91",
    ]);
  });

  test.each([
    ["gh missing", { "gh auth": { exitCode: 127 } }],
    ["gh not logged in", { "gh auth": { exitCode: 1 } }],
  ])("%s: no download, install without a base url", async (_n, over) => {
    const r = rig(over);
    expect(await r.run()).toBe("installed 0.9.0 -> 0.9.91");
    expect(r.calls.some((a) => a[1] === "release" || a[0] === "mktemp" || a[0] === "rm")).toBe(
      false,
    );
    expect(r.calls.find((a) => a[0] === "env")).toEqual([
      "env",
      "DEVD_RELEASE_REPO=o/r",
      "bash",
      "-s",
      "--",
      "0.9.91",
    ]);
  });

  test("a failed download skips install.sh, reports the last line, removes the directory", async () => {
    const r = rig({ "gh release": { exitCode: 1, stderr: "x\nHTTP 404\n" } });
    expect(await r.run()).toBe("failed: HTTP 404");
    expect(r.calls.some((a) => a[0] === "env")).toBe(false);
    expect(lastRemoval(r.calls)).toEqual(removal("/srv/stage.X1"));
  });

  test("a failed mktemp skips install.sh and the download", async () => {
    const r = rig({ "mktemp -d": { exitCode: 1, stderr: "no space\n" } });
    expect(await r.run()).toBe("failed: no space");
    expect(r.calls.some((a) => a[0] === "env" || a[1] === "release")).toBe(false);
  });

  test("a failed mkdir skips the download and install.sh, and removes the directory", async () => {
    const r = rig({ "mkdir -p": { exitCode: 1, stderr: "x\nread-only\n" } });
    expect(await r.run()).toBe("failed: read-only");
    expect(r.calls.some((a) => a[0] === "env" || a[1] === "release")).toBe(false);
    expect(lastRemoval(r.calls)).toEqual(removal("/srv/stage.X1"));
  });

  test("the download dir matches the path install.sh reads under the base url", async () => {
    const r = rig({});
    await r.run();
    const env = r.calls.find((a) => a[0] === "env") ?? [];
    expect(env).toContain("DEVD_RELEASE_BASE_URL=file:///srv/stage.X1");
    const dl = r.calls.find((a) => a[1] === "release") ?? [];
    const dir = dl[dl.indexOf("--dir") + 1];
    const line = readFileSync("scripts/install.sh", "utf8")
      .split("\n")
      .find((l) => l.includes("base_url%/}/v"));
    const m = line?.match(/\$\{base_url%\/\}(\/v)\$\{version\}\/\$\{name\}/);
    expect(m).not.toBeNull();
    expect(dir).toBe(`/srv/stage.X1${m?.[1]}0.9.91`);
  });

  test("a failed install still removes the directory", async () => {
    const r = rig({ env: { exitCode: 1, stderr: "boom\n" } });
    expect(await r.run()).toBe("failed: boom");
    expect(lastRemoval(r.calls)).toEqual(removal("/srv/stage.X1"));
  });

  test("a path with a space stays one word in the env and the removal", async () => {
    const r = rig({}, "/srv/a b");
    await r.run();
    expect(r.calls.find((a) => a[0] === "env")).toContain("DEVD_RELEASE_BASE_URL=file:///srv/a b");
    expect(lastRemoval(r.calls)).toEqual(removal("/srv/a b"));
  });
});
