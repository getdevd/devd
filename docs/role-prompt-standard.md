# Role prompt standard

Every role prompt of devd follows these 12 rules. They come from three pages of Anthropic's
published guidance: "Effective context engineering for AI agents", "Prompting best practices"
and "Writing tools for agents".

1. Start from the smallest prompt that fully defines the behaviour; add a rule only after a real failure, and only when code or a message cannot carry it.
2. Write a principle the model can apply; a procedure for one message goes in that message or in code.
3. Use fixed, exact steps only where the behaviour must be exact, in a section named for that routine.
4. Give the reason with each rule.
5. Say what to do; state a limit together with the action to take instead.
6. Use plain wording with no capital-letter emphasis.
7. Show judgement with 3 to 5 varied examples in example tags, not with a list of edge cases.
8. Open with one sentence that states the role, and use labelled sections.
9. Keep stable facts in the prompt; name a file for material read when it is needed.
10. Say in the prompt when and why to use a command; leave a command's options to its own help.
11. Keep notes outside the context for long work and read them after a reset.
12. Run the role's evaluation set for every role change.

## How devd applies them

- A rule ends with a clause that starts with `Why:`. The reason comes from the change that added the rule, from the code or test that depends on it, or from a standing owner decision.
- A prohibition, by its meaning, sits in one section named `Hard limits`. Each line there names the action to take instead.
- A section named `Examples` holds 3 to 5 cases in example tags. Each case has a situation, the right action and one line of reason. No case repeats a case of the role's evaluation set.
- Material that the role needs in one named situation moves to a reference file that devd writes beside the prompt. The role keeps one line per topic that names the file and the moment to read it.
- A role change does not make the role larger, measured in characters.
