import { z } from "zod";

const Input = z.looseObject({
  prior_findings: z.array(z.looseObject({ id: z.string(), status: z.string() })),
});

/** The `prior_findings` of the review input JSON in a review prompt, as the model sees them. */
export function priorFindingsOf(prompt: string) {
  const match = /## Review input\n\n(`+)\n([\s\S]*?)\n\1\n/.exec(prompt);
  if (match?.[2] === undefined) throw new Error("the prompt has no review input");
  return Input.parse(JSON.parse(match[2])).prior_findings;
}
