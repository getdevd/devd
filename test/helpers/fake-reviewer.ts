import type { Result } from "../../src/core/result.ts";
import type {
  Reviewer,
  ReviewerError,
  ReviewerFactory,
  ReviewerReply,
  ReviewOptions,
} from "../../src/gates/review/reviewer.ts";

type Respond = (prompt: string) => Result<ReviewerReply, ReviewerError>;

/** Answers each prompt with `respond` and records every prompt it was given. */
export class FakeReviewer implements Reviewer {
  readonly prompts: string[] = [];
  /** The options of every call. */
  readonly optionsGiven: (ReviewOptions | undefined)[] = [];
  /** The model each factory call was given. */
  readonly modelsGiven: string[] = [];
  /** The tool each factory call was given. */
  readonly toolsGiven: string[] = [];
  respond: Respond;
  model: string;
  /** False: a fake is given the prompt with every file inlined, as the codex reviewer is. */
  readsCheckout = false;
  /** Plays the transport: a schema call whose text is JSON gets that JSON as `structured`. */
  autoStructure = true;

  constructor(respond: Respond, model = "fake-model-1") {
    this.respond = respond;
    this.model = model;
  }

  review(prompt: string, options?: ReviewOptions): Promise<Result<ReviewerReply, ReviewerError>> {
    this.prompts.push(prompt);
    this.optionsGiven.push(options);
    const res = this.respond(prompt);
    if (
      this.autoStructure &&
      options?.schema !== undefined &&
      res.ok &&
      res.value.structured === undefined
    ) {
      try {
        return Promise.resolve({
          ok: true,
          value: { ...res.value, structured: JSON.parse(res.value.message) },
        });
      } catch {
        // Text that is not JSON gives no structured part.
      }
    }
    return Promise.resolve(res);
  }

  factory(): ReviewerFactory {
    return (deps) => {
      this.modelsGiven.push(deps.model);
      this.toolsGiven.push(deps.tool);
      return this;
    };
  }
}

/** Every criterion number a fixture card may hold: by default each one is a real run. */
const REAL_RUN_DEFAULT = Array.from({ length: 99 }, (_, i) => i + 1);

/**
 * Spec fixtures declare a complete structured response by default: no slow criteria, and every
 * criterion is a real run.
 */
export class FakeSpecReviewer extends FakeReviewer {
  override async review(
    prompt: string,
    options?: ReviewOptions,
  ): Promise<Result<ReviewerReply, ReviewerError>> {
    const result = await super.review(prompt, options);
    if (!result.ok || result.value.structured !== undefined) return result;
    const first = result.value.message.split("\n").find((l) => l.trim() !== "");
    const verdict =
      first === "VERDICT: PASS" ? "PASS" : first === "VERDICT: FAIL" ? "FAIL" : undefined;
    return {
      ok: true,
      value: {
        ...result.value,
        structured: {
          ...(verdict === undefined ? {} : { verdict }),
          review_text: result.value.message,
          untagged_slow_criteria: [],
          real_run_criteria: REAL_RUN_DEFAULT,
          long_wait_criteria: [],
        },
      },
    };
  }
}
