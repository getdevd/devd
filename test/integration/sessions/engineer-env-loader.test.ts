import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ENGINEER_ENV_FILE,
  engineerEnvLoader,
  secretLoader,
} from "../../../src/sessions/claude/launch.ts";
import {
  CREDENTIAL_VARIABLES,
  DEVD_VARIABLES,
  PASSED_NAMES,
} from "../../../src/sessions/runner.ts";
import { exec } from "../../helpers/cli.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PATH = "/usr/bin:/bin";
const LOADER = engineerEnvLoader();

/** A temp HOME with `.devd`; `file` writes the engineer file with a mode. */
function home() {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  const path = join(dir, ENGINEER_ENV_FILE);
  const file = (text: string, mode = 0o600) => {
    writeFileSync(path, text);
    chmodSync(path, mode);
  };
  return { dir, path, file };
}

/** Runs `argv` and returns its exit code and stdout. */
async function sh(argv: readonly string[], env: Record<string, string>, cwd: string) {
  const [cmd = "sh", ...args] = argv;
  const res = await exec({
    cmd,
    args,
    env,
    cwd,
    purpose: "test: engineer env loader",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 20_000,
  });
  return { code: res.exitCode, stdout: res.stdout };
}

/** Runs `env` behind `prefix` and returns what it printed, as a map, and the exit code. */
async function envOf(prefix: readonly string[], env: Record<string, string>, cwd: string) {
  const { code, stdout } = await sh([...prefix, "env"], env, cwd);
  const seen = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) seen.set(line.slice(0, at), line.slice(at + 1));
  }
  return { seen, code };
}

/** The same shell with no loader script: what the shell itself adds is in both runs. */
const PLAIN = ["sh", "-c", 'exec "$@"', "plain"];

describe("the loader, run by sh", () => {
  test("adds the allowed lines as literal text and skips the rest", async () => {
    const h = home();
    const literal = "$(touch marker) `touch marker`";
    h.file(
      [
        "A=1",
        "export B=two words",
        `C=${literal}`,
        "# a comment",
        "",
        "DEVD_ROLE=tl",
        "DEVD_NEW=x",
        "ANTHROPIC_API_KEY=k",
        "PATH=/x",
        "CLAUDE_CONFIG_DIR=/x",
        "XDG_CONFIG_HOME=/x",
        "1BAD=x",
        "BAD NAME=x",
        "NOEQUALS",
        "",
      ].join("\n"),
    );
    const { seen, code } = await envOf(LOADER, { HOME: h.dir, PATH, DEVD_ROLE: "engineer" }, h.dir);
    expect(code).toBe(0);
    expect(seen.get("A")).toBe("1");
    expect(seen.get("B")).toBe("two words");
    expect(seen.get("C")).toBe(literal);
    expect(seen.get("DEVD_ROLE")).toBe("engineer");
    expect(seen.get("PATH")).toBe(PATH);
    for (const name of [
      "DEVD_NEW",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CONFIG_DIR",
      "XDG_CONFIG_HOME",
      "1BAD",
      "BAD NAME",
      "NOEQUALS",
    ])
      expect(seen.has(name)).toBe(false);
    expect(existsSync(join(h.dir, "marker"))).toBe(false);
  });

  test("the exit code is that of the command", async () => {
    const h = home();
    h.file("A=1\n");
    const res = await sh([...LOADER, "sh", "-c", 'exit "$A$A"'], { HOME: h.dir, PATH }, h.dir);
    expect(res.code).toBe(11);
  });

  test("a last line with no newline is read", async () => {
    const h = home();
    h.file("A=1\nZ=last");
    expect((await envOf(LOADER, { HOME: h.dir, PATH }, h.dir)).seen.get("Z")).toBe("last");
  });

  test("no reserved name can be set or changed from the file", async () => {
    const h = home();
    const names = [...PASSED_NAMES, ...CREDENTIAL_VARIABLES, ...DEVD_VARIABLES];
    h.file(`${names.map((n) => `${n}=from-file`).join("\n")}\n`);
    const { seen, code } = await envOf(LOADER, { HOME: h.dir, PATH }, h.dir);
    expect(code).toBe(0);
    expect(seen.get("HOME")).toBe(h.dir);
    expect(seen.get("PATH")).toBe(PATH);
    expect([...seen.values()]).not.toContain("from-file");
    expect(names.length).toBeGreaterThan(30);
  });

  // Each shell on this machine runs the same script: dash and bash keep different names.
  const shells = ["sh", "dash", "bash"].filter(
    (s) => s === "sh" || existsSync(`/bin/${s}`) || existsSync(`/usr/bin/${s}`),
  );
  for (const shell of shells) {
    const loader = [shell, ...LOADER.slice(1)];
    test(`${shell}: a name the shell cannot hold unchanged is skipped; the launch goes on`, async () => {
      const h = home();
      const special = { OPTIND: "not a number", UID: "literal", PPID: "p", RANDOM: "r", IFS: "x" };
      const lines = Object.entries(special).map(([n, v]) => `${n}=${v}`);
      h.file([...lines, "A=1", "A=2", ""].join("\n"));
      const { seen, code } = await envOf(loader, { HOME: h.dir, PATH }, h.dir);
      expect(code).toBe(0);
      // Which names a shell keeps differs by shell: each is absent or holds the file's text.
      for (const [n, v] of Object.entries(special)) expect([undefined, v]).toContain(seen.get(n));
      expect(seen.get("IFS")).toBe("x");
      expect(seen.get("A")).toBe("2");
    });

    test(`${shell}: the command's words are unchanged and hold no value of the file`, async () => {
      const h = home();
      h.file("A=secret-value\nB=other-secret\n");
      const words = ["sh", "-c", 'printf "%s|" "$0" "$@"; printf "%s" "$A$B"', "w0", "a b", ""];
      const res = await sh([...loader, ...words], { HOME: h.dir, PATH }, h.dir);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("w0|a b||secret-valueother-secret");
    });

    test(`${shell}: a caller value with a line like a name does not hide the name`, async () => {
      const h = home();
      h.file("A=1\nB=2\n");
      const env = { HOME: h.dir, PATH, NOTE: "first\nA=inside\nB", C: "\nB=x" };
      // Read by name: the lines of `env` cannot tell a name from a line of a value.
      const res = await sh([...loader, "sh", "-c", 'printf "%s|%s" "$A" "$B"'], env, h.dir);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("1|2");
    });
  }

  test("a name already set keeps its value", async () => {
    const h = home();
    h.file("A=file\n");
    expect((await envOf(LOADER, { HOME: h.dir, PATH, A: "caller" }, h.dir)).seen.get("A")).toBe(
      "caller",
    );
  });

  const unused: [string, (h: ReturnType<typeof home>) => void, boolean][] = [
    ["no file", () => {}, false],
    ["a directory at the path", (h) => mkdirSync(h.path), false],
    ["a mode-000 file", (h) => h.file("A=1\n", 0o000), true],
    ["a mode-666 file", (h) => h.file("A=1\n", 0o666), false],
    ["a mode-620 file", (h) => h.file("A=1\n", 0o620), false],
    [
      "a symbolic link to a good file",
      (h) => {
        const real = join(h.dir, "real.env");
        writeFileSync(real, "A=1\n", { mode: 0o600 });
        symlinkSync(real, h.path);
      },
      false,
    ],
  ];
  for (const [name, make, needsUser] of unused) {
    test.skipIf(needsUser && process.getuid?.() === 0)(
      `${name}: the environment is unchanged and the command runs`,
      async () => {
        const h = home();
        make(h);
        const env = { HOME: h.dir, PATH };
        const got = await envOf(LOADER, env, h.dir);
        expect(got.code).toBe(0);
        expect(got.seen.has("A")).toBe(false);
        expect([...got.seen].sort()).toEqual([...(await envOf(PLAIN, env, h.dir)).seen].sort());
      },
    );
  }

  test("the session secret comes from the secret file, not from the engineer file", async () => {
    const h = home();
    h.file("DEVD_SESSION_SECRET=x\nA=1\n");
    const secretPath = join(h.dir, "secret");
    writeFileSync(secretPath, "real-secret", { mode: 0o600 });
    const { seen, code } = await envOf(
      [...secretLoader(secretPath), ...LOADER],
      { HOME: h.dir, PATH },
      h.dir,
    );
    expect(code).toBe(0);
    expect(seen.get("DEVD_SESSION_SECRET")).toBe("real-secret");
    expect(seen.get("A")).toBe("1");
    expect(existsSync(secretPath)).toBe(false);
  });

  test("the file is read at each run", async () => {
    const h = home();
    const env = { HOME: h.dir, PATH };
    h.file("A=first\n");
    expect((await envOf(LOADER, env, h.dir)).seen.get("A")).toBe("first");
    h.file("A=second\n");
    expect((await envOf(LOADER, env, h.dir)).seen.get("A")).toBe("second");
  });
});
