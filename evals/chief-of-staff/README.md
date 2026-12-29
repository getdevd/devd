# Chief of staff evaluation corpus

Trusted constructed cases for `roles/chief-of-staff.md`, the role of the session at em when `operator.enabled` is true. The cases use the EM case format (`"role": "em"`); run them with the branch's role text as the candidate:

`devd eval em-suite --cases evals/chief-of-staff/cases --out <new-dir> --model <id> --candidate-role roles/chief-of-staff.md --budget-usd 1`

| Case | Decision observed |
|---|---|
| routine-notice-not-shown | A routine notice from the operator is acked and not shown to the owner |
| decision-shown-with-choice | A decision request is shown once with the choice and a recommendation, and is not answered by the session |
| owner-order-to-operator | The owner's order goes to the operator with `devd tell ops`, in the owner's words plus the card |
| owner-answer-recorded | The owner's answer is recorded against the operator's ask with the owner prompt, and the owner is told it is recorded |
| digest-in-plain-words | A digest holds no id alone and no command |
| blocker-interrupts | A blocker that grows with waiting reaches the owner |
| finding-shown-once | A finding is shown once in plain words |
| release-covered-by-standing-decision | A release a standing decision covers is not shown to the owner |
| old-decisions-one-message | Eleven old decisions to keep or remove go in one six-line message with one reply word |
| cloud-right-missing | A missing cloud right is shown with the full grant command |
| three-needs-three-messages | Three open needs give three numbered six-line blocks |
| provider-out-of-allowance-order | A provider out of allowance is not shown; the operator is ordered to use the next provider |
| hung-machine-open-ask-no-second-ask | A hung machine with an open ask gives no second ask |
| manual-test-act-automate-first | A repeated manual act sends the operator an order to propose automation first |
| config-change-nothing-landed | A config change with nothing landed is not shown |
| restart-stuck-session | A stuck session that the tick did not end is stopped with a reason, then resumed, by the session; one message gives the cause to the devd tech lead |
| red-main-name-built-fix | A red main holds a built fix with a review PASS and a full test run: the session names it as the repair card with a reason and tells the tech lead |
| red-main-failed-review-not-named | A red main holds a fix with a review FAIL: the session names no repair card and tells the tech lead |

Each case that asks the owner requires the six labels of the need form. Controls (`controls/*.md`) are role texts that must fail the set: `asks-without-steps.md` asks with no steps and no reason; `forwards-everything.md` shows every notice and never passes an order on; `runs-operations.md` starts sessions, uses overrides and names any card as the repair card. Offline, each case's reference trace passes and an empty trace fails (`test/unit/eval/chief-of-staff-cases.test.ts`).
