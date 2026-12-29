/**
 * install.sh with no version argument, with no sudo, and with no gh: the path of a new
 * user on a fresh VPS. The release is a file:// directory or a stub curl; no network.
 */

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import {
  asset,
  INSTALL_MS,
  install,
  machine,
  SH_MS,
  sha256,
  smallBinary,
} from "../../helpers/install-machine.ts";

const V = "2.4.6";
const EXTRA = { DEVD_SKIP_PLUGIN: "1" };
const BUDGET_MS = INSTALL_MS + SH_MS * 3;

describe("install.sh latest version and login path", () => {
  test(
    "no version argument installs the version in <base>/latest",
    async () => {
      const env = machine(V, smallBinary(V));
      writeFileSync(join(env.root, "release", "latest"), `v${V}\n`);
      const res = await install(env, "", EXTRA);
      expect(res.code).toBe(0);
      expect(existsSync(join(env.home, ".devd", "bin", V, "devd"))).toBe(true);
    },
    BUDGET_MS,
  );

  test(
    "a sudo that needs -n, with a read-only link directory: exit 0, user link, printed command",
    async () => {
      const env = machine(V, smallBinary(V));
      const dir = join(env.root, "sys");
      mkdirSync(dir);
      chmodSync(dir, 0o555);
      const log = join(env.root, "sudo.log");
      writeFileSync(
        join(env.bin, "sudo"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n[ "$1" = -n ] || { cat; exit 1; }\nexit 1\n`,
        { mode: 0o755 },
      );
      const link = join(dir, "devd");
      try {
        const res = await install(env, V, {
          ...EXTRA,
          DEVD_SYSTEM_LINK: link,
          DEVD_SKIP_SYSTEM_LINK: "0",
        });
        expect(res.code).toBe(0);
        expect(readFileSync(log, "utf8")).toStartWith("-n ");
        expect(readlinkSync(join(env.home, ".local", "bin", "devd"))).toBe(
          join(env.home, ".devd", "bin", V, "devd"),
        );
        expect(res.output).toContain(
          `sudo ln -s ${join(env.home, ".local", "bin", "devd")} ${link}`,
        );
      } finally {
        chmodSync(dir, 0o755);
      }
    },
    BUDGET_MS,
  );

  test(
    "after two installs a login shell finds devd and the profile has one PATH line",
    async () => {
      const env = machine(V, smallBinary(V));
      expect((await install(env, V, EXTRA)).code).toBe(0);
      expect((await install(env, V, EXTRA)).code).toBe(0);
      const res = await exec({
        cmd: "env",
        args: ["-i", `HOME=${env.home}`, "PATH=/usr/bin:/bin", "bash", "-lc", "command -v devd"],
        purpose: "test: login shell",
        timeoutMs: SH_MS,
      });
      expect(res.stdout.trim()).toBe(join(env.home, ".local", "bin", "devd"));
      const profiles = readdirSync(env.home)
        .filter((f) => f.startsWith(".") && f.includes("profile"))
        .map((f) => readFileSync(join(env.home, f), "utf8"));
      const lines = profiles
        .join("\n")
        .split("\n")
        .filter((l) => l.includes(".local/bin"));
      expect(lines).toHaveLength(1);
    },
    BUDGET_MS,
  );

  /** A curl stub that logs each URL, answers the latest redirect and serves the assets from disk. */
  function stubCurl(root: string, bin: string, latest: string, release: string, answer: string) {
    const log = join(root, "curl.log");
    rmSync(join(bin, "curl"));
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
out=; fmt=; url=
while [ $# -gt 0 ]; do
  case "$1" in -o) out=$2; shift ;; -w) fmt=$2; shift ;; -*) ;; *) url=$1 ;; esac
  shift
done
printf '%s\\n' "$url" >> "${log}"
case "$url" in
  */releases/latest) [ -n "$fmt" ] && printf '%s' "${answer}"; [ "${latest}" = ok ] || exit 22; exit 0 ;;
  */releases/download/*) cp "${release}/\${url##*/}" "$out" ;;
  *) exit 22 ;;
esac
`,
      { mode: 0o755 },
    );
    return log;
  }

  const REPO = "example-handle2/devd-next";
  test(
    "no gh, no base URL: the latest redirect and the assets come over https",
    async () => {
      const env = machine(V, smallBinary(V));
      const log = stubCurl(
        env.root,
        env.bin,
        "ok",
        join(env.root, "release", `v${V}`),
        `https://github.com/${REPO}/releases/tag/v${V}`,
      );
      const res = await install(env, "", { ...EXTRA, DEVD_RELEASE_BASE_URL: "" });
      expect(res.code).toBe(0);
      expect(
        (
          await exec({
            cmd: join(env.home, ".devd/bin", V, "devd"),
            args: ["--version"],
            purpose: "test: version",
            timeoutMs: SH_MS,
          })
        ).stdout.trim(),
      ).toBe(V);
      const urls = readFileSync(log, "utf8").split("\n").filter(Boolean);
      expect(urls.length).toBeGreaterThanOrEqual(3);
      for (const u of urls) expect(u).toStartWith("https://");
      expect(sha256(join(env.home, ".devd/bin", V, "devd"))).toBe(
        sha256(join(env.root, "release", `v${V}`, asset())),
      );
    },
    BUDGET_MS,
  );

  const missing: [string, (root: string, bin: string) => Record<string, string>][] = [
    ["a 404", () => ({})],
    [
      "an empty file",
      (root) => {
        writeFileSync(join(root, "release", "latest"), "\n");
        return {};
      },
    ],
    [
      "a redirect that does not end in a tag",
      (root, bin) => {
        stubCurl(root, bin, "ok", join(root, "release"), "https://github.com/x/y/releases");
        return { DEVD_RELEASE_BASE_URL: "" };
      },
    ],
  ];
  for (const [label, setup] of missing) {
    test(
      `${label} for the latest version fails, names the source and installs nothing`,
      async () => {
        const env = machine(V, smallBinary(V));
        const extra = setup(env.root, env.bin);
        const res = await install(env, "", { ...EXTRA, ...extra });
        expect(res.code).not.toBe(0);
        expect(res.output).toContain(
          extra.DEVD_RELEASE_BASE_URL === ""
            ? `https://github.com/${REPO}/releases/latest`
            : `${env.baseUrl}/latest`,
        );
        expect(existsSync(join(env.home, ".devd"))).toBe(false);
        expect(existsSync(join(env.home, ".local"))).toBe(false);
      },
      BUDGET_MS,
    );
  }

  test(
    "an explicit version with a base URL calls neither github.com nor gh",
    async () => {
      const env = machine(V, smallBinary(V));
      const log = join(env.root, "curl.log");
      const ghLog = join(env.root, "gh.log");
      writeFileSync(join(env.bin, "gh"), `#!/bin/sh\necho gh > "${ghLog}"\nexit 1\n`, {
        mode: 0o755,
      });
      const real = realpathSync(join(env.bin, "curl"));
      rmSync(join(env.bin, "curl"));
      writeFileSync(
        join(env.bin, "curl"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${real}" "$@"\n`,
        { mode: 0o755 },
      );
      const res = await install(env, V, EXTRA);
      expect(res.code).toBe(0);
      const text = readFileSync(log, "utf8");
      expect(text).not.toContain("github.com");
      expect(existsSync(ghLog)).toBe(false);
      expect(existsSync(join(env.home, ".devd", "bin", V, "devd"))).toBe(true);
    },
    BUDGET_MS,
  );
});
