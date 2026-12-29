/**
 * Only src/remote/ starts ssh, and devd reaches a VM by plain ssh over the tailnet: no
 * `gcloud compute ssh` and no IAP tunnel anywhere in src/.
 */
import { describe, expect, test } from "bun:test";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { type SourceFile, SourceScan } from "../../helpers/source-scan.ts";

const SOURCES = SourceScan.read(REPO_ROOT, "src");

const SSH = /(^|\/)ssh$/;
const inRemote = (rel: string) => rel.startsWith("src/remote/");

/** Process starts outside src/remote/ whose program is ssh. */
function sshStarts(scan: SourceScan): string[] {
  return scan.files
    .filter((f) => !inRemote(f))
    .flatMap((f) =>
      scan
        .starts(f)
        .filter((s) => SSH.test(s))
        .map((s) => `${f}: ${s}`),
    );
}

/** Files outside src/remote/ that load node:child_process and so could start ssh unseen. */
function childProcessImports(scan: SourceScan): string[] {
  return scan.files
    .filter((f) => !inRemote(f))
    .filter((f) => scan.imports(f).some((i) => /^(node:)?child_process$/.test(i)));
}

/** Files in src/ whose strings name the gcloud ssh route or an IAP tunnel. */
function gcloudRoutes(scan: SourceScan): string[] {
  return scan.files.filter((f) =>
    scan.strings(f).some((s) => /gcloud\s+compute\s+ssh|--tunnel-through-iap/.test(s)),
  );
}

const inMachines = (rel: string) => rel.startsWith("src/machines/");
const GCLOUD = /(^|\/)gcloud$/;

/** Files outside src/machines/ that start gcloud or build a string that begins with it. */
function gcloudOutsideMachines(scan: SourceScan): string[] {
  return scan.files
    .filter((f) => !inMachines(f))
    .filter(
      (f) =>
        scan.starts(f).some((s) => GCLOUD.test(s)) ||
        scan.strings(f).some((s) => /^\s*(\S*\/)?gcloud(\s|$)/.test(s)),
    );
}

const PROHIBITED: { form: string; files: SourceFile[]; check: (scan: SourceScan) => string[] }[] = [
  {
    form: "ssh in a run() request under src/cli/",
    files: [{ rel: "src/cli/x.ts", text: 'run({ cmd: "ssh", args: ["host", "ls"] });' }],
    check: sshStarts,
  },
  {
    form: "an absolute ssh path in Bun.spawn",
    files: [{ rel: "src/cli/x.ts", text: 'Bun.spawn(["/usr/bin/ssh", "host"]);' }],
    check: sshStarts,
  },
  {
    form: "ssh through an imported, renamed constant",
    files: [
      { rel: "src/core/hosts.ts", text: 'export const REMOTE = "ssh";' },
      {
        rel: "src/sessions/x.ts",
        text: 'import { REMOTE as r } from "../core/hosts.ts";\nrun({ cmd: r, args: [] });',
      },
    ],
    check: sshStarts,
  },
  {
    form: "ssh through a shell",
    files: [{ rel: "src/cli/x.ts", text: 'run({ cmd: "sh", args: ["-c", "ssh host ls"] });' }],
    check: sshStarts,
  },
  {
    form: "node:child_process in src/cli/",
    files: [
      {
        rel: "src/cli/x.ts",
        text: 'import { spawn } from "node:child_process";\nspawn("ssh", ["host"]);',
      },
    ],
    check: childProcessImports,
  },
  {
    form: "gcloud compute ssh built from parts",
    files: [{ rel: "src/cli/x.ts", text: 'export const C = "gcloud compute " + "ssh vm";' }],
    check: gcloudRoutes,
  },
  {
    form: "an IAP tunnel flag",
    files: [{ rel: "src/cli/x.ts", text: 'export const F = "--tunnel-through-iap";' }],
    check: gcloudRoutes,
  },
  {
    form: "gcloud in a run() request under src/cli/",
    files: [{ rel: "src/cli/x.ts", text: 'run({ cmd: "gcloud", args: [] });' }],
    check: gcloudOutsideMachines,
  },
  {
    form: "gcloud built from parts",
    files: [{ rel: "src/sessions/x.ts", text: 'export const C = "gc" + "loud";' }],
    check: gcloudOutsideMachines,
  },
  {
    form: "gcloud through a shell",
    files: [
      {
        rel: "src/cli/x.ts",
        text: 'run({ cmd: "sh", args: ["-c", "gcloud compute instances list"] });',
      },
    ],
    check: gcloudOutsideMachines,
  },
];

describe("remote boundary", () => {
  test("gcloud starts only in src/machines/, and the scan sees it there", () => {
    const s = new SourceScan(SOURCES);
    expect(gcloudOutsideMachines(s)).toEqual([]);
    expect(s.starts("src/machines/gce.ts")).toContain("gcloud");
  });

  const scan = new SourceScan(SOURCES);

  test("the scan finds the one ssh start, inside src/remote/", () => {
    const starts = scan.files.filter(inRemote).flatMap((f) => scan.starts(f));
    expect(starts).toContain("ssh");
  });

  test("no file outside src/remote/ starts ssh", () => {
    expect(sshStarts(scan)).toEqual([]);
    expect(childProcessImports(scan)).toEqual([]);
  });

  test("src/ names no gcloud compute ssh and no IAP tunnel", () => {
    expect(gcloudRoutes(scan)).toEqual([]);
  });

  for (const p of PROHIBITED) {
    test(`a prohibited form is caught: ${p.form}`, () => {
      const found = p.check(new SourceScan([...SOURCES, ...p.files]));
      expect(found.length).toBeGreaterThan(0);
      expect(found.filter((o) => !p.files.some((f) => o.startsWith(f.rel)))).toEqual([]);
    });
  }
});
