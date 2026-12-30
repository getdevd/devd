/**
 * What the public tree keeps under scripts/ and docs/, and the checks on it. The test of the
 * public tree and scripts/public-tree-check.ts read these lists. A card that adds a script or a
 * document adds it here.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** The scripts that the build, the gates, the release, the install and the trial harness use. */
export const KEEP_SCRIPTS: readonly string[] = [
  "scripts/install.sh",
  "scripts/shard.ts",
  "scripts/readme-card-check.ts",
  "scripts/zsh-path-check.sh",
  "scripts/missing-xz-check.sh",
  "scripts/released-copy-check.sh",
  "scripts/limit-hold-chain-check.ts",
  "scripts/other-repo-verifier-check.ts",
  "scripts/logged-out-worker-check.ts",
  "scripts/verifier-start-check.ts",
  "scripts/mac-trust-check.ts",
  "scripts/cos-new-conversation-check.ts",
  "scripts/init-bypass-consent-check.ts",
  "scripts/cos-first-message-check.ts",
  "scripts/cos-card-question-check.ts",
  "scripts/quiet-start-check.ts",
  "scripts/git-binding-check.ts",
  "scripts/fix-check-default-check.ts",
  "scripts/groom-milestone-check.ts",
  "scripts/ship-wait-check.ts",
  "scripts/groom-restore-check.ts",
  "scripts/groom-drop-criterion-check.ts",
  "scripts/detach-home-check.ts",
  "scripts/first-card-check.ts",
  "scripts/trust-prompt-check.ts",
  "scripts/plain-card-check.ts",
  "scripts/card-list-backlog-check.ts",
  "scripts/stuck-card-check.ts",
  "scripts/repo-add-no-connection-check.ts",
  "scripts/todo-review-check.ts",
  "scripts/launch-stop-check.ts",
  "scripts/running-sessions-check.ts",
  "scripts/disk-free-check.ts",
  "scripts/timer-accuracy-check.ts",
  "scripts/dotted-name-check.ts",
  "scripts/chief-name-check.ts",
  "scripts/named-pane-wake-check.ts",
  "scripts/repo-add-existing-check.ts",
  "scripts/init-chief-name-check.ts",
  "scripts/mac-poll-limit-check.ts",
  "scripts/codex-probe-check.ts",
  "scripts/amend-publish-check.ts",
  "scripts/launch-proof-report.ts",
  "scripts/launch-proof-report-check.ts",
  "scripts/release.sh",
  "scripts/release-stable.sh",
  "scripts/build-binary.sh",
  "scripts/install-dev-tools.sh",
  "scripts/disk-cleanup.sh",
  "scripts/cleanup-in-use-check.sh",
  "scripts/personal-cleanup-check.ts",
  "scripts/lint.sh",
  "scripts/lint-owner-scan.sh",
  "scripts/owner-scan.sh",
  "scripts/owner-scan.rules.example",
  "scripts/audit.sh",
  "scripts/dco-check.sh",
  "scripts/test-run.sh",
  "scripts/test-gate.sh",
  "scripts/test-gate.ts",
  "scripts/gate-limits.ts",
  "scripts/gate-stamp.ts",
  "scripts/public-tree-check.ts",
  "scripts/owner-kinds-check.ts",
  "scripts/groom-limit-check.ts",
  "scripts/preflight-correct-check.ts",
  "scripts/preflight-repo-gate-check.ts",
  "scripts/preflight-false-access-check.ts",
  "scripts/stall-done-check.ts",
  "scripts/unsent-text-check.ts",
  "scripts/cos-stuck-check.ts",
  "scripts/cos-refused-wake-check.ts",
  "scripts/poll-overlap-check.ts",
  "scripts/verifier-idle-check.ts",
  "scripts/neutral-values-check.ts",
  "scripts/wait-own-job-check.ts",
  "scripts/readme-permissions-check.ts",
];

/** Every file under this folder is kept. */
const KEEP_SCRIPT_FOLDERS: readonly string[] = ["scripts/e2e/"];

/** The documents that the product or its tests read as documentation. */
export const KEEP_DOCS: readonly string[] = [
  "docs/network.md",
  "docs/network.json",
  "docs/hq-operations.md",
  "docs/outcome-events.md",
  "docs/disk-cleanup.md",
  "docs/messages.md",
  "docs/model-contracts.md",
  "docs/vm-start.md",
  "docs/role-prompt-standard.md",
  "docs/engineer-env.md",
  "docs/spec-review-evidence.md",
  "docs/offline-escalation-report.md",
  "docs/em-evals.md",
  "docs/tl-evals.md",
  "docs/engineer-evals.md",
];

/** The files of `files` (paths from the repo root) that are on no keep list. */
export function outsideLists(files: readonly string[]): string[] {
  return files.filter((f) => {
    if (f.startsWith("scripts/"))
      return !KEEP_SCRIPTS.includes(f) && !KEEP_SCRIPT_FOLDERS.some((d) => f.startsWith(d));
    if (f.startsWith("docs/")) return !KEEP_DOCS.includes(f);
    return false;
  });
}

/** Every file under `dir` of `root`, as paths from `root`, sorted. A missing folder has none. */
export function filesUnder(root: string, dir: string): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => relative(root, join(e.parentPath, e.name)))
    .sort();
}

/** A script or doc path with a file extension, as written in a product file. */
const NAMED_PATH = /(?<![\w-])((?:scripts|docs)\/[\w./-]*[\w-]\.[A-Za-z0-9]+)/g;

/** The script and doc paths that `text` names, each once. */
export function namedPaths(text: string): string[] {
  return [...new Set([...text.matchAll(NAMED_PATH)].map((m) => m[1] ?? ""))];
}

/** A named path exists at the repo root or under test/integration/. */
function nameExists(root: string, path: string): boolean {
  return existsSync(join(root, path)) || existsSync(join(root, "test/integration", path));
}

/** The product files that must name only files that exist, as paths from `root`. */
function productFiles(root: string): string[] {
  const folders = ["src", "roles", "plugin", "lint", "checks", ".github"];
  const rootFiles = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isFile() && (e.name.endsWith(".md") || e.name === "THIRD_PARTY_NOTICES"))
    .map((e) => e.name);
  const kept = [
    ...KEEP_SCRIPTS,
    ...filesUnder(root, "scripts").filter((f) => KEEP_SCRIPT_FOLDERS.some((d) => f.startsWith(d))),
  ].filter((f) => existsSync(join(root, f)));
  return [
    ...folders.flatMap((d) => filesUnder(root, d)),
    ...rootFiles,
    "package.json",
    "knip.json",
    "tsconfig.json",
    ...kept,
  ].filter((f) => existsSync(join(root, f)) && statSync(join(root, f)).size < 5_000_000);
}

/** The `scripts/` and `docs/` paths that product files name and that exist nowhere. */
export function missingNames(root: string): { file: string; name: string }[] {
  const found: { file: string; name: string }[] = [];
  for (const file of productFiles(root)) {
    const text = readFileSync(join(root, file), "utf8");
    for (const name of namedPaths(text)) if (!nameExists(root, name)) found.push({ file, name });
  }
  return found;
}

/** A relative import or dynamic import whose target has `scripts/` in its path. */
const SCRIPT_IMPORT =
  /(?:from\s*|import\s*\(\s*|import\s+)["'](\.{1,2}\/(?:[^"']*\/)?scripts\/[^"']+)["']/g;

/** The relative imports of a script in the tests that do not resolve to a file, as `file: import`. */
export function brokenScriptImports(root: string): string[] {
  const broken: string[] = [];
  for (const file of filesUnder(root, "test").filter((f) => /\.(ts|sh)$/.test(f))) {
    const text = readFileSync(join(root, file), "utf8");
    for (const m of text.matchAll(SCRIPT_IMPORT)) {
      const target = resolve(dirname(join(root, file)), m[1] ?? "");
      if (!existsSync(target)) broken.push(`${file}: ${m[1]}`);
    }
  }
  return broken;
}
