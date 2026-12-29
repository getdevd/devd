/** Sanitized private plain HQ capture: prompt window, blanks, border widths and layout retained.
 * All output and input content is neutral. This fixture establishes no original draft style.
 */
const layout = [
  "",
  "neutral outputxxxxxxxxxxxxxxx                                                   ",
  "",
  "────────────────────────────────────────────────────────────────────── devd:em ─",
  "❯ neutral inputxxxxxxxxxxxxxxxxxxxxxxxx                                         ",
  "────────────────────────────────────────────────────────────────────────────────",
  "  neutral outputxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx  ",
  "",
];

export const HQ_TOP = layout[3] ?? "";
export const HQ_BOTTOM = layout[5] ?? "";
export const HQ_CAPTURE_LAYOUT = layout.join("\n");

/** Synthetic input in the captured layout; ANSI styles are supplied only by explicit tests. */
export function hqPane(body: string): string {
  const lines = [...layout];
  const input = `❯ ${body.replaceAll("\n", "\n  ")}`;
  lines.splice(4, 1, input.padEnd(layout[4]?.length ?? 0));
  return lines.join("\n");
}

/** Synthetic draft with an unindented rule that could be mistaken for its lower border. */
export function hqAmbiguousDraft(plainTop: boolean, gap = ""): string {
  const text = hqPane("keep my draft").replace(
    `\n${HQ_BOTTOM}\n`,
    `\n${HQ_BOTTOM}\n${gap}${HQ_TOP}\n❯ \n${HQ_BOTTOM}\n`,
  );
  return plainTop ? text.replace(HQ_TOP, HQ_BOTTOM) : text;
}
