import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const TEST_ROOT = join(import.meta.dir, "../..");
const INTEGRATION = join(TEST_ROOT, "integration");
const RESET_TEST = join(INTEGRATION, "cli/verify-reset-stale-binary.test.ts");

/** The helper is loaded inside a test, so a base without it fails by assertion. */
async function loadGateBinary(): Promise<(env: Record<string, string | undefined>) => string> {
  const mod = await import("../../helpers/gate-binary.ts").catch(() => null);
  expect(typeof mod?.gateBinary).toBe("function");
  return (env) => {
    if (mod === null) throw new Error("test/helpers/gate-binary.ts did not load");
    return mod.gateBinary(env);
  };
}

/** Code of a source file with its comments cut out. */
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** A source file by path: the real disk, or a map in a fixture. */
type Reader = (path: string) => string | undefined;

/** What the scan learns of one file, kept so a shared helper is read once. */
type Facts = { spells: boolean; next: string[] };

/** The relative modules a source file imports (static, dynamic or re-exported). */
function relativeImports(src: string, from: string): string[] {
  const out: string[] = [];
  for (const m of code(src).matchAll(/(?:from|import\()\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    if (m[1] !== undefined) out.push(join(dirname(from), m[1]));
  }
  return out;
}

/** The text of the compile flag or option: a spelled-out `--compile`, `compile:` or "compile". */
function spellsCompile(src: string): boolean {
  return /--compile\b|\bcompile\s*:|["']compile["']/.test(code(src));
}

/**
 * The files, from the entry through every relative import it reaches, whose code spells the
 * compile flag. A flag kept in an imported constant or helper is found in that file. A file in
 * `allowed` is not reported and not followed: the shared test helper whose build the gate
 * caches. A flag built at run time from pieces is not seen: this is a text scan.
 */
function compileReach(
  entry: string,
  read: Reader,
  allowed: ReadonlySet<string>,
  facts: Map<string, Facts> = new Map(),
): string[] {
  const seen = new Set<string>();
  const hits: string[] = [];
  const walk = (path: string): void => {
    if (seen.has(path) || allowed.has(path)) return;
    seen.add(path);
    let fact = facts.get(path);
    if (fact === undefined) {
      const src = read(path);
      fact =
        src === undefined
          ? { spells: false, next: [] }
          : { spells: spellsCompile(src), next: relativeImports(src, path) };
      facts.set(path, fact);
    }
    if (fact.spells) hits.push(path);
    for (const next of fact.next) walk(next);
  };
  walk(entry);
  return hits;
}

const HELPER_BUILD = join(TEST_ROOT, "helpers/cli.ts");

test("the compile scan finds a flag in code, in an imported constant and in an imported wrapper", () => {
  const files = new Map<string, string>([
    ["/t/direct.test.ts", 'exec({ args: ["build", "--compile", "x"] });'],
    ["/t/api.test.ts", "await Bun.build({ entrypoints: [], compile: true });"],
    ["/t/flag.ts", 'export const FLAG = "--compile";'],
    ["/t/alias.test.ts", 'import { FLAG } from "./flag.ts";\nrun(["build", FLAG]);'],
    ["/h/build.ts", 'export const build = () => sh("bun build --compile src/cli/main.ts");'],
    ["/h/mid.ts", 'export { build } from "./build.ts";'],
    ["/t/wrapped.test.ts", 'const { build } = await import("../h/mid.ts");\nbuild();'],
    ["/t/cycle.test.ts", 'import "./cycle.test.ts";'],
    ["/t/comment.test.ts", "// bun build --compile\n/** --compile */ const a = 1;"],
  ]);
  const read: Reader = (path) => files.get(path);
  expect(compileReach("/t/direct.test.ts", read, new Set())).toEqual(["/t/direct.test.ts"]);
  expect(compileReach("/t/api.test.ts", read, new Set())).toEqual(["/t/api.test.ts"]);
  expect(compileReach("/t/alias.test.ts", read, new Set())).toEqual(["/t/flag.ts"]);
  expect(compileReach("/t/wrapped.test.ts", read, new Set())).toEqual(["/h/build.ts"]);
  expect(compileReach("/t/wrapped.test.ts", read, new Set(["/h/build.ts"]))).toEqual([]);
  expect(compileReach("/t/cycle.test.ts", read, new Set())).toEqual([]);
  expect(compileReach("/t/comment.test.ts", read, new Set())).toEqual([]);
});

test("no integration test file reaches a compile flag, except through the shared cached helper", () => {
  const cache = new Map<string, string | undefined>();
  const read: Reader = (path) => {
    if (cache.has(path)) return cache.get(path);
    let text: string | undefined;
    for (const candidate of [path, `${path}.ts`]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        text = readFileSync(candidate, "utf8");
        break;
      }
    }
    cache.set(path, text);
    return text;
  };
  const files = readdirSync(INTEGRATION, { recursive: true, encoding: "utf8" }).filter((f) =>
    f.endsWith(".ts"),
  );
  const facts = new Map<string, Facts>();
  const offenders = files.flatMap((f) =>
    compileReach(join(INTEGRATION, f), read, new Set([HELPER_BUILD]), facts).map(
      (hit) => `${f} -> ${hit}`,
    ),
  );
  expect(offenders).toEqual([]);
});

test("gateBinary names DEVD_TEST_BINARY when it is unset, empty or names no file", async () => {
  const gateBinary = await loadGateBinary();
  expect(() => gateBinary({})).toThrow("DEVD_TEST_BINARY is not set");
  expect(() => gateBinary({ DEVD_TEST_BINARY: "" })).toThrow("DEVD_TEST_BINARY is not set");
  const empty = tempDir("gate-binary-");
  const missing = join(empty, "elsewhere", "devd");
  writeFileSync(join(empty, "devd"), "");
  expect(() => gateBinary({ DEVD_TEST_BINARY: missing, DEVD_TEST_RUN_CACHE: empty })).toThrow(
    `no devd binary at ${missing}`,
  );
});

test("gateBinary returns the gate path, not a decoy at the default path, and builds nothing", async () => {
  const gateBinary = await loadGateBinary();
  const cache = tempDir("gate-binary-");
  mkdirSync(join(cache, "sub"));
  writeFileSync(join(cache, "devd"), "");
  writeFileSync(join(cache, "sub", "gate-devd"), "");
  const path = join(cache, "sub", "gate-devd");
  expect(gateBinary({ DEVD_TEST_BINARY: path, DEVD_TEST_RUN_CACHE: cache })).toBe(path);
  expect(readdirSync(cache).sort()).toEqual(["devd", "sub"]);
});

test("the stale-binary reset test runs the gate binary, with no skip", () => {
  const src = code(readFileSync(RESET_TEST, "utf8"));
  expect(src).toMatch(/cmd:\s*gateBinary\(process\.env\)/);
  expect(src).toContain('args: ["verify", "--reset", "A-1"]');
  expect(src).not.toMatch(/buildHostBinary|\.skip|\.todo|skipIf/);
  expect(src).toContain("expired by reset");
  expect(src).toContain("verify.failed");
});

/** Script code with its `#` comment lines cut out. */
function shellCode(src: string): string {
  return src.replace(/^\s*#.*$/gm, "");
}

/** Text a compile spells in code: a flag, a `bun build` call, the build API or its option. */
const COMPILE_TEXT = /--compile\b|\bbun\s+build\b|\bBun\.build\b|\bcompile\s*:/;

/**
 * A script that compiles is allowed under test/integration only when it has a stub hook and
 * the test file that names it sets that hook. The value is the hook's name.
 */
const STUBBED_SCRIPTS: Readonly<Record<string, { hook: string; files: readonly string[] }>> = {
  "scripts/release.sh": {
    hook: "DEVD_RELEASE_BUILD_CMD",
    files: [
      "scripts/release.test.ts",
      "scripts/release-channel-no-verify.test.ts",
      "scripts/release-prerelease.test.ts",
    ],
  },
  "scripts/build-binary.sh": {
    hook: "DEVD_TEST_RUN_BUILD_BUN",
    files: ["scripts/test-run-part5.test.ts", "scripts/binary-autoload.test.ts"],
  },
};

/**
 * Files that run the gate script on a fake tree. The gate only names the compiling build
 * script as its default build command: each of these files stubs that command, never reaches
 * the build, or only reads the script. The `shared devd binary` cases prove the build count.
 */
const GATE_ON_FAKE_TREE: Readonly<Record<string, readonly string[]>> = {
  "scripts/test-run.sh": [
    "scripts/test-run-every-test.test.ts",
    "verify/gate.test.ts",
    "scripts/test-run-part1.test.ts",
    "scripts/test-run-part2.test.ts",
    "scripts/test-run-part3.test.ts",
    "scripts/test-run-part4.test.ts",
    "scripts/test-run-part5.test.ts",
    "scripts/test-run-shm-sweep.test.ts",
    "scripts/test-run-session-tmp.test.ts",
    "scripts/test-run-private-lock-sweep.test.ts",
    "scripts/test-run-reap-next.test.ts",
    "scripts/test-run-attempt-report.test.ts",
    "scripts/test-run-repo-report.test.ts",
    "scripts/test-run-why.test.ts",
    "scripts/test-run-unit-fails-first.test.ts",
    "scripts/test-run-silent-failure.test.ts",
    "scripts/test-run-hook.test.ts",
    "scripts/test-run-slots.test.ts",
    "scripts/test-run-file-jobs.test.ts",
    "scripts/test-run-cpu-share.test.ts",
    "scripts/test-run-unit-args.test.ts",
    "scripts/test-run-fast-refusal.test.ts",
    "scripts/test-run-admission.test.ts",
    "scripts/test-run-binary-cache.test.ts",
    "scripts/test-run-order.test.ts",
    "scripts/test-run-batch.test.ts",
    "scripts/test-run-soft-total.test.ts",
    "verify/gate-stamp.test.ts",
    "helpers/helpers.test.ts",
  ],
};

/**
 * The scripts a test file names, as `scripts/<name>.sh` paths, in its code. A name inside a
 * `Bash(...)` permission string is data, not a run, and is not counted.
 */
function scanText(src: string): string {
  return code(src).replace(/Bash\([^)]*\)/g, "");
}

function namedScripts(src: string): string[] {
  const text = scanText(src);
  return [...new Set([...text.matchAll(/scripts\/[\w.-]+\.sh\b/g)].map((m) => m[0]))];
}

/** The end of the bracket that opens at `open`, or the text length when it never closes. */
function closeOf(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === pairs[text[open] ?? ""] && --depth === 0) return i;
  }
  return text.length;
}

/** The start of the innermost `open` bracket that surrounds a position, or -1. */
function openOf(text: string, at: number, open: string): number {
  const close = { "(": ")", "{": "}", "[": "]" }[open];
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (text[i] === close) depth++;
    else if (text[i] === open && depth-- === 0) return i;
  }
  return -1;
}

/** Whether a call's callee only names the script (a suite title or a file copy), not runs it. */
function namesOnly(text: string, at: number): boolean {
  const open = openOf(text, at, "(");
  return open >= 0 && /\b(?:describe|test|it|copyWhenPresent)\s*$/.test(text.slice(0, open));
}

/** The top-level entries of a `{...}` or `[...]` text, split at commas outside inner brackets. */
function topEntries(text: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let from = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if ("({[".includes(ch)) depth++;
    else if (")}]".includes(ch)) depth--;
    if ((ch === "," && depth === 1) || (depth === 0 && i > 0)) {
      entries.push(text.slice(from, i));
      from = i + 1;
    }
  }
  return entries;
}

/** The value of the object's own top-level `env:` property, or "" when it has none. */
function envOption(object: string): string {
  const entry = topEntries(object).find((e) => /^\s*env\s*:/.test(e));
  return entry === undefined ? "" : entry.slice(entry.indexOf(":") + 1).trim();
}

/**
 * Whether an `env` value is a literal object that sets the hook as a top-level property with a
 * real value, as the last entry of the literal. Any other form fails.
 */
function envLiteralSetsHook(call: string, hook: string): boolean {
  // `childEnv(home, { ... })` is the env helper: its last argument is the literal.
  const env = call.startsWith("childEnv(") ? (topEntries(call.slice(8)).at(-1) ?? "").trim() : call;
  if (!env.startsWith("{")) return false;
  const entries = topEntries(env)
    .map((e) => e.trim())
    .filter((e) => e !== "");
  const key = new RegExp(String.raw`^(?:${hook}|"${hook}"|'${hook}')\s*:\s*([\s\S]*)$`);
  // The hook is the last entry, so no later spread, computed key or duplicate can clear it.
  const value = key.exec(entries.at(-1) ?? "")?.[1]?.trim() ?? "";
  return value !== "" && !/^(?:""|''|``|undefined|null)$/.test(value);
}

/** Whether the exec object that holds the script in its args gives the hook in its `env`. */
function execEnvSetsHook(text: string, at: number, hook: string): boolean {
  const open = openOf(text, at, "{");
  if (open < 0) return false;
  return envLiteralSetsHook(envOption(text.slice(open, closeOf(text, open) + 1)), hook);
}

/** Where a shell command may start inside a line of test code: line start, or after a quote. */
const START = String.raw`(?:^|[\`'"(])\s*`;
const SEPARATOR = /;|&&|\|\||\|/g;
const ENV_PREFIX = String.raw`((?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)*)`;

/** Whether the names in an inline `NAME=value` prefix include the hook. */
function prefixSetsHook(prefix: string, hook: string): boolean {
  return [...prefix.matchAll(/([A-Za-z_]\w*)=/g)].some((m) => m[1] === hook);
}

/**
 * Whether a shell line runs the script at a position with the hook as an inline prefix:
 * `HOOK=x bash scripts/a.sh`. A script kept in a variable counts when every `bash "$var"` of
 * that line has the prefix and there is at least one.
 */
function shellRunSetsHook(line: string, at: number, hook: string): boolean {
  const head = line.slice(0, at);
  const cut = Math.max(-1, ...[...head.matchAll(SEPARATOR)].map((m) => m.index + m[0].length - 1));
  const segment = head.slice(cut + 1);
  const keeps = new RegExp(String.raw`${START}([A-Za-z_]\w*)=["']?[^"'\s]*$`).exec(segment);
  if (keeps?.[1] !== undefined) {
    const call = new RegExp(
      String.raw`(?:^|;|&&|\|\||\|)\s*${ENV_PREFIX}(?:bash|sh)\s+["']?\$\{?${keeps[1]}\b`,
      "g",
    );
    const calls = [...line.matchAll(call)];
    return calls.length > 0 && calls.every((m) => prefixSetsHook(m[1] ?? "", hook));
  }
  const direct = new RegExp(String.raw`${START}${ENV_PREFIX}(?:bash|sh)\s+(?:-\w+\s+)*["']?$`).exec(
    segment,
  );
  return direct !== null && prefixSetsHook(direct[1] ?? "", hook);
}

/**
 * Whether one run of the script gets the hook. A script inside a longer string is a shell
 * command: the hook must be in its inline env prefix. A script that is a whole string is an
 * `args` entry: the hook must be in the `env` option of the same exec object.
 */
function runSetsHook(text: string, at: number, length: number, hook: string): boolean {
  const quote = text[at - 1];
  if ((quote === '"' || quote === "'") && text[at + length] === quote) {
    return namesOnly(text, at) || execEnvSetsHook(text, at, hook);
  }
  const start = text.lastIndexOf("\n", at) + 1;
  const end = text.indexOf("\n", at);
  return shellRunSetsHook(text.slice(start, end < 0 ? text.length : end), at - start, hook);
}

/** Whether every run of the script in the text gets the hook. */
function everyRunSetsHook(text: string, script: string, hook: string): boolean {
  const runs = [...text.matchAll(new RegExp(script.replace(/\./g, "\\."), "g"))];
  return runs.every((m) => runSetsHook(text, m.index, script.length, hook));
}

/** Whether a script compiles, or runs a script that does, found by following the scripts it names. */
function compilesDeep(script: string, readScript: Reader, seen: Set<string>): boolean {
  if (seen.has(script)) return false;
  seen.add(script);
  const text = readScript(script);
  if (text === undefined) return false;
  const body = shellCode(text);
  if (COMPILE_TEXT.test(body)) return true;
  const tokens = [...body.matchAll(/[\w./-]*[\w-]\.sh\b/g)].map((m) => m[0]);
  return tokens
    .flatMap((t) => scriptPaths(script, t))
    .some((n) => compilesDeep(n, readScript, seen));
}

/**
 * The repo paths a `.sh` token in a script may mean. Each form is kept whole and resolved
 * against the script's own dir and the repo root; a path that leaves the repo, or names no file,
 * is dropped by the caller's reader:
 *   ./x.sh   x.sh   ../x.sh   scripts/x.sh      beside the script, or from the repo root
 *   $(dirname $0)/x.sh   "${0%/*}/x.sh"          the token is `/x.sh`: its leading slash is cut
 *   /abs/path/to/repo/scripts/x.sh               every tail after a slash is tried from the root
 */
function scriptPaths(script: string, token: string): string[] {
  const dir = posix.dirname(script);
  const tails = [...token.matchAll(/\//g)].map((m) => token.slice(m.index + 1));
  const forms = [token.replace(/^\/+/, ""), token, ...tails];
  const paths = forms.flatMap((f) => [posix.join(dir, f), posix.normalize(f)]);
  return [...new Set(paths)].filter((p) => !p.startsWith("../") && !p.startsWith("/"));
}

/** What compiles under one integration file: its own code, and each script it names. */
function compileFindings(file: string, src: string, readScript: Reader): string[] {
  const found: string[] = [];
  if (COMPILE_TEXT.test(code(src))) found.push(`${file}: compiles`);
  for (const script of namedScripts(src)) {
    const text = readScript(script);
    if (text === undefined || !compilesDeep(script, readScript, new Set())) continue;
    const direct = COMPILE_TEXT.test(shellCode(text));
    if (!direct && GATE_ON_FAKE_TREE[script]?.includes(file)) continue;
    const stub = STUBBED_SCRIPTS[script];
    if (
      stub === undefined ||
      !stub.files.includes(file) ||
      !everyRunSetsHook(scanText(src), script, stub.hook)
    ) {
      found.push(`${file}: runs ${script}, which compiles`);
    }
  }
  return found;
}

test("the integration scan finds a compile in code and in a script a file names", () => {
  const scripts = new Map([
    ["scripts/a.sh", "# bun build --compile\nbun build --compile x.ts\n"],
    ["scripts/b.sh", "# only a comment: bun build --compile\necho ok\n"],
    ["scripts/release.sh", 'bun build --compile y.ts --outfile "$1"\n'],
  ]);
  const read: Reader = (p) => scripts.get(p);
  expect(compileFindings("f.ts", 'run("bash scripts/a.sh")', read)).toEqual([
    "f.ts: runs scripts/a.sh, which compiles",
  ]);
  expect(compileFindings("f.ts", 'run("bash scripts/b.sh")', read)).toEqual([]);
  expect(compileFindings("f.ts", "await Bun.build({ entrypoints: [] });", read)).toEqual([
    "f.ts: compiles",
  ]);
  expect(compileFindings("f.ts", 'run("bun build x.ts");', read)).toEqual(["f.ts: compiles"]);
  expect(compileFindings("f.ts", "// bun build --compile\nconst a = 1;", read)).toEqual([]);
  expect(compileFindings("f.ts", 'run("scripts/release.sh");', read)).toEqual([
    "f.ts: runs scripts/release.sh, which compiles",
  ]);
  const rel = "scripts/release.test.ts";
  const own = `${rel}: runs scripts/release.sh, which compiles`;
  const exec = (env: string, extra = "") =>
    `await exec({ cmd: "bash", args: ["scripts/release.sh", v], ${extra}env: ${env} });`;
  const hook = "DEVD_RELEASE_BUILD_CMD";
  // The hook in the env option of the run that names the script.
  expect(
    compileFindings(rel, exec(`childEnv(h, { ...base, ...more, ${hook}: "x" })`), read),
  ).toEqual([]);
  expect(
    compileFindings(rel, `${exec(`{ ${hook}: "x" }`)}\n${exec(`{ ${hook}: "y" }`)}`, read),
  ).toEqual([]);
  // The same text in another file, a comment, or a string does not count.
  expect(compileFindings("g.ts", exec(`{ ${hook}: "x" }`), read)).toEqual([
    "g.ts: runs scripts/release.sh, which compiles",
  ]);
  expect(compileFindings(rel, 'run("scripts/release.sh"); // no hook', read)).toEqual([own]);
  expect(
    compileFindings(rel, `run("scripts/release.sh"); expect(out).toContain("${hook}");`, read),
  ).toEqual([own]);
  // An assignment that no run uses, one given to another run, or one outside env does not count.
  expect(compileFindings(rel, `const unused = { ${hook}: "x" };\n${exec("{}")}`, read)).toEqual([
    own,
  ]);
  expect(compileFindings(rel, `${exec("{}")}\n${exec(`{ ${hook}: "x" }`)}`, read)).toEqual([own]);
  expect(compileFindings(rel, exec("{}", `note: { ${hook}: "x" }, `), read)).toEqual([own]);
  expect(compileFindings(rel, exec("base", `opts: { env: { ${hook}: "x" } }, `), read)).toEqual([
    own,
  ]);
  expect(
    compileFindings(rel, `await exec({ args: ["scripts/release.sh", "${hook}=x"] });`, read),
  ).toEqual([own]);
  // Only a literal env with the hook as a live top-level property, set last, counts.
  const bad = [
    `childEnv(h, base)`,
    `childEnv(h, { ${hook}: "x", ...extra })`,
    `other(h, { ${hook}: "x" })`,
    `{ nested: { ${hook}: "x" } }`,
    `{ ${hook}: "x", ...extra }`,
    `{ ${hook}: "x", [name]: "" }`,
    `{ ${hook}: "x", ["${hook}"]: undefined }`,
    `{ ${hook}: "x", ${hook}: "" }`,
    `{ ${hook}: "" }`,
    `{ ${hook}: undefined }`,
    `{ "${hook}": null }`,
  ];
  for (const env of bad) expect(compileFindings(rel, exec(env), read)).toEqual([own]);
  expect(compileFindings(rel, exec(`{ ...base, "${hook}": cmd }`), read)).toEqual([]);
  // A suite title or a file copy names the script without running it.
  expect(compileFindings(rel, 'describe("scripts/release.sh", () => {});', read)).toEqual([]);
  // A shell line needs the hook as an inline prefix of the command that runs the script.
  const sh = "scripts/test-run-part5.test.ts";
  const bin = "scripts/build-binary.sh";
  const binOwn = `${sh}: runs ${bin}, which compiles`;
  const bins = new Map([[bin, "bun build --compile x.ts\n"]]);
  const readBin: Reader = (p) => bins.get(p);
  const b = "DEVD_TEST_RUN_BUILD_BUN";
  expect(compileFindings(sh, `run(\`${b}=x bash ${bin} out\`);`, readBin)).toEqual([]);
  expect(compileFindings(sh, `run(\`A=1 ${b}="$R" bash ${bin} out\`);`, readBin)).toEqual([]);
  expect(
    compileFindings(sh, `run(\`s="$PWD/${bin}"; cd d && ${b}=x bash "$s" o\`);`, readBin),
  ).toEqual([]);
  expect(compileFindings(sh, `run(\`bash ${bin} out\`);`, readBin)).toEqual([binOwn]);
  expect(compileFindings(sh, `run(\`${b}=x; bash ${bin} out\`);`, readBin)).toEqual([binOwn]);
  expect(compileFindings(sh, `run(\`echo ${b}=x && bash ${bin} out\`);`, readBin)).toEqual([
    binOwn,
  ]);
  expect(
    compileFindings(sh, `run(\`s="$PWD/${bin}"; ${b}=x true; bash "$s" o\`);`, readBin),
  ).toEqual([binOwn]);
  expect(compileFindings(sh, `run(\`s="$PWD/${bin}"; echo hi\`);`, readBin)).toEqual([binOwn]);
});

test("the scan follows a wrapper script to the compile and survives a cycle", () => {
  const scripts = new Map([
    ["scripts/wrap.sh", "bash scripts/inner.sh\n"],
    ["scripts/inner.sh", "bun build --compile x.ts\n"],
    ["scripts/sib1.sh", 'bash "$(dirname "$0")/sib2.sh"\n'],
    ["scripts/sib2.sh", "./inner.sh\n"],
    ["scripts/sib3.sh", "bash sib2.sh\n"],
    ["scripts/up.sh", "bash lib/up.sh\n"],
    ["scripts/lib/up.sh", "bash ../inner.sh\n"],
    ["scripts/abs.sh", "bash /srv/repo/scripts/inner.sh\n"],
    ["scripts/ping.sh", "bash scripts/pong.sh\n"],
    ["scripts/pong.sh", "bash scripts/ping.sh\n"],
    ["scripts/cyc.sh", "bash scripts/cyc.sh\nbash scripts/inner.sh\n"],
  ]);
  const read: Reader = (p) => scripts.get(p);
  expect(compileFindings("f.ts", 'run("scripts/wrap.sh");', read)).toEqual([
    "f.ts: runs scripts/wrap.sh, which compiles",
  ]);
  for (const name of ["sib1", "sib3", "up", "abs"]) {
    expect(compileFindings("f.ts", `run("scripts/${name}.sh");`, read)).toEqual([
      `f.ts: runs scripts/${name}.sh, which compiles`,
    ]);
  }
  expect(compileFindings("f.ts", 'run("scripts/ping.sh");', read)).toEqual([]);
  expect(compileFindings("f.ts", 'run("scripts/cyc.sh");', read)).toEqual([
    "f.ts: runs scripts/cyc.sh, which compiles",
  ]);
});

test("no file under test/integration compiles or runs a script that compiles", () => {
  const repo = join(TEST_ROOT, "..");
  const readScript: Reader = (p) => {
    const path = join(repo, p);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
  const files = readdirSync(INTEGRATION, { recursive: true, encoding: "utf8" }).filter((f) =>
    f.endsWith(".ts"),
  );
  expect(files.length).toBeGreaterThan(50);
  const offenders = files.flatMap((f) =>
    compileFindings(f, readFileSync(join(INTEGRATION, f), "utf8"), readScript),
  );
  expect(offenders).toEqual([]);
});

/**
 * How many times the code of a gate script names the build script, by its path or by its
 * base name, so a call through a variable or a wrapper is still one more name.
 */
function buildCalls(src: string): number {
  return shellCode(src).split("build-binary").length - 1;
}

test("the gate script calls scripts/build-binary.sh exactly once", () => {
  const gate = readFileSync(join(TEST_ROOT, "../scripts/test-run.sh"), "utf8");
  expect(buildCalls(gate)).toBe(1);
  expect(buildCalls(`${gate}\nbash scripts/build-binary.sh "$x"\n`)).toBe(2);
  expect(buildCalls(`${gate}\n# bash scripts/build-binary.sh\n`)).toBe(1);
  expect(buildCalls(`${gate}\nb=build-binary.sh; bash "scripts/$b" "$x"\n`)).toBe(2);
});

test("no integration file other than the gate's own tests reads the default binary path or the gate's cache", () => {
  const own = new Set([1, 2, 3, 4, 5].map((n) => `scripts/test-run-part${n}.test.ts`));
  const files = readdirSync(INTEGRATION, { recursive: true, encoding: "utf8" }).filter(
    (f) => f.endsWith(".ts") && !own.has(f),
  );
  const offenders = files.filter((f) =>
    /DEVD_TEST_RUN_CACHE|DEVD_TEST_RUN_BINARY/.test(
      code(readFileSync(join(INTEGRATION, f), "utf8")),
    ),
  );
  expect(offenders).toEqual([]);
});
