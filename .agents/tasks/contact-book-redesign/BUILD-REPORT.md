# Contact Book redesign: BUILD-REPORT

Branch `feat/contact-book-redesign` (worktree `.worktrees/contact-book`). Not merged, not pushed. Electron was never launched and no test touches the network.

## What was built
- **Dealers tab (live).** A main-process locator module (`src/dealers/locator.js`) reads the public OEM Dealer Locator files on demand, reuses them in memory for 10 minutes and keeps the last good copy on disk (shown as "offline copy" if a fetch fails). Shapes are validated and capped; the renderer never fetches. The tab has search by site, address or unit, filters, a Leaflet/OpenStreetMap map, and per-dealer On/Off, Do not use, Last resort and note flags that survive a locator refresh.
- **Sites tab.** Domiciles from fleet data merged with the Contact Book domicile entries (address, gate code and key location stay as stored). Unlisted sites are geocoded with Nominatim (1 request/s, cached per address on disk).
- **People tab.** Slack contacts plus roster-imported people, grouped by role, with a "New, needs review" inbox (suggested role, one-click confirm), role presets with plain-language summaries, scope chips (operators x domiciles, each "All" or a list), per-contact auto-reply switch, bulk edit with a confirmation preview, a "who can do what" table, per-field lock icons, audit history, and Slack profile photos (initials when missing).
- **Gear panel.** The contact and DM auto-reply settings moved out of Settings into the Contact Book gear panel, with unchanged storage and engine behavior. The Partner auto-reply section stays in Settings.
- **Autopilot dealer pick.** A pure rule in `src/autopilot/dealer-pick.js`, a pure trigger in `dealer-trigger.js`, and a Block Kit "DEALER WO REQUEST" ticket for `mcsBuddyEscalation` with a mrkdwn text fallback.

## The dealer rule
Candidates come from the locator near the unit's origin (domicile site, else geocoded address) that serve the unit's make or "All makes". Excluded: dealers the user turned Off or marked Do not use, locator rating 0, and on-site vendors. CNG units (and units of unknown fuel) only get `cng`-tagged dealers; if none qualifies the ticket says "needs review". Sort by distance; take the closest with fewer than 4 open units (counts from `dealer_counts.json`), otherwise the next one with room; user star ratings and the Reach tie-break apply as designed in DESIGN.md section 5. Last-resort dealers are used only when nothing else qualifies. If none qualifies the nearest non-excluded dealer is used and the ticket is marked "needs review". The result carries a one-line reason. The user's own pick for a unit still wins.

## Migration and backup
`src/services/contact-migrations.js` runs once at the first launch after merge: it writes `contacts-`, `sender-profiles-` and `vendors-only-<ISO>.json` under `<app data>/backups/contact-book-redesign/`, re-reads and verifies them, and only then removes vendor cards that have no Slack id (Slack-id vendor cards are kept). Slack and domicile entries are untouched (tests compare them to the backup). It is idempotent, and a sweep removes vendor cards that a not-yet-migrated host syncs back in. Roster-imported `person` contacts are kept (covered by the migration test).

## Consumers
Vendor consumers now read the live locator through a legacy-shaped adapter: `dealer-wo-modal`, `wr-modal` (tow lists, AI vendor book), `orcha-fab` dealer email fallback, `src/orcha/ai-context.js` (gate code and key location only for internal audiences, from domicile contacts), the FAS vendor-contact tool. `src/ai/memory.js` is unchanged (its "vendor" is a memory category). The vendor lock for people (never lifecycle or create WR, never covering) is enforced in the main process.

## Held WR (Cannot Complete / Cancelled / Vendor rejected)
A held unplanned WR stays the unit's primary WR until a new unplanned WR is created. Consumers that see it: the fleet row (WR fields, service URL, RO, vendor, title, issue), journey tracked WR, the dealer ticket, follow-ups and the out-of-scope detector.
**Limit:** `journey.stampRows` applies the hold after the fleet build (`window/index.js`, `aap-api.js`, standby). Anything that reads the pre-stamp rows inside `aap_api` does not see it. Evidence: `tests/rt-journey-hold.test.js` and, new in this pass, `tests/held-wr-readers.test.js` (a stamped 322377 row goes through the DBR review engine and the SOS/EOS-shaped email export `asana/email-export` -> `emailBuilder.buildEmail`, read-only, nothing sent or snapshotted). The real SOS/EOS builder/scheduler were not modified or run.

## Fuel
`row.fuelType` comes from the AAP asset text, else a VIN decode (vPIC, cached), else the model name. It is not part of the bulk asset search fields, so on a fresh sync it fills in from the per-asset path or the cache and a background VIN batch lands on the next sync. Readers of `r.fuelType` (scheduler pipeline, Asana export, ipc/misc, DBR) read it as-is; the DBR and email export render checks are in `tests/fuel-capture.test.js` and `tests/held-wr-readers.test.js`. `normalizeFuel` keeps parity with the old mapper, so **gasoline maps to "Diesel"** (documented in code; harmless for the CNG rule).

## Slack enrichment and photos
`users.info` now also keeps email, title, timezone, custom fields (allow-listed by label from `team.profile.get`), phone (`slackPhone`, never copied to `phone`), flags and the 72/192 px photo URLs. `team.info` gives the company for Slack Connect contacts (cached per team id). `team.info` and `team.profile.get` are on the lane's READ_METHODS. Automated writes can only set the SAFE_FIELDS list and can never grant trusted permissions or covering. The first backfill fills emails that were not stored before: the probe measured 137 emails against 97 stored, so about 40 are expected (an estimate; the real count is logged by the first run and not measured here). Contacts auto-added from Slack are re-checked 7 days after they were added and then weekly (leader host, 20 per hour).
Photos are fetched in the main process (https only, host allow-list `*.slack-edge.com`, `*.slack-files.com`, `*.slack.com`, **plus `secure.gravatar.com`** because Slack serves some profile photos from Gravatar; 256 KB cap, image content type and magic-byte check), cached by Slack id and hash, refetched only when the URL changes, and sent to the renderer as data URLs. They never go into an AI prompt.

## Auto-reply exclusions
Per-contact Off is enforced in the DM loops (top level and thread replies), the channel-watch partner loop, the PM-alert scan and `runner.handleInbound`; the global switch still wins. The Just Me channel is not gated (it is the operator's own channel). Off writes a "manual reply needed" log entry instead of replying.

## Text fallback
The ticket posts Block Kit with the existing token. If Slack rejects the blocks with one of a closed list of errors (`invalid_blocks`, `invalid_blocks_format`, `invalid_arguments`, `msg_too_long`, "blocks too large", "too many blocks") the app retries once as plain text (<= `DM_TEXT_MAX` 1800). Network errors, rate limits and auth errors do not retry as text. Verify the live blocks post once after merge.

## Test results vs baseline
- Full suite this pass (`%TEMP%\cb-int-iter2-full.txt`): 22 failed files / 25 tests, 815 files passed (iteration 1: 22 files / 24 tests). Known red on base: email-api-sos-eos-untouched, email-intel-static-guards, rt-no-side-effects, email-timeline-digest, email-intel-restart, email-intel-cases. Re-run alone, the others passed except justme-context-smoke and justme-context-extract-host (worktree `pdfjs-dist` pin lookup, environment). `midway-auth-supervisor-phase-a`, `email-triage-autoscan-guard` and `workers-isolation-fork` fail under full-suite load with a different test each run and pass alone.
- `tests/autopilot-no-write.test.js` 37/37 and `tests/followup-template-parity.test.js` 619/619 (656 together). Both text twins are unchanged.
- Build: `vite build` passes. ESLint cannot run (the repo has no `eslint.config.*`, same on base); `node --check` on changed src files is clean.

## Known limits
- The new CSS (`contact-book.css`) and the map were never viewed: Electron was not launched.
- `dealers:ticket-preview` for the unit path returns no `followupId`, so "Recompute" shows only for a ticket already on the board.
- The reaction buttons (checkmark, repeat, no-entry) on the ticket are designed (DESIGN 9.8) and deferred.
- `tools/import_dealers.js` (old dev one-off) is obsolete.
- `justme-context-smoke` pdfjs pin check fails in the worktree only.

## Verify after merge
1. Launch the app and open Contact Book: three tabs (Dealers, Sites, People).
2. Check `<app data>/backups/contact-book-redesign/` holds the three timestamped files, and the vendor cards are gone while Slack contacts, roster people and domicile entries remain.
3. Dealers: search for ABE40 and for BUF (unlisted, geocoded); check the "updated / fetched" line and Refresh; toggle a dealer Off and check it survives Refresh.
4. People: open New · needs review, confirm a suggested role, flip a contact's auto-reply Off, and run a bulk edit preview.
5. In Autopilot, preview a dealer ticket for a unit needing a dealer; send it once in Approve mode and confirm the Block Kit message (or the text fallback) in the MCS Buddy DM.
