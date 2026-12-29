/** Role prompts are Markdown files, imported as text and built into the binary. */
declare module "*.md" {
  const text: string;
  export default text;
}

/** `scripts/install.sh` is imported as text and sent to a machine over ssh. */
declare module "*.sh" {
  const text: string;
  export default text;
}
