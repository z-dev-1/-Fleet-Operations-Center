# BUILD-REPORT: GRASP transport for SharePoint pushes

Branch `feat/sp-grasp-transport`. Request: use GRASP for SharePoint pushes for now; Long Dwell and DBR come later.

## What changed
New GRASP layer (`src/grasp/`):
- `client.js`: spawns `grasp-mcp.exe serve`, serializes calls, classifies errors into `GRASP_*` codes.
- `sharepoint.js`: resolves each workbook to driveId+itemId, downloads, edits, runs the conflict check, writes a backup, uploads, and verifies by read-back.
- `xlsx_edit.js`: Node-side XML edit.

Modified:
- `src/scrapers/sharepoint_push.js`: transport selection (`auto | grasp | browser`), fallback, approval gate, one log line per run, `lastRun` persisted.
- `src/scrapers/sp_push_script.js`: edit logic shared with the Node side.
- `src/ipc/sharepoint.js`, `src/ipc/settings.js` (`sharepoint` added to reserved keys), `src/store/index.js`, `preload.js`, `renderer/src/js/bridge.js`, `renderer/src/js/views/schedulers.js` (transport select, Recheck, approve button, backup location line), `src/cluster/sync-engine.js` (one-line change).

Tooling and tests:
- `scripts/sp-grasp-dryrun.js`: the only entry point for a dry run.
- Fixtures under `tests/fixtures/` (grasp fake world, observed reply shapes with key names only, SP builder, pre-refactor browser script baseline).
- Test files: `grasp-client`, `sp-edit-equivalence`, and `sp-grasp-{backup,conflict,normalize,resolve,selection,settings-reserved,status,store-key}`.

## Transport decision
The workbook is edited in Node as XML (download the file, edit the zip, upload it). The alternative, `update_workbook_range` / `add_workbook_table_rows`, was rejected. The existing edit writes inline-string cells, clones a wrap-text style for column K, and injects hyperlinks and their relationships. Those are file-level changes the range tools cannot make. Doing the edit in Node keeps the output byte-equal to the browser path. This was checked on the real files (all zip entries equal).

## Fallback rules
- Setting `settings.sharepoint.transport`: `auto` (default, also used for invalid values), `grasp`, `browser`. Note: today's default is `auto`, not GRASP-only. To use only GRASP, set it to `grasp` in the Schedulers overlay.
- Approval gate `graspWriteApproved` defaults to `false`. While false, GRASP is read-only. `auto` uses the browser. `grasp` ends the run as failed with `SP_NOT_APPROVED` and writes nothing.
- `auto` falls back to the browser only before any upload has started, and only for: binary missing, spawn failed, init failed, timeout, crash, auth error. The browser auth prelude then runs once.
- No fallback for: `SP_FILE_NOT_FOUND`, `SP_AMBIGUOUS`, `SP_WORKBOOK_CHANGED`, `SP_EDIT_FAILED`, `SP_BACKUP_FAILED`, `SP_SIZE_LIMIT`, `GRASP_TOOL_ERROR`, `GRASP_PROTOCOL`, `SP_UPLOAD_FAILED`, rate limit. The workbook is marked failed and the loop continues.
- Timeout, crash, auth error or 429 after the upload call was sent is `SP_UPLOAD_UNKNOWN`. There is no fallback. A read-back verify decides `verified` or `verification-pending`.
- In `grasp` mode a failed readiness check ends the run (`auth-failed` for auth, else `failed`).
- Conflict check: version is `lastModifiedDateTime + size`, because `get_drive_item` returns no eTag or cTag. A change between download and upload blocks the push. Two saves in the same second with equal size would not be caught. The upload has no If-Match, so a change in the seconds after the check is overwritten, and the backup is the recovery.

## What ran live
Read tools only, against the signed-in `grasp-mcp`:
- Ping (`get_profile`, `list_sharepoint_sites`): ok.
- Resolve all 3 configured workbooks, `get_drive_item`, one download each: ok after a fix. Site search returned nothing for hyphenated site names, so the lookup now searches with spaces first (unit test added).
- Full dry run through the real `pushToSharePoint()` with `transport=grasp` on all 3 workbooks with real fleet rows: 0 errors, 0 uploads, no backup, edit time 40 to 395 ms (target under 2 s).
- Parity with the pre-refactor browser script on the same bytes: all zip entries byte-equal and the same counts for all 3 workbooks. No cell at or above the header row changed.
- Supplemental app boot with an empty temp profile: "Bootstrap complete", no errors.

Inherited behavior, not new: the edit trims pre-filled formula cells below the data (down to row 500). The browser path does the same. This is a product question.

## What did not run live
- A real upload, the backup write before an upload, and the conflict check firing on a real change. These are covered only by fake-client unit tests.
- The OneDrive write round trip was skipped. The installed `grasp-mcp` has no file delete tool, and it would have put shared data in a personal OneDrive.
- A real auth-lapse reply, so the auth pattern list is unverified against real wording. Unmatched wording becomes `GRASP_TOOL_ERROR` and does not fall back.
- `npm start` from the worktree: blocked by the single-instance lock held by the user's running app.
- Any write to the AFP-FAS workbooks.

## Test results vs known-red baseline
All 852 vitest files were run one at a time: 844 pass, 8 fail. None of the failures comes from this branch.
- Required: `autopilot-no-write` 37/37, `followup-template-parity` 619/619. All branch test files pass. Live-report run of the GRASP, sharepoint and longdwell-sp files: 12 files, 202 tests passed.
- Known pre-existing red (6 files): `email-api-sos-eos-untouched`, `email-intel-static-guards`, `rt-no-side-effects`, `email-timeline-digest`, `email-intel-restart`, `email-intel-cases`. The diff-guard ones already differed at the parent commit. For `rt-no-side-effects` and `email-timeline-digest` the branch edits files on their lists, but those files already differed at the parent commit.
- Environment, not code: `justme-context-smoke` (worktree `node_modules` lacks `pdfjs-dist` and `mammoth`; run `npm install` there), `workers-isolation-fork` (real-process timing flake, a different test failed on each run).

## Verify after merge
1. Run the GRASP and SP test files one at a time (`npx vitest run tests/<file>`). Expect the failures listed above and no others.
2. Run `node scripts/sp-grasp-dryrun.js --dry-run --workbook <index>` for each workbook. Expect 0 errors and no upload or backup.
3. Open the Schedulers overlay. Check that the transport select and Recheck work, and that the backup location line shows.
4. **The first real push to the shared AFP-FAS workbooks needs the user's explicit OK.** Do not click "Approve GRASP writes" or push until the user says so. Until approved, GRASP stays read-only.
5. After approval, push one workbook first. Check the backup file appeared, the read-back verify says `verified`, and the workbook opens correctly in SharePoint.
6. Then set transport to `grasp` if GRASP-only is wanted.

## Restore from the local backup
Before each upload the original bytes are saved under `<data dir>\sp-backups\<workbookKey>\<timestamp>-<n>.xlsx`, with a `.json` sidecar (itemId, driveId, size, sha256, version, pushedAt). Retention is the newest 5 per workbook and 14 days, always the newest 2, with a 1 GB cap. There is no restore button. To restore, pick the backup that precedes the bad push, check its sha256 against the sidecar, and upload it by hand over the SharePoint file (SharePoint version history is a second option). Run this only with the user's OK.
