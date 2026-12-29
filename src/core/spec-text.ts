/**
 * The one form of a card text that the spec review and the resume check compare.
 * Linear bracket escapes are undone, blank lines around headings (outside code
 * fences) and blank lines at both ends are removed, and the final newline is
 * dropped. Indentation and words never change.
 */
export function normalizeSpecText(text: string): string {
  const lines = text
    .replace(/\\([[\]])/g, "$1")
    .replace(/\r\n/g, "\n")
    .replace(/\n$/, "")
    .split("\n");
  const fenced = fencedLines(lines);
  const blank = (i: number): boolean => !fenced[i] && (lines[i] ?? "").trim() === "";
  const heading = (i: number): boolean => !fenced[i] && /^ {0,3}#{1,6}(\s|$)/.test(lines[i] ?? "");
  const nearest = (i: number, step: number): number => {
    let j = i + step;
    while (j >= 0 && j < lines.length && blank(j)) j += step;
    return j;
  };
  let a = 0;
  let b = lines.length;
  while (a < b && blank(a)) a++;
  while (b > a && blank(b - 1)) b--;
  return lines
    .slice(a, b)
    .filter(
      (_l, k) => !blank(a + k) || !(heading(nearest(a + k, -1)) || heading(nearest(a + k, 1))),
    )
    .join("\n");
}

/** For each line, whether it is a code fence line or inside a code fence. */
function fencedLines(lines: string[]): boolean[] {
  let open: { char: string; len: number } | null = null;
  return lines.map((l) => {
    const m = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    const mark = m?.[1];
    if (open === null) {
      if (mark === undefined) return false;
      open = { char: mark.charAt(0), len: mark.length };
      return true;
    }
    const closes =
      mark !== undefined &&
      mark.charAt(0) === open.char &&
      mark.length >= open.len &&
      (m?.[2] ?? "").trim() === "";
    if (closes) open = null;
    return true;
  });
}
