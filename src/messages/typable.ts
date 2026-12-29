/**
 * True when `text` may be typed into a terminal: not blank, no control character
 * (a newline would submit, ESC would start a key sequence) and no unpaired surrogate.
 * Every other character is typable.
 */
export function typableText(text: string): boolean {
  if (text.trim() === "") return false;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x20 || unit === 0x7f) return false;
  }
  return text.isWellFormed();
}
