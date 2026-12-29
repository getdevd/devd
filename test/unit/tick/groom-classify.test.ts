import { describe, expect, test } from "bun:test";
import * as seams from "../../../src/tick/groom-seams.ts";

// The assertion comes first so a missing export fails by assertion, not by a type error.
const classifiedOf = (reply: unknown) => {
  expect(typeof seams.classifiedOf).toBe("function");
  return seams.classifiedOf(reply);
};

const reply = (...kinds: string[]) => ({
  findings: kinds.map((kind, i) => ({ finding: `finding ${i + 1}`, kind })),
});

describe("the groom classifier reply", () => {
  test("one goal question among five findings sets the goal question flag", () => {
    const kinds = ["flaw", "flaw", "goal_question", "flaw", "flaw"];
    expect(classifiedOf(reply(...kinds))).toEqual({ twoGoals: false, goalQuestion: true });
  });

  test("two goals sets only its own flag, and a flaw alone sets neither", () => {
    expect(classifiedOf(reply("flaw", "two_goals"))).toEqual({
      twoGoals: true,
      goalQuestion: false,
    });
    expect(classifiedOf(reply("flaw", "flaw"))).toEqual({ twoGoals: false, goalQuestion: false });
    expect(classifiedOf(reply())).toEqual({ twoGoals: false, goalQuestion: false });
  });

  test("a reply that does not match the schema is refused", () => {
    expect(classifiedOf({ two_goals: false, goal_question: true })).toBeNull();
    expect(classifiedOf(reply("other"))).toBeNull();
    expect(classifiedOf("text")).toBeNull();
  });
});
