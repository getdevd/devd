/**
 * The text checks that tie README.md and SECURITY.md to the code. The unit test and
 * scripts/readme-permissions-check.ts both read them.
 */
import { z } from "zod";
import { COMMANDS } from "../../src/cli/router.ts";
import { describeWriteBoundary } from "../../src/sessions/claude/sandbox.ts";
import { sandboxSettings } from "../../src/sessions/sandbox-policy.ts";

export type Docs = { readonly readme: string; readonly security: string };
export type Check = { readonly what: string; readonly ok: boolean };

/** The text with each run of white space made one space, so a wrapped line still matches. */
const flat = (text: string): string => text.replace(/\s+/g, " ");

/** The body of a `## <name>` section, up to the next `## ` heading; "" when it is absent. */
function section(text: string, name: string): string {
  const parts = text.split(/^## /m).slice(1);
  const hit = parts.find((p) => p.split("\n")[0]?.trim() === name);
  return hit === undefined ? "" : hit.slice(hit.indexOf("\n") + 1);
}

/** Every `## ` section of a document as [name, body]. */
function sections(text: string): [string, string][] {
  return text
    .split(/^## /m)
    .slice(1)
    .map((p) => [p.split("\n")[0]?.trim() ?? "", p.slice(p.indexOf("\n") + 1)]);
}

/** The code of a document: fenced blocks and inline spans. */
function codeOf(text: string): string {
  const fenced = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
  const rest = text.replace(/```[^\n]*\n[\s\S]*?```/g, "");
  const inline = [...rest.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
  return [...fenced, ...inline].join("\n");
}

/** The hosts a sandboxed Engineer may reach with no configured extras. */
function defaultHosts(): string[] {
  const s = z
    .object({ sandbox: z.object({ network: z.object({ allowedDomains: z.array(z.string()) }) }) })
    .parse(sandboxSettings({ worktree: "/w", gitFolder: "/g" }));
  return s.sandbox.network.allowedDomains;
}

export const MACOS_LINE = describeWriteBoundary({ kind: "sandbox", perSession: true });
export const LINUX_LINE = describeWriteBoundary({ kind: "path-deny-only" });

/** The commands of "Your first task", in order. */
const FIRST_CARD_COMMANDS: readonly string[] = [
  "cd <your repo>",
  "devd init",
  "devd repo add <path> --project <name>",
  "devd digest",
];

/** The text checks of the two documents against the code. `launchSource` is launch.ts. */
export function docChecks(docs: Docs, launchSource: string): Check[] {
  const checks: Check[] = [];
  const add = (what: string, ok: boolean) => checks.push({ what, ok });
  const mode = /PERMISSION_MODE = "([^"]+)"/.exec(launchSource)?.[1] ?? "";
  add("launch.ts names PERMISSION_MODE", mode !== "");
  const perm: Record<string, string> = {
    "README.md": flat(section(docs.readme, "Permissions")),
    "SECURITY.md": flat(section(docs.security, "Permissions")),
  };
  for (const [file, text] of Object.entries(perm)) {
    add(`${file} has a section Permissions`, text !== "");
    const musts = [
      "your own OS user",
      "worktree",
      "write boundary:",
      "sessions.engineer.allowed_hosts",
      ...defaultHosts(),
      MACOS_LINE,
      LINUX_LINE,
      mode,
    ];
    for (const must of musts) add(`${file} Permissions holds "${must}"`, text.includes(must));
    add(
      `${file} Permissions gives no dedicated-user or VM advice`,
      !/dedicated OS user|\bVMs?\b/.test(text),
    );
  }
  const owned = sections(docs.readme)
    .filter(([name]) => name !== "Install")
    .map(([, body]) => body)
    .join("\n");
  add(
    "README, outside Install, holds neither a dedicated OS user nor a VM",
    !/dedicated OS user|\bVMs?\b/.test(owned),
  );
  add("README has no TL session", !flat(docs.readme).includes("TL session"));
  const words = [
    ...codeOf(docs.readme)
      .replace(/ #.*$/gm, "")
      .matchAll(/(?<![\w/.~-])devd ([a-z][a-z-]*)/g),
  ].map((m) => m[1] ?? "");
  for (const w of new Set(words)) add(`README names the command devd ${w}`, COMMANDS.has(w));
  const upgrade = section(docs.readme, "Upgrade");
  add("Upgrade is present", upgrade !== "");
  add("Upgrade holds no $REPO", !upgrade.includes("$REPO"));
  add("Upgrade holds no DEVD_RELEASE_REPO", !upgrade.includes("DEVD_RELEASE_REPO"));
  const need = section(docs.readme, "What you need");
  for (const w of ["Apple silicon", "launchd", "systemd"])
    add(`What you need holds ${w}`, need.includes(w));
  const first = section(docs.readme, "Your first task");
  let at = -1;
  for (const c of FIRST_CARD_COMMANDS) {
    const i = first.indexOf(c, at + 1);
    add(`Your first task holds "${c}" after the one before`, i > at);
    if (i > at) at = i;
  }
  return checks;
}

/** One check: the doctor's write boundary text is in both documents. */
export function boundaryChecks(docs: Docs, doctorText: string): Check[] {
  return [
    { what: "README holds the doctor text", ok: flat(docs.readme).includes(doctorText) },
    { what: "SECURITY holds the doctor text", ok: flat(docs.security).includes(doctorText) },
  ];
}
