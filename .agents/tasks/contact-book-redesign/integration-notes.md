# Integration notes (iteration 1)

Runs from the main checkout's vitest with --root <worktree>. Outputs: %TEMP%\cb-int-full-1.txt (full), cb-int-sus-1/2.txt (re-runs).

## Build / lint
- `eslint src/ renderer/src/`: cannot run. The repo has no eslint.config.* (ESLint 9.39 aborts; same on base). Substitute: `node --check` on all 63 changed src files vs 4ede57d: 0 syntax errors.
- `vite build` (renderer, outDir in %TEMP%): passes.

## Full vitest (before fixes): 22 failed files / 24 tests; 814 files passed
Known red per TASK.md (not touched): email-api-sos-eos-untouched, email-intel-static-guards, rt-no-side-effects, email-timeline-digest, email-intel-restart, email-intel-cases; flakes: aperia-share-store, email-api-reconcile, email-api-scan.
Suspects re-run alone:
- Passed alone (load flakes): ai-core-phase6-memory-perf-golden, ai-gateway-deep-scan-source, dealer-route, dtna-redaction, email-intel-staged, slack-channel-speedup, workers-adopt-email-triage, zoom-studio-obs, email-api-flag-off-parity, justme-context-extract-host.
- justme-context-smoke: pdfjs-dist pin reads 'missing' in the worktree (environment, unrelated to this branch).
- Real seam failures, fixed:
  1. tests/autopilot-ipc.test.js (FEAT-6 item 9): the contact-recheck start line was inserted between the followup-assist start and the followup-mcs registration, breaking their required adjacency. Moved the recheck line after the MCS line in src/ipc/index.js.
  2. tests/quick-source-policy.test.js: the 'VRE' / 'RCA' source tags in src/rca/autofill.js (site primary vendor capture) were unclassified. They are store capture tags, not AI sources: added to NOT_AI_SOURCE_TAGS.

## Explicit gates (after fixes)
- tests/autopilot-no-write.test.js: 37/37
- tests/followup-template-parity.test.js: 619/619
- Re-run of autopilot-ipc, quick-source-policy, email-api-flag-off-parity, justme-context-extract-host, dealer-route, slack-lane*: all pass.
# Integration notes (iteration 2: review findings)
Same runner (main checkout vitest, --root worktree). Outputs: %TEMP%\cb-int-iter2-full.txt (full), cb-int-iter2-a/c/sus/sus2/mid/gates.txt.
- Finding 1 (People membership): isPerson = slack + person (roster). Roster row shows initials, scope chips, disabled auto-reply toggle. Roster fixture added to contact-book-people-dom.test.js and to the contact-migration.test.js kept-counts test (kept.other 1, r1 kept untouched). DESIGN 11.3 documents the rule.
- Finding 2 (held WR / fuel): new tests/held-wr-readers.test.js: stamped 322377 row through DBR review-engine and asana/email-export -> emailBuilder.buildEmail (SOS/EOS shape, read-only). Passes.
- Finding 3: BUILD-REPORT.md written.
- Finding 4: DESIGN.md reconciled (src/autopilot edits list, Ready for pickup text).
- Finding 5: documented the unit-path limit in src/ipc/dealers.js and the report (no behavior change).
- Finding 6: gasoline->Diesel documented in fuel-normalize.js and the report.
- Full suite: 22 failed files / 25 tests, all known-red, flakes or environment; re-runs alone pass except known red and justme-context-*. autopilot-no-write 37/37, followup-template-parity 619/619.
