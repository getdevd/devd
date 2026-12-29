/**
 * A script under `scripts/` must not reach the tmux server of its caller. A tmux call with no
 * `-L` and no `-S` runs with TMUX set, so tmux ignores TMUX_TMPDIR and talks to the server of the
 * caller. Such a call needs the line `unset TMUX TMUX_PANE` above it. This test fails with
 * `path:line` for each call that has neither a socket flag nor that unset line above it.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../..");
const SUBCOMMANDS =
  "kill-server|kill-session|kill-window|kill-pane|new-session|new|has-session|has|list-sessions|ls|list-panes|list-windows|send-keys|capture-pane|display-message|display|show-options|set-option|set|start-server|attach|attach-session|new-window|split-window|select-pane|run-shell|source-file|wait-for|respawn-pane|pipe-pane|show-environment|set-environment|send-prefix|list-clients|switch-client|rename-session";
// `tmux` in command position (line start, after a space, `;`, `|`, `&`, `(`, `{`, a quote, a
// backtick or a printf `\n`), followed by a flag or a tmux subcommand. Prose such as "the tmux
// server" does not match.
const CALL = new RegExp(
  `(?:^|[\\s;|&(){\`'"]|\\\\n)tmux(\\s+(?:-[^\\s;|&)]+\\s+)*(?:-[^\\s;|&)]+|(?:${SUBCOMMANDS})\\b)(?:(?!\\\\n)[^;|&)\\n])*)`,
  "g",
);
const UNSET = /^\s*unset\s+(?=.*\bTMUX\b)(?=.*\bTMUX_PANE\b)/;

/** The tmux calls of one script that can reach the server of the caller, as `path:line`. */
function violations(path: string, source: string): string[] {
  const found: string[] = [];
  let unset = false;
  source.split("\n").forEach((text, i) => {
    if (text.trim().startsWith("#") || text.trim().startsWith("//") || text.trim().startsWith("*"))
      return;
    if (UNSET.test(text)) unset = true;
    if (unset) return;
    for (const m of text.matchAll(CALL)) {
      if (!/(^|\s)-[LS](\s|$|=)/.test(m[1] ?? "") && !/\s-[LS]\S/.test(m[1] ?? ""))
        found.push(`${path}:${i + 1}`);
    }
  });
  return found;
}

function files(dir: string): string[] {
  return readdirSync(join(REPO_ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    return statSync(join(REPO_ROOT, rel)).isDirectory() ? files(rel) : [rel];
  });
}

describe("scripts do not reach the tmux server of the caller", () => {
  test("the lint refuses a call with no socket and no unset, and accepts the safe forms", () => {
    const bad = "d=$(mktemp -d)\nTMUX_TMPDIR=$d/tmux tmux kill-server\n";
    expect(violations("scripts/a.sh", bad)).toEqual(["scripts/a.sh:2"]);
    expect(violations("scripts/a.sh", `unset TMUX TMUX_PANE\n${bad}`)).toEqual([]);
    expect(violations("scripts/a.sh", "tmux -L name kill-server\n")).toEqual([]);
    // A socket flag on a later call does not excuse an earlier unsafe one.
    expect(violations("scripts/a.sh", "tmux kill-server; tmux -L x ls\n")).toEqual([
      "scripts/a.sh:1",
    ]);
    expect(violations("scripts/a.sh", "tmux -u; tmux -L x ls\n")).toEqual(["scripts/a.sh:1"]);
    expect(violations("scripts/a.sh", "printf 'tmux ls\\ntmux -S s ls\\n'\n")).toEqual([
      "scripts/a.sh:1",
    ]);
    expect(violations("scripts/a.sh", "tmux -S /x/sock kill-server\n")).toEqual([]);
    expect(violations("scripts/a.sh", "# tmux kill-server\necho the tmux server\n")).toEqual([]);
    // A call inside printf text, after `then`, `|` and `env` is found too.
    for (const s of [
      "printf '#!/bin/sh\\ntmux kill-server\\n' >x",
      "if a; then tmux ls; fi",
      "x | tmux load-buffer - | cat; tmux ls",
      "env A=1 tmux kill-server",
      "echo hi; tmux kill-server",
    ])
      expect(violations("scripts/b.sh", `${s}\n`)).toContain("scripts/b.sh:1");
  });

  test("no file under scripts/ has such a call", () => {
    const found = files("scripts").flatMap((p) =>
      violations(p, readFileSync(join(REPO_ROOT, p), "utf8")),
    );
    expect(found).toEqual([]);
  });
});
