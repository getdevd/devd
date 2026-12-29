# Spec review prompt comparison: what this evidence covers

Four Codex calls were made once each: two cases, baseline and candidate prompt.
The candidate prompts ran on the wording as it stood at that time. Later review
edits changed two sentences: the handling of a reasoned engineer objection, and the
rule that installed proof keeps its post-deploy phase and that a checker
prerequisite is reported as a finding, not as a pass.

The final prompt was not run on the model. The card caps model calls at eight in
total with no retries, and the owner allowed no extra calls. These files are
first-run evidence. The prompt text of the final version is checked by the unit
tests, not by a model.

Results were mixed: the scope-pressure case gave only low findings with the candidate;
the genuine-defect case passed with the candidate while the baseline failed on
other findings, and neither named the labelled defect.

The sentence that asks for `long_wait_criteria` (a proof that waits more than 2 hours)
was added after these runs. The frozen prompts do not hold it. Its model evidence is the
real reviewer run recorded in the commit that added it.
