import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import autonomy from "../../roles/autonomy.md" with { type: "text" };
import chiefOfStaff from "../../roles/chief-of-staff.md" with { type: "text" };
import chiefOfStaffAlone from "../../roles/chief-of-staff-alone.md" with { type: "text" };
import em from "../../roles/em.md" with { type: "text" };
import emReference from "../../roles/em-reference.md" with { type: "text" };
import engineer from "../../roles/engineer.md" with { type: "text" };
import engineerReference from "../../roles/engineer-reference.md" with { type: "text" };
import environmentRecovery from "../../roles/environment-recovery.md" with { type: "text" };
import operatorFirst from "../../roles/operator-first.md" with { type: "text" };
import planner from "../../roles/planner.md" with { type: "text" };
import release from "../../roles/release.md" with { type: "text" };
import releaseAuto from "../../roles/release-auto.md" with { type: "text" };
import releaseMerge from "../../roles/release-merge.md" with { type: "text" };
import releaseWorker from "../../roles/release-worker.md" with { type: "text" };
import retro from "../../roles/retro.md" with { type: "text" };
import tester from "../../roles/tester.md" with { type: "text" };
import tl from "../../roles/tl.md" with { type: "text" };
import tlReference from "../../roles/tl-reference.md" with { type: "text" };
import tlScan from "../../roles/tl-scan.md" with { type: "text" };
import verifier from "../../roles/verifier.md" with { type: "text" };
import verifierRehearse from "../../roles/verifier-rehearse.md" with { type: "text" };
import {
  chiefAlone,
  loadConfig,
  loadRepoConfig,
  type ReleaseAuthority,
  type ReleaseMode,
  type RepoConfig,
  repoConfigPath,
} from "../core/config.ts";

/** The one-shot verifier of `devd pmv`: not a session role, so it has no row in the store. */
export const VERIFIER_PROMPT: string = verifier;

/** The role text of a rehearsal session: the verifier role, and the rehearse section that `verifier.md` has no room for. */
export const REHEARSAL_PROMPT: string = `${verifier.trimEnd()}\n\n${verifierRehearse}`;

/** The role text of the one-shot release worker of `devd release exec`. */
export const RELEASE_WORKER_PROMPT: string = releaseWorker;

/**
 * `tl.md` is at its size cap, so the release recipe is its own file, appended to the TL prompt
 * only. The "Proceed without asking" section is one file shared by every session role, appended
 * last, so the owner edits it in one place. Each part ends with a newline, so `\n` leaves a
 * blank line between parts.
 */
const RELEASE_TEXT: Readonly<Record<ReleaseMode, string>> = {
  ask: release,
  auto: releaseAuto,
  merge: releaseMerge,
};

/** The release settings that shape the generated release instructions. */
export interface ReleasePolicy {
  mode: ReleaseMode;
  authority: ReleaseAuthority;
  staging_command?: readonly string[] | undefined;
}

/**
 * The staging command a session runs. Only mode `ask` has one: in mode `auto` or `merge` the
 * tick runs the command in code, so no prompt names it.
 */
const sessionStaging = (policy: ReleasePolicy): readonly string[] | undefined =>
  policy.mode === "ask" ? policy.staging_command : undefined;

/**
 * The release authority and staging step for `mode`, as text for the EM. The text is added to
 * the TL prompt after the mode's recipe and to the EM prompt.
 */
export function releaseInstructions(policy: ReleasePolicy): string {
  const { mode, authority } = policy;
  const staging = sessionStaging(policy);
  const what = mode === "merge" ? "the merge to main" : "the release or the merge to main";
  const lines = [
    "## Release authority",
    "",
    authority === "em"
      ? `This repo's \`release.authority\` is \`em\` (release.mode ${mode}). The EM decides ${what} and does not ask the owner. This replaces any other rule that sends a release or merge question to the owner.`
      : `This repo's \`release.authority\` is \`owner\` (release.mode ${mode}). The EM asks the owner before ${what}.`,
  ];
  if (staging !== undefined) {
    lines.push(
      "",
      "## Staging deploy",
      "",
      `Order: 1. Merge. 2. Run the staging command \`${JSON.stringify(staging)}\`.`,
      "If the merge fails, stop, tell the TL, and do not run the staging command.",
    );
  }
  return `${lines.join("\n")}\n`;
}

const BODY: Readonly<Record<"em" | "engineer", string>> = { em, engineer };

/** The EM's persona when `em-persona.md` is missing, empty or unreadable. */
export const EM_PERSONA_DEFAULT =
  "Your name is Kai. Use they/them for yourself. Write like a calm, direct colleague in a chat app. Use plain words and short sentences. Add no tags, and no card ids unless the owner asks for one.";

/**
 * The persona text in `file`, trimmed. Any problem reading it gives the default: a persona
 * problem never stops an EM start.
 */
function personaOf(file: string): string {
  try {
    return readFileSync(file, "utf8").trim() || EM_PERSONA_DEFAULT;
  } catch {
    return EM_PERSONA_DEFAULT;
  }
}

/**
 * The text files an Engineer prompt is made of, by file name, in order. The prompt
 * is these texts joined by a newline; a run manifest stores each one.
 */
export function rolePromptParts(
  role: "engineer",
  flavor: EngineerFlavor = "engineer",
): Readonly<Record<string, string>> {
  if (flavor === "tester") return { "tester.md": tester, "autonomy.md": autonomy };
  if (flavor === "verifier") return { "verifier.md": verifier, "autonomy.md": autonomy };
  return { [`${role}.md`]: BODY[role], "autonomy.md": autonomy };
}

/** Which prompt an Engineer-role session gets: the Engineer's, the Tester's or the verifier's. */
export type EngineerFlavor = "engineer" | "tester" | "verifier";

/** The prompt flavor of a session target; every role but the Engineer has its own prompt. */
export function flavorOfTarget(target: {
  readonly role: string;
  readonly tester?: boolean | undefined;
  readonly verifier?: boolean | undefined;
}): EngineerFlavor {
  if (target.role !== "engineer") return "engineer";
  if (target.verifier === true) return "verifier";
  return target.tester === true ? "tester" : "engineer";
}

/**
 * The `ask` recipe for a repo whose EM decides: the owner ask and the recorded yes give way to
 * the EM's decision, so the assembled prompt holds no order to ask the owner.
 */
function emDecidesRecipe(): string {
  const head = release.slice(0, release.indexOf("You own releases"));
  const when = release.slice(
    release.indexOf("### When to ask"),
    release.indexOf("Ask once per version"),
  );
  const card = release.slice(release.indexOf("### The release card"));
  return `${head}You own releases. This repo's \`release.authority\` is \`em\`: the EM decides the release and you do not ask the owner.

${when.replace("### When to ask", "### When to release").replace("Ask about a release only when", "Release only when")}### The decision

The EM's decision stands in for the owner's yes. Ask the EM with \`devd ask em "release <version> now?"\`, note the id. Only the release waits; continue independent supervision, then end your turn without waiting or polling for the answer. Act only on the EM's answer that starts with \`yes\` (case-insensitive) and has the id of your ask as its \`reply_to\`.

${card.replace(
  'devd card comment <id> "owner approved release <version>: answer <msg-id>"',
  'devd card comment <id> "EM approved release <version>: answer <msg-id>"',
)}`;
}

/** The release recipe for `policy`: the file text per mode, or the EM-decides rewrite of `ask`. */
const recipeOf = (policy: ReleasePolicy): string =>
  policy.mode === "ask" && policy.authority === "em"
    ? emDecidesRecipe()
    : RELEASE_TEXT[policy.mode];

/** The generated text for a repo that opted in; the defaults keep today's role text as it is. */
const policyText = (policy: ReleasePolicy): string =>
  policy.authority === "owner" && sessionStaging(policy) === undefined
    ? ""
    : `${releaseInstructions(policy)}\n`;

/** The roles whose prompt is built from `em.md`: the EM, and the operator when the split is on. */
type PromptRole = "em" | "operator" | "tl" | "engineer" | "planner" | "retro";

const emPrompt = (policy: ReleasePolicy, persona: () => string): string =>
  `${em}\n## Who you are\n\n${persona()}\n\n${policyText(policy)}${autonomy}\n${environmentRecovery}`;

/**
 * True when the config in the devd home `home` has the chief of staff alone: no operator session
 * runs there, so the chief of staff gets the text that sends nothing to `ops`. An unreadable
 * config reads as not standalone.
 */
function aloneHome(home: string): boolean {
  const file = join(home, "config.json");
  const loaded = existsSync(file) ? loadConfig(file) : null;
  return loaded?.ok === true && chiefAlone(loaded.value);
}

const promptOf = (
  role: PromptRole,
  policy: ReleasePolicy,
  persona: () => string,
  operatorOn: boolean,
  alone: () => boolean,
): string => {
  switch (role) {
    case "operator":
      return `${operatorFirst}\n${emPrompt(policy, persona)}`;
    case "em":
      return operatorOn
        ? `${alone() ? chiefOfStaffAlone : chiefOfStaff}\n## Who you are\n\n${persona()}\n`
        : emPrompt(policy, persona);
    case "tl":
      return `${tl}\n${tlScan}\n${recipeOf(policy)}\n${policyText(policy)}${autonomy}\n${environmentRecovery}`;
    case "planner":
      return planner;
    case "retro":
      return retro;
    default:
      return Object.values(rolePromptParts(role)).join("\n");
  }
};

/**
 * The Git common directory of the checkout at `dir`, read from the files Git keeps: `.git` is a
 * directory in a primary checkout, and a `gitdir:` file in a linked worktree whose `commondir`
 * file names the primary `.git`.
 */
function commonDirOf(dir: string): string {
  const dotGit = join(dir, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const gitdir = readFileSync(dotGit, "utf8")
      .match(/^gitdir:\s*(.+)$/m)?.[1]
      ?.trim();
    if (gitdir === undefined) return dotGit;
    const own = resolve(dir, gitdir);
    return resolve(own, readFileSync(join(own, "commondir"), "utf8").trim());
  } catch {
    return dotGit;
  }
}

/**
 * The `release.mode` of the repo at `dir`. A missing or unreadable repo config reads as `ask`,
 * so a repo never releases by surprise.
 */
export function releaseModeOf(dir: string): ReleaseMode {
  return releasePolicyOf(dir).mode;
}

/** The repo config of the checkout at `dir`; null when it is missing or unreadable. */
export function repoConfigOf(dir: string): RepoConfig | null {
  const path = repoConfigPath(dir, commonDirOf(dir));
  const config = existsSync(path) ? loadRepoConfig(path) : undefined;
  return config?.ok === true ? config.value : null;
}

/** The release settings of the repo at `dir`; a missing or unreadable config gives the defaults. */
export function releasePolicyOf(dir: string): ReleasePolicy {
  return repoConfigOf(dir)?.release ?? { mode: "ask", authority: "owner" };
}

/**
 * Writes the role's prompt (`roles/<role>.md`, built into the binary) to `dir` and returns
 * the file's path, which the runner appends to the session's system prompt.
 */
export function writeRolePrompt(
  dir: string,
  role: PromptRole,
  mode: ReleaseMode | ReleasePolicy = "ask",
  flavor: EngineerFlavor = "engineer",
  operatorOn = false,
): string {
  const policy: ReleasePolicy = typeof mode === "string" ? { mode, authority: "owner" } : mode;
  mkdirSync(dir, { recursive: true });
  const special = role === "engineer" && flavor !== "engineer";
  const path = join(dir, special ? `${flavor}.md` : `${role}.md`);
  // The devd home is the parent of the roles directory; the file is read at every call.
  writeFileSync(
    path,
    special
      ? Object.values(rolePromptParts("engineer", flavor)).join("\n")
      : promptOf(
          role,
          policy,
          () => personaOf(join(dirname(dir), "em-persona.md")),
          operatorOn,
          () => aloneHome(dirname(dir)),
        ),
  );
  // The TL, the EM and the Engineer read these docs on demand; they are not part of the prompt, so they sit beside it.
  if (role === "tl") writeFileSync(join(dir, "tl-reference.md"), tlReference);
  // The chief of staff has no operations to run, so it has no reference file.
  if (role === "operator" || (role === "em" && !operatorOn))
    writeFileSync(join(dir, "em-reference.md"), emReference);
  if (role === "engineer" && !special)
    writeFileSync(join(dir, "engineer-reference.md"), engineerReference);
  return path;
}
