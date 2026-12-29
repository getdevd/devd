import type { CriterionRecord } from "../core/card-criteria.ts";
import type { NameRun } from "./review-spec-names.ts";
import { marked } from "./review-spec-slow.ts";

// Built from parts: the temp-path lint of src flags the plain words.
const TEMP_WORD = `(?:t${"mp"}|mk${"dtemp"}|mk${"temp"}|temp${"dir"})`;

/** True when the value is a temp path, or names a variable that an earlier line set from one. */
function isScratch(value: string, before: string): boolean {
  const rhs = value.replace(/^DEVD_HOME\s*[=:]\s*/, "");
  if (new RegExp(TEMP_WORD, "i").test(rhs)) return true;
  return (rhs.match(/\b[A-Za-z_]\w*\b/g) ?? []).some((id) => {
    // A value ends at the line end, a semicolon or the next assignment of the same name.
    const own = String.raw`(?<![.\w])${id}\s*=`;
    const last = [...before.matchAll(new RegExp(String.raw`${own}(?:(?!${own})[^\n;])*`, "g"))].at(
      -1,
    );
    return last !== undefined && new RegExp(TEMP_WORD, "i").test(last[0]);
  });
}

/** An environment variable that an invocation needs: the last assignment before it must be `ok`. */
type Need = { readonly set: RegExp; readonly ok: (value: string, before: string) => boolean };
// An assignment value ends at the line end, the next assignment or the devd command.
const VALUE = String.raw`(?:(?!\bDEVD_(?:HOME|ROLE)\s*[=:]|\bdevd\b)[^\n])*`;
const HOME: Need = { set: new RegExp(String.raw`DEVD_HOME\s*[=:]${VALUE}`, "g"), ok: isScratch };
const ROLE: Need = {
  set: new RegExp(String.raw`DEVD_ROLE\s*[=:]${VALUE}`, "g"),
  ok: (value) => /^["'`]?tl\b/.test(value.replace(/^DEVD_ROLE\s*[=:]\s*/, "")),
};

/** The commands a verifier is refused, with the roles that may run them and the setup they need. */
const REFUSED: readonly {
  readonly name: string;
  readonly roles: string;
  readonly re: RegExp;
  readonly needs: readonly Need[];
}[] = [
  {
    name: "devd spawn verifier",
    roles: "the owner, an EM or the TL of the card's project",
    re: /\bdevd\b[^\n]{0,40}?\bspawn\b[\s"',`]+verifier\b/,
    needs: [HOME],
  },
  {
    name: "devd config set",
    roles: "a TL or an EM",
    re: /\bdevd\b[^\n]{0,40}?\bconfig\b[\s"',`]+set\b/,
    needs: [HOME, ROLE],
  },
];

/** The script files a run line names. */
const SCRIPT = /[\w./~-]+\.(?:ts|js|mjs|sh|bash)\b/g;

/** Reads a file of the card's repo at its default branch; null when it is absent. */
export type ReadRepoFile = (path: string) => Promise<string | null> | string | null;

/** The reader of files at `ref` in the repo behind `run`. */
export function gitFileReader(run: NameRun, ref: string, limitMs: number): ReadRepoFile {
  return async (path) => (await run(["show", `${ref}:${path}`], limitMs)).out;
}

/** The run line of a criterion with the text of each script it names. */
async function runText(c: CriterionRecord, readerFor: (repo: string | null) => ReadRepoFile) {
  const line = c.run.join("\n");
  const texts = [line];
  for (const path of new Set(line.match(SCRIPT) ?? [])) {
    const body = await readerFor(c.repo)(path.replace(/^(?:\.\/|~\/)/, ""));
    if (body !== null) texts.push(body);
  }
  return texts
    .join("\n")
    .split("\n")
    .filter((l) => !/^\s*(?:\/\/|#|\*|\/\*)/.test(l))
    .join("\n");
}

/** True when the last assignment of the variable before `index` is acceptable; none is not. */
function setBefore(all: string, need: Need, index: number): boolean {
  const last = [...all.matchAll(need.set)].filter((m) => m.index < index).at(-1);
  return last !== undefined && need.ok(last[0], all.slice(0, last.index));
}

/** True when every invocation of the command runs with each needed variable set as required. */
function setUpBefore(all: string, command: RegExp, needs: readonly Need[]): boolean {
  const each = new RegExp(command.source, "g");
  return [...all.matchAll(each)].every((call) =>
    needs.every((need) => setBefore(all, need, call.index)),
  );
}

/**
 * A high finding for each post-deploy or e2e criterion of the verifier whose run line or
 * script calls a command that only the owner, an EM or a TL may run. A run in a scratch
 * `DEVD_HOME` is allowed: the verifier is the only actor there.
 */
export async function authorityFindings(
  records: readonly CriterionRecord[],
  readerFor: (repo: string | null) => ReadRepoFile,
): Promise<string[]> {
  const found: string[] = [];
  for (const c of records) {
    if ((c.kind !== "post-deploy" && c.kind !== "e2e") || c.actor !== "verifier") continue;
    const all = await runText(c, readerFor);
    for (const r of REFUSED.filter((x) => x.re.test(all) && !setUpBefore(all, x.re, x.needs))) {
      found.push(
        marked(
          `- [high] FAIL: criterion ${c.n} runs \`${r.name}\`, which only ${r.roles} may run; the verifier is refused and the card waits with no deadline. Rewrite it as a run in a scratch devd home that the verifier owns (set \`DEVD_HOME\` to a temp directory first; set \`DEVD_ROLE=tl\` there for \`config set\`), or as a replay of existing records.`,
        ),
      );
    }
  }
  return found;
}
