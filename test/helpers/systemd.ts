/** The words a systemd unit runs from `systemd-run` command words: `$$` is one `$`. */
export function asUnitRuns(words: readonly string[]): string[] {
  return words.map((word) => word.replaceAll("$$", "$"));
}
