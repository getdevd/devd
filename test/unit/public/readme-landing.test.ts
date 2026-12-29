import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const text = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

/** The opening of the README, as the card decided it. */
const OPENING = `# devd

## AI writes your code now. So why are you still stuck at your desk?

You wait. You press yes. You ask "are you sure it works?" You find out that it
stopped 40 minutes ago, waiting for you.

**devd watches Claude Code and Codex so you don't have to.** Leave it a list of
tasks and go to dinner. It builds them, tests them, has them reviewed and merges
them. It asks for you only when it needs a decision from you.

**Come back to finished work, not a blinking cursor.**

\`\`\`mermaid
flowchart LR
  A[You describe a task] --> B[Claude writes the code]
  B --> C[Your tests run]
  C --> D[Another AI session reviews it]
  D -- not good enough --> B
  D -- passes --> E[Merged into your main branch]
\`\`\`

| | Your AI agent alone | With devd |
|---|---|---|
| Start each task | You | devd |
| Notice that it stopped or got stuck | You | devd |
| Check that it really works | You | Your tests, and a check of each thing you asked for |
| Review the code | You | A separate AI session that did not write it |
| Fix, check again, merge | You | devd |
| Several tasks at once | You juggle windows | Each task gets its own copy of the repo |

For a quick change that you want to steer yourself, use Claude Code or Codex
directly. devd is for when you have a list.

## A real example

The task: *Add a \`quotient\` command. \`quotient 20 4\` prints 5.*

On a test Mac, Claude wrote it. Codex reviewed it and sent it back twice. Claude
fixed it, Codex passed it, and devd merged it 5 minutes after the coding started.

## Claude and Codex

Claude writes the code. When Codex is installed too, Codex reviews it, so one AI
checks the work of the other. Without Codex, a separate Claude session does the
review. Codex can also write the code, with [extra setup](docs/engineer-env.md).
`;

const parts = text.split(/^## /m);
const names = parts.slice(1).map((p) => p.split("\n")[0]?.trim() ?? "");
const section = (name: string) => {
  const hit = parts.find((p) => p.startsWith(`${name}\n`));
  return hit === undefined ? "" : hit.slice(hit.indexOf("\n") + 1);
};

/** The text without fenced blocks, indented blocks and inline code spans. */
const prose = text
  .replace(/```[^\n]*\n[\s\S]*?```/g, "")
  .replace(/^( {4}|\t).*$/gm, "")
  .replace(/`[^`\n]+`/g, "");

describe("README opens with the problem devd solves", () => {
  test("it starts with the opening, word for word", () => {
    expect(text.startsWith(OPENING)).toBe(true);
  });
  test("the headline is the first thing after the title", () => {
    expect(names[0]).toBe("AI writes your code now. So why are you still stuck at your desk?");
  });
});

describe("README section order", () => {
  test("the sections after the opening come in the decided order", () => {
    const from = names.indexOf("Install");
    expect(names.slice(from)).toEqual([
      "Install",
      "Your first task",
      "Talk to Dave",
      "Beta",
      "What you need",
      "Permissions",
      "No telemetry",
      "Upgrade",
      "Uninstall",
      "More",
    ]);
  });
  test("More names the MIT licence", () => {
    expect(section("More")).toContain("MIT licence");
  });
});

describe("README section 'Talk to Dave'", () => {
  const dave = flat(section("Talk to Dave"));
  test("Dave is the assistant that runs devd for the user", () => {
    expect(dave).toContain("Dave is the assistant that runs devd for you");
  });
  test("Dave is in the session list of the Claude app", () => {
    expect(dave).toContain("session list of the Claude app");
  });
  test("it gives the two good questions", () => {
    expect(dave).toContain('"what is done?"');
    expect(dave).toContain('"what is stuck?"');
  });
  test("it says the name can be changed in the setup", () => {
    expect(dave).toMatch(/change the name in the setup/);
  });
});

describe("README words", () => {
  test("outside code the word card appears in one sentence only", () => {
    const sentences = flat(prose)
      .split(/(?<=[.!?:])\s+/)
      .filter((s) => /\bcards?\b/i.test(s));
    expect(sentences).toEqual(["The commands of devd call a task a card."]);
  });
  test("the one sentence is at the first command that makes a task", () => {
    expect(text.indexOf("call a task a card")).toBeLessThan(text.indexOf("devd card create"));
  });
  test("Engineer is explained at its first use outside code", () => {
    const at = prose.indexOf("Engineer");
    expect(at).toBeGreaterThan(0);
    expect(flat(prose.slice(at, at + 80))).toContain("the AI session that writes the code");
  });
  test("the commands keep the word card", () => {
    expect(text).toContain("devd card create ");
    expect(text).toContain("devd card move ");
  });
});

/** Each fact of the README before the change that must stay, as text of the page. */
const KEPT: readonly string[] = [
  // Beta and known limits
  "devd is a beta",
  "commands and config can change between releases",
  "a wrong merge does little harm",
  "not tested on a Mac that sleeps",
  "Keep the Mac awake and on power",
  "1-minute load of the computer is above its number of cores",
  "use the allowance of your own Claude plan",
  "`SECURITY.md`",
  // Permissions
  "your own OS user",
  "`bypassPermissions`",
  "git push",
  "Bash sandbox",
  "`engineer_writable`",
  "`github.com`",
  "`files.pythonhosted.org`",
  "`sessions.engineer.allowed_hosts`",
  "On Linux there is no Bash sandbox",
  "Other roles get no sandbox on any system",
  "A session can read the files of your user",
  "`write boundary:`",
  // No telemetry
  "sends no usage data to anyone",
  "docs/network.md",
  "scripts/e2e/egress/",
  // Requirements and hosts
  "macOS on Apple silicon first",
  "`launchd`",
  "`systemd`",
  "`systemd-run --user`",
  "`git`, `tmux`, `gh`, `bun` and `claude`",
  "`shellcheck` and `gitleaks`",
  "falls back to the full list",
  "`codex`, only when the first reviewer of some review kind is Codex",
  "the sandbox tool `srt`",
  "`strace`",
  "`bwrap`",
  "`socat`",
  "Linear, or a file on the machine, which needs no account",
  "No Homebrew, Python or `jq` is needed",
  // Install
  "getdevd/devd/main/plugin/commands/init.md",
  "Claude Code must be installed and logged in",
  "bash install.sh",
  "installs the newest stable release",
  "scripts/release-stable.sh <version>",
  "checks sha256",
  "`~/.devd/bin/<version>/devd`",
  "`~/.local/bin/devd`",
  "`~/.devd/bin/disk-cleanup.sh`",
  "one line every hour and one at boot",
  "It leaves docker, `/tmp`, your own Claude conversations and your own cron lines alone",
  "one TypeScript CLI, compiled to one binary with Bun",
  // First task
  "`devd repo add` accepts a bun repository",
  "an npm or pnpm repository that uses vitest",
  "a uv repository that uses pytest",
  "`bun.lock`, `package-lock.json`, `pnpm-lock.yaml` or `uv.lock`",
  "`claude_bypass_accepted`",
  "`skipDangerousModePermissionPrompt`",
  "`~/.devd/tracker.json`",
  "`Issue id prefix`",
  "devd digest",
  "--project my-project --answer 1",
  "`DEVD_HOME`",
  // Upgrade and uninstall
  "Run `install.sh` again",
  "Old versions stay under `~/.devd/bin/`",
  "delete the two lines that name `disk-cleanup.sh`",
  "devd poll --uninstall",
  "claude plugin uninstall devd-next@devd-next",
  "claude plugin marketplace remove devd-next",
  "rm -f ~/.local/bin/devd",
  "rm -rf ~/.devd",
  // Hosts, write boundaries and conditions
  "`api.github.com`",
  "`codeload.github.com`",
  "`objects.githubusercontent.com`",
  "`registry.npmjs.org`",
  "`registry.yarnpkg.com`",
  "`pypi.org`",
  "On a one-machine macOS install, an ordinary Claude Engineer runs in a Bash sandbox",
  "it can write only in its worktree, the `engineer_writable` paths of its project, a private git folder, the sandbox temp folder and the package caches",
  "It reaches only these hosts",
  "plus the hosts in `sessions.engineer.allowed_hosts`",
  "Only a path deny on Edit and Write limits the Engineer, so a command can write what your user can",
  "No session stops for a permission prompt, because the sessions run with nobody watching",
  "A deny list (for example `git push`) and guard hooks are the other limits",
  "Use devd on issues you trust",
  "write boundary: Bash sandbox set at each Engineer start (writes: worktree, private git folder, caches), and the Edit and Write path deny",
  "write boundary: Edit and Write path deny only (the Bash sandbox check did not pass)",
  "A Codex that is only a fallback reviewer is not needed",
  "A fresh install has no database, so `devd init` asks for both",
  "a browser",
  "`devd init` checks all of this and prints the install command of each missing tool",
  "Keep the Mac awake and on power until the tasks are done",
  "The task waits until the load falls",
  "devd starts no Engineer while",
  "Report a bug in the issues of this repo",
  "See [SECURITY.md](SECURITY.md)",
  "Start with a repo and an issue where a wrong merge does little harm",
  "Your Claude sessions talk to Anthropic through your own Claude login, as Claude Code does",
  "There is no analytics, no crash report and no phone-home",
  // Install and uninstall steps
  "On a machine with no `machines` or `hq` in `~/.devd/config.json`",
  "old worktrees, scratch folders, saved output, old transcript archives",
  "To take the two lines out, run `crontab -e`",
  "Every release starts as a GitHub pre-release, which `install.sh` skips",
  "downloads the release binary and `checksums.txt`",
  "installs the Claude plugin",
  "bash install.sh [<version>]",
  "Without a version it installs the newest stable release",
  "First run `crontab -e` and delete the two lines that name `disk-cleanup.sh`",
  "Do this before you delete `~/.devd`, or the lines stay and call a missing file",
  "and /usr/local/bin/devd if install made it",
  "the binaries, the store and the logs",
  "stop the timer and the listener",
  "bash install.sh   # the latest release",
  // More
  "docs/hq-operations.md",
  "CONTRIBUTING.md",
  "THIRD_PARTY_NOTICES",
  "[LICENSE](LICENSE)",
];

describe("README keeps each known fact of the page before the change", () => {
  const all = flat(text);
  for (const fact of KEPT) test(fact, () => expect(all).toContain(flat(fact)));
});
