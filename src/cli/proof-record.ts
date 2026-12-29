import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { CardRef } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { ProofInput, Store } from "../core/store.ts";
import { scrubSecrets, secretsOfSession, storedOutput } from "../core/verifier-secrets.ts";
import { repoEnvironment } from "../pmv/landed-env.ts";
import { environmentName } from "../sessions/satisfied.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { callerCard, environmentShown } from "./done.ts";
import { hqCallOf, hqStore } from "./hq-call.ts";
import { HQ_OPS } from "./hq-ops.ts";
import { openSessionDeps } from "./sessions.ts";

const USAGE = `usage: devd proof record --card <id> --criterion <n> --verdict PASS|FAIL --evidence <text> [--command <text> --output <text>|--output-file <path>] [--environment installed|web]

  record   store your proof of one numbered criterion of the card, against the commit
           checked out in the current directory. Only the newest proof of a criterion
           counts, so record it again after a change. devd done --already-satisfied reads
           these proofs. A PASS needs --command (what you ran) and its output as printed,
           from --output or --output-file; both are stored, secrets removed, the last 8000
           characters of the output. A FAIL needs neither. --environment names where a [post-deploy] criterion was run: the
           devd installed on HQ ("installed", only on HQ) or the deployed web origin ("web").
`;

const FLAG_SPEC: ParseArgsOptionsConfig = {
  card: { type: "string" },
  criterion: { type: "string" },
  verdict: { type: "string" },
  evidence: { type: "string" },
  command: { type: "string" },
  output: { type: "string" },
  "output-file": { type: "string" },
  environment: { type: "string" },
};

const Flags = z.strictObject({
  card: CardRef.optional(),
  criterion: z.string().regex(/^[1-9]\d*$/, "--criterion is a criterion number"),
  verdict: z.enum(["PASS", "FAIL"]),
  evidence: z.string().trim().min(1),
  command: z.string().optional(),
  output: z.string().optional(),
  "output-file": z.string().optional(),
  environment: z.enum(["installed", "web"]).optional(),
});

/** The commit checked out in `cwd`, or why it cannot be read. */
async function headOf(deps: CliDeps): Promise<Result<string, string>> {
  const git = deps.git({ clock: deps.clock, logger: { log: () => {} }, env: {} });
  const res = await git({ cwd: deps.cwd, args: ["rev-parse", "HEAD"], timeoutMs: 20_000 });
  if (!res.ok) return err(res.error);
  const head = res.value.stdout.trim();
  return res.value.exitCode === 0 && head !== ""
    ? ok(head)
    : err(`${deps.cwd} is not a git worktree with a commit`);
}

/**
 * Why a proof may not name `environment`, or null. The label is a claim, so it is checked when
 * the proof is recorded: the repo's own environment must be that kind and must run `commit`.
 */
async function environmentRefusal(
  environment: "installed" | "web" | undefined,
  commit: string,
  deps: CliDeps,
): Promise<string | null> {
  if (environment === undefined) return null;
  const found = repoEnvironment(deps.cwd);
  if (!found.ok) return found.error;
  if (found.value === undefined) return "the repo has no pmv_environment";
  if (environmentName(found.value) !== environment)
    return `the repo's environment is ${environmentName(found.value)}, not ${environment}`;
  const git = deps.git({ clock: deps.clock, logger: { log: () => {} }, env: {} });
  const shown = await environmentShown(deps, git)(found.value, commit, deps.cwd);
  return shown === "yes"
    ? null
    : `the ${environment} environment does not show ${commit.slice(0, 12)} (${shown}); record this proof after it runs that commit`;
}

/** The text of `--output` or of the `--output-file`, or why it cannot be read. */
function outputText(
  flags: z.infer<typeof Flags>,
  deps: CliDeps,
): Result<string | undefined, string> {
  const file = flags["output-file"];
  if (file === undefined) return ok(flags.output);
  if (flags.output !== undefined) return err("give --output or --output-file, not both");
  try {
    return ok(readFileSync(isAbsolute(file) ? file : resolve(deps.cwd, file), "utf8"));
  } catch (e) {
    return err(`cannot read --output-file: ${e instanceof Error ? e.message : e}`);
  }
}

/** The text when it holds more than white space. */
function filled(text: string | undefined): string | undefined {
  return text === undefined || text.trim() === "" ? undefined : text;
}

/** The command and output a proof holds, or why a PASS lacks them. */
function claimOf(
  flags: z.infer<typeof Flags>,
  deps: CliDeps,
): Result<{ command?: string; output?: string }, string> {
  const read = outputText(flags, deps);
  if (!read.ok) return read;
  const output = filled(read.value);
  const command = filled(flags.command);
  if (flags.verdict === "PASS" && command === undefined)
    return err("a PASS proof needs a non-empty --command");
  if (flags.verdict === "PASS" && output === undefined)
    return err("a PASS proof needs a non-empty --output or --output-file");
  const secrets = secretsOfSession(deps.env);
  return ok({
    ...(command === undefined ? {} : { command: scrubSecrets(command, secrets) }),
    ...(output === undefined ? {} : { output: storedOutput(output, secrets) }),
  });
}

/** The proof `devd proof record` stores, or why it cannot be made. */
async function proofOf(
  flags: z.infer<typeof Flags>,
  store: Store,
  deps: CliDeps,
): Promise<Result<ProofInput, string>> {
  const who = callerCard(store, deps.env, flags.card);
  if (!who.ok) return err(who.error);
  const claim = claimOf(flags, deps);
  if (!claim.ok) return claim;
  const head = await headOf(deps);
  if (!head.ok) return head;
  const placed = await environmentRefusal(flags.environment, head.value, deps);
  if (placed !== null) return err(placed);
  return ok({
    card: who.card,
    criterion: Number(flags.criterion),
    verdict: flags.verdict,
    commit: head.value,
    evidence: scrubSecrets(flags.evidence, secretsOfSession(deps.env)),
    ...claim.value,
    ...(flags.environment === undefined ? {} : { environment: flags.environment }),
    ...(who.from === null ? {} : { session: who.from }),
  });
}

/** Stores the proof here, or on HQ when this machine is a worker; null when stored. */
async function storeProof(proof: ProofInput, store: Store, deps: CliDeps): Promise<string | null> {
  const call = hqCallOf(deps);
  if (call === null) {
    store.recordProof(proof);
    return null;
  }
  const sent = await hqStore(call, deps.clock, HQ_OPS, "recordProof", proof);
  return sent.ok ? null : `could not record on HQ: ${sent.error.message}`;
}

/** `devd proof record`. */
export async function proofCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args[0] !== "record") {
    if (args[0] === "--help" || args[0] === "-h") {
      deps.out(USAGE);
      return EXIT_OK;
    }
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const parsed = parseCommand(args.slice(1), FLAG_SPEC, Flags, z.tuple([]));
  if (!parsed.ok) {
    deps.err(`devd proof record: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const flags = parsed.value.flags;
  if (flags.environment === "installed" && hqCallOf(deps) !== null) {
    deps.err("devd proof record: the installed environment is HQ: run it there\n");
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "proof");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const { store } = opened.value;
  try {
    const proof = await proofOf(flags, store, deps);
    if (!proof.ok) {
      deps.err(`devd proof record: ${proof.error}\n`);
      return EXIT_USAGE;
    }
    const failed = await storeProof(proof.value, store, deps);
    if (failed !== null) {
      deps.err(`devd proof record: ${failed}\n`);
      return EXIT_FAIL;
    }
    const { criterion, verdict, commit } = proof.value;
    deps.out(`proof recorded: criterion ${criterion} ${verdict} at ${commit.slice(0, 12)}\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}
