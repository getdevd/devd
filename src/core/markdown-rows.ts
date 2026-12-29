/** One line of the description and whether a fenced block covers it (fence lines included). */
export type Row = { readonly text: string; readonly fenced: boolean };

/** Splits the description into lines and marks the ones inside a fenced code block. */
export function rows(description: string): Row[] {
  const out: Row[] = [];
  let open: { char: string; len: number } | null = null;
  for (const text of description.split("\n")) {
    if (open === null) {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(text);
      if (m?.[1] !== undefined) {
        open = { char: m[1].charAt(0), len: m[1].length };
        out.push({ text, fenced: true });
      } else {
        out.push({ text, fenced: false });
      }
      continue;
    }
    out.push({ text, fenced: true });
    const m = /^ {0,3}(`+|~+) *$/.exec(text);
    if (m?.[1] !== undefined && m[1].charAt(0) === open.char && m[1].length >= open.len) {
      open = null;
    }
  }
  return out;
}
