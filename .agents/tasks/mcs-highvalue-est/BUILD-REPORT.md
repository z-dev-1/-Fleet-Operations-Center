# Build report: MCS High Value Estimate escalation (branch feat/mcs-hve)

Status: built, tested, committed locally. NOT merged and NOT pushed.

## What was built

A new Autopilot action, `mcsHveEscalation`. When a down unit has an estimate waiting for approval, Autopilot stages a card proposing an "MCS High Value Estimate" escalation. In the default Approve mode nothing is sent on its own. The card's Approve button opens the existing escalation modal, already aimed at MCS High Value Estimate and with the text drafted. When you submit and the write succeeds, a Slack DM goes to the MCS Buddy.

Pieces:
- A pure decision module (`src/autopilot/hve-escalation.js`) that decides if and when an estimate is due. It has no store, network or clock access.
- Wiring in the follow-up pass (`controller.js`) and a small first-seen clock kept in `ap_meta` (`fu_hve:*` keys, pruned with the other follow-up data).
- DM delivery through the existing MCS Buddy path (`followup_assist.js`), with a new short facts message.
- Renderer: the card, its labels and tags, the Approve button, and two optional hooks on the escalation modal (`autoDraft`, `onSent`).
- A fix for U5 (below).

## State machine and timing rules

Each pass looks at every down unit and returns one of these outcomes:

| Outcome | Meaning | Card? |
|---|---|---|
| NO_PENDING_ESTIMATE | No open work request (WR) has a pending estimate | No |
| ALREADY_ESCALATED | Every pending WR already carries an HVE escalation | No |
| DEALER_WR_COVERS | Only non-dealer WRs are pending and an open dealer WR is itself pending or already escalated | No |
| HVE_WAITING_4H | Internal estimate pending, less than 4 h old | No |
| HVE_DUE_OFFSITE | Off-site estimate pending | Yes |
| HVE_DUE_INTERNAL_4H | Internal estimate pending 4 h or more | Yes |

Rules:
- **Off-site: immediate.** Due on the first pass that sees it. It is not gated by business hours.
- **Internal AAP: 4 h from estimate submission.** The clock starts at `estimateSubmittedAt`. It is wall-clock time, not business hours, and exactly 4 h counts as due. Secondary and planned WRs have no submitted time, so the clock starts when Autopilot first sees the estimate. That time is stored and restarts if the amount changes. A future timestamp is treated as now.
- **Idempotency per (journeyKey, estimate).** The card fingerprint is journey key, WR id, amount and submitted time (or first-seen time). It leaves out the source, so a switch from internal to off-site does not create a second card or DM. Later passes only refresh the same row. A row that has been sent is never staged again. That gives one escalation and one DM per estimate version.
- **New amount or new submitted time:** the old card closes as `changed` and a new one stages.
- **Estimate no longer pending:** the card closes. If the WR now carries the HVE escalation, it closes as `sent_seen`.
- **Dismiss:** holds until newer evidence (a newer estimate time) arrives. Unacted cards expire after 72 h and may re-stage after 24 h, as for every other action.
- **Dealer-WR suppression:** only one escalation per unit at a time. A pending estimate on a non-dealer WR is suppressed when an open dealer WR on the same unit is pending or already escalated. An open dealer WR that is not pending does not suppress it (see Known limits).
- **WR-primary vs tow-secondary:** a primary WR counts as off-site only if it owns the off-site signals. A secondary counts as off-site only if the off-site WR id matches it or it is a dealer WR. A tow secondary therefore stays internal (4 h). If several WRs are due, off-site goes first, then the earliest anchor, then the lowest WR id.
- Only down units are evaluated. The amount does not matter, only that the estimate is pending.

## Modes

- **Approve (default):** card stages as pending. Nothing is sent until you approve.
- **Shadow:** a `shadow` row is recorded with no buttons, so nothing can be sent.
- **Off:** no row is created.
- **Auto: locked.** It is in `AUTO_LOCKED`. A stored `auto` falls back to Approve with a warning, and a patch to `auto` is refused.

## The Slack DM assumption (please confirm or correct)

The spec did not say who gets the DM, so this build assumes the following. In Approve mode, after you approve the card and the escalation write reports `sent`, the escalation message goes by Slack DM through the existing MCS recipient resolution (the one enabled MCS Buddy in the Contact Book with a Slack id). The in-app card is also shown. If there are zero or several MCS Buddies, nobody is DMed and you get a warning (no fallback). The card also has a "Send to MCS Buddy" button for a DM-only send or a retry. The DM text is a short facts summary written for this action. The AAP escalation comment still uses the unchanged `MCS_HIGH_VALUE_ESTIMATE` template. You can correct this assumption, for example to a different recipient or to send the DM at staging time instead of after approval.

## U5 fix

Secondary WR cards had no `escalations` field, so Autopilot could not see an HVE escalation already on a secondary WR and could escalate twice. `toSecondaryWR` now sets `escalations` through the same helper (`_escText`) that `toFleetRow` uses. The primary-WR output is unchanged, and tests cover it.

## Template unchanged

`MCS_HIGH_VALUE_ESTIMATE` (`renderHveEstSubmitted`) and the relay-action draft and policy files are untouched. No template twin or template id was added. `tests/followup-template-parity.test.js` is 619/619.

## Files changed

Source:
- `src/autopilot/hve-escalation.js` (new)
- `src/autopilot/config.js`, `controller.js`, `index.js`, `case-store.js`
- `src/ipc/autopilot.js`
- `src/scrapers/aap_api_mapper.js`, `followup_assist.js`
- `renderer/src/js/views/autopilot-logic.js`, `autopilot.js`, `relay-actions.js`

Tests:
- New: `autopilot-hve-escalation`, `autopilot-hve-pass`, `followup-mcs-hve-template`, `followup-mcs-hve-send`, `autopilot-hve-card-dom`.
- Edited: `aap-api-mapper-secondary-wr`, `autopilot-config-followup`, `autopilot-ipc`, `autopilot-followup-store`, `autopilot-view-logic`, `autopilot-dtna-followup-dom`, `relay-actions-modal-dom`.

Commits (base 756b581): 76c7690 register action, fdf53b9 evaluator, e4db22b controller wiring, 51fcd00 DM delivery, ef88b85 renderer, 224fcd1 verification record. The U5 fix is 756b581 itself.

## Test results vs baseline

- **New tests:** five new files, all passing. Branch-specific run of 26 files: 1318/1318.
- **`tests/autopilot-no-write.test.js`:** 37/37, not edited.
- **`tests/followup-template-parity.test.js`:** 619/619.
- **All 11 test files this branch touched, run together:** 324/324.
- **Full suite** (run with the main checkout's vitest and `--root <worktree>`; plain `npm test` inside the worktree fails to load because of the `node_modules` link):
  - Test files: 12 failed, 775 passed, 5 skipped (792).
  - Tests: 18 failed, 11977 passed, 7 skipped (12002).

Every failing file, classified:

| File | Class | Evidence |
|---|---|---|
| dtna-client | Pre-existing / EPERM flake | Passes alone, 58/58 |
| dtna-ipc | Pre-existing / EPERM flake | Passes alone, 54/54 |
| email-api-scan | Pre-existing / load flake | Passes alone, 9/9 |
| email-api-reconcile | Flake (EPERM) | Passes alone, 13/13 |
| fas-contact-sync | Flake (timing under load) | Passes alone, 26/26 |
| slack-channel-watch-claims | Flake (EPERM) | Passes alone, 25/25 |
| email-intel-cases | Pre-existing | Same failure on base 756b581 |
| email-api-sos-eos-untouched | Pre-existing | Fails on base |
| email-intel-restart | Pre-existing | Fails on base |
| email-intel-static-guards | Pre-existing | Fails on base (`reply/draft.js` requires `src/orcha/verify`) |
| email-timeline-digest | Pre-existing | Fails on base |
| rt-no-side-effects | Pre-existing | Fails on base |

Real failures caused by this branch: none. This branch touches none of these files.

## Known limits

- **No live pending-approval data has ever been seen.** Everything was tested against fakes and a temp database. The live AAP value for an HVE escalation may not match the aliases used (`MCS_HIGH_VALUE_ESTIMATE`, `HIGH_VALUE_ESTIMATE`, `MCS_HVE`, "MCS High Value Estimate"). If it differs, the already-escalated check will miss it and a second card could stage. Add the alias in `hve-escalation.js` and `relay-actions.js` `RG_TARGETS`.
- **Dealer cover is narrow.** An open dealer WR that is not pending does not suppress a pending 1P estimate. To suppress on any open dealer WR, change `dealerCovers` in `evaluateHve`.
- **No record of "escalated but DM failed".** If the write is sent but the DM is refused (no or several buddies, Slack signed out), you see only a warning toast. The "Send to MCS Buddy" button stays for retry.
- **Review and tests:** the review approved the branch (see `review.md`) with the two non-blocking issues above.
- **Wall-clock 4 h:** not business hours.
- **Secondary WRs:** the 4 h clock starts at first sight, not at the real submission time, so it can run late by up to one pass interval or by however long Autopilot was off.
- **Test harness:** `npm test` fails inside a worktree because of the linked `node_modules`. Run from the main checkout after merge.
- **Other pre-existing failures** (list above) exist on the base branch and are not fixed here.

## Exact live validation steps after merge

1. **Set the action to Shadow first.** In Autopilot settings, set the MCS HVE escalation action to Shadow. Leave the other actions as they are.
2. **Let a few passes run** (a pass runs about every 5 minutes) while at least one down unit has an estimate waiting for approval.
3. **Look for shadow rows.** Find cards tagged "MCS HVE escalation" in shadow state, with no buttons. For each, check:
   - the unit and WR id match the real pending estimate;
   - the source reads OFFSITE · IMMEDIATE or INTERNAL · 4H as expected;
   - for internal ones, no card appears before 4 h from the estimate submission;
   - the amount and links are correct;
   - nothing appears for a unit that already shows an MCS High Value Estimate escalation in AAP (this checks the alias in Known limits);
   - no second row appears for the same estimate on later passes.
4. **Check that nothing was sent.** No DM reaches the MCS Buddy and no escalation is written in AAP while in Shadow.
5. **Switch to Approve mode.** The default is Approve.
6. **Find the card.** Look for "MCS High Value Estimate escalation" with the "⚠ MCS HVE escalation" tag and a primary button "Approve: open MCS HVE escalation". A "Send to MCS Buddy" button also appears.
7. **Approve once.** Click Approve. The escalation modal opens, aimed at MCS High Value Estimate and drafted. Check the text, then submit.
8. **Confirm one DM only.**
   - The MCS Buddy receives exactly one Slack DM, a short facts summary.
   - The card moves to `sent_dm` (delivered by Slack, channel `slack_mcs`) and the buttons disappear.
   - Wait for two or three more passes. No second card or DM should appear for the same estimate.
   - Do not click "Send to MCS Buddy" after approving. It is only for a failed or DM-only send.
9. **If no DM arrives,** check that exactly one enabled MCS Buddy with a Slack id exists in the Contact Book and that Slack is signed in. The warning toast names the reason (`NO_MCS_BUDDY`, `MULTIPLE_MCS_BUDDIES` or `SLACK_NOT_AUTHENTICATED`). Fix it and use "Send to MCS Buddy".
