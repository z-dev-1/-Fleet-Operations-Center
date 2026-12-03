// tests/autopilot-config-followup.test.js — settings.autopilot.followUp (off-site follow-up design
// §B15, §B19): defaults, re-validation of stored values, the main-side auto lock (patch ->
// LOCKED_V2 with the key path; stored auto -> approval + warning), range checks with the field
// path, the two-level merge in saveAutopilotPatch, persistence round-trip and cfgFp unchanged.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const C = require('../src/autopilot/config');
const F = require('./helpers/autopilot-fakes.cjs');

const resolve = (followUp) => C.resolveAutopilotConfig({ autopilot: followUp === undefined ? {} : { followUp } }, {});

describe('defaults (§B15)', () => {
  it('the resolved block equals the §B15 shape', () => {
    const cfg = resolve();
    expect(cfg.followUp).toEqual({
      enabled: true, shadow: false,
      actions: {
        offsiteUpdate: { mode: 'approval' }, updateRequest: { mode: 'approval' }, updateRequestRelay: { mode: 'off' },
        dealerQuestion: { mode: 'auto' }, completeFlag: { mode: 'approval' }, proposalText: { mode: 'approval' },
        dtnaUpdateRequest: { mode: 'approval' }, arrivalOffsiteUpdate: { mode: 'shadow' }, arrivalDealerNote: { mode: 'shadow' },
        decisionNeeded: { mode: 'approval' }, towCheck: { mode: 'approval' }, arrivalRequest: { mode: 'approval' },
        mcsBuddyEscalation: { mode: 'approval' }, mcsHveEscalation: { mode: 'approval' },
      },
      scope: 'offsite', staleHours: 24, farEtrCheckInDays: 2, stageStallBusinessDays: 5, aiDailyMax: 60, preEtrBusinessDays: 1,
      businessDays: true, commitmentGraceHours: 3, aiCommitmentFallback: true, aiCommitmentMinConfidence: 0.7, aiJudgment: true,
      escalateNoUpdateDays: 3, escalateOnCallAttempts: true, ourAskCooldownHours: 48, restageGapHours: 24, pendingExpiryHours: 72,
      closeThresholdHours: 4, maxAsks: 3, linksBlock: true, repeatRequestLine: true, dmHourlyMax: 6,
      businessHours: { enabled: false, start: 7, end: 18, days: [1, 2, 3, 4, 5] }, pruneDays: 30,
      towNudgeHours: 20, towBreachHours: 24,
    });
    expect(cfg.warnings).toEqual([]);
    expect(C.AUTO_LOCKED).toEqual(['offsiteUpdate', 'updateRequest', 'updateRequestRelay', 'completeFlag', 'proposalText', 'dtnaUpdateRequest',
      'arrivalOffsiteUpdate', 'arrivalDealerNote', 'decisionNeeded', 'towCheck', 'arrivalRequest', 'mcsBuddyEscalation', 'mcsHveEscalation']);
  });

  it('FEAT-6 item 9: mcsBuddyEscalation defaults to approval and auto is locked (stored -> approval + warning; patch -> LOCKED_V2)', () => {
    expect(C.FU_ACTIONS).toContain('mcsBuddyEscalation');
    const cfg = resolve({ actions: { mcsBuddyEscalation: { mode: 'auto' } } });
    expect(cfg.followUp.actions.mcsBuddyEscalation.mode).toBe('approval');
    expect(cfg.warnings).toEqual(['followup-auto-locked:mcsBuddyEscalation']);
    expect(C.saveAutopilotPatch({ followUp: { actions: { mcsBuddyEscalation: { mode: 'auto' } } } }, { store: F.settingsStore({}), env: {} }))
      .toEqual({ ok: false, code: 'LOCKED_V2', key: 'followUp.actions.mcsBuddyEscalation.mode' });
  });

  it('MCS HVE: mcsHveEscalation is registered, defaults to approval, and auto is locked (stored -> approval + warning; patch -> LOCKED_V2)', () => {
    expect(C.FU_ACTIONS).toContain('mcsHveEscalation');
    expect(C.AUTO_LOCKED).toContain('mcsHveEscalation');
    expect(C.FU_DEFAULTS.actions.mcsHveEscalation).toEqual({ mode: 'approval' });
    expect(resolve().followUp.actions.mcsHveEscalation.mode).toBe('approval');
    const cfg = resolve({ actions: { mcsHveEscalation: { mode: 'auto' } } });
    expect(cfg.followUp.actions.mcsHveEscalation.mode).toBe('approval');
    expect(cfg.warnings).toEqual(['followup-auto-locked:mcsHveEscalation']);
    expect(C.saveAutopilotPatch({ followUp: { actions: { mcsHveEscalation: { mode: 'auto' } } } }, { store: F.settingsStore({}), env: {} }))
      .toEqual({ ok: false, code: 'LOCKED_V2', key: 'followUp.actions.mcsHveEscalation.mode' });
    for (const mode of ['off', 'shadow', 'approval']) {
      expect(resolve({ actions: { mcsHveEscalation: { mode } } }).followUp.actions.mcsHveEscalation.mode).toBe(mode);
      expect(C.saveAutopilotPatch({ followUp: { actions: { mcsHveEscalation: { mode } } } }, { store: F.settingsStore({}), env: {} }).ok).toBe(true);
    }
  });

  it('FEAT-4 item 7: arrivalRequest defaults to approval and auto is locked; the old arrival keys stay valid', () => {
    expect(C.FU_ACTIONS).toEqual(expect.arrayContaining(['arrivalRequest', 'arrivalOffsiteUpdate', 'arrivalDealerNote']));
    const cfg = resolve({ actions: { arrivalRequest: { mode: 'auto' } } });
    expect(cfg.followUp.actions.arrivalRequest.mode).toBe('approval');
    expect(cfg.warnings).toEqual(['followup-auto-locked:arrivalRequest']);
    expect(C.saveAutopilotPatch({ followUp: { actions: { arrivalRequest: { mode: 'auto' } } } }, { store: F.settingsStore({}), env: {} }))
      .toEqual({ ok: false, code: 'LOCKED_V2', key: 'followUp.actions.arrivalRequest.mode' });
  });

  it('FEAT-3 item 6: towCheck defaults to approval, auto is locked; towNudgeHours / towBreachHours are 1-72 wall-clock hours', () => {
    expect(C.FU_ACTIONS).toContain('towCheck');
    const cfg = resolve({ actions: { towCheck: { mode: 'auto' } }, towNudgeHours: 0, towBreachHours: 73 });
    expect(cfg.followUp.actions.towCheck.mode).toBe('approval');
    expect(cfg.warnings).toContain('followup-auto-locked:towCheck');
    expect(cfg.followUp).toMatchObject({ towNudgeHours: 20, towBreachHours: 24 });
    expect(resolve({ towNudgeHours: 6, towBreachHours: 12 }).followUp).toMatchObject({ towNudgeHours: 6, towBreachHours: 12 });
    expect(C.saveAutopilotPatch({ followUp: { actions: { towCheck: { mode: 'auto' } } } }, { store: F.settingsStore({}), env: {} }))
      .toEqual({ ok: false, code: 'LOCKED_V2', key: 'followUp.actions.towCheck.mode' });
  });

  it('FEAT-2: decisionNeeded defaults to approval and auto is locked (stored -> approval + warning; patch -> LOCKED_V2)', () => {
    expect(C.FU_ACTIONS).toContain('decisionNeeded');
    const cfg = resolve({ actions: { decisionNeeded: { mode: 'auto' } } });
    expect(cfg.followUp.actions.decisionNeeded.mode).toBe('approval');
    expect(cfg.warnings).toEqual(['followup-auto-locked:decisionNeeded']);
    expect(C.saveAutopilotPatch({ followUp: { actions: { decisionNeeded: { mode: 'auto' } } } }, { store: F.settingsStore({}), env: {} }))
      .toEqual({ ok: false, code: 'LOCKED_V2', key: 'followUp.actions.decisionNeeded.mode' });
  });

  it('repair timeline §16 (D11): the arrival actions default to shadow and auto is locked (stored -> approval + warning)', () => {
    const cfg = resolve({ actions: { arrivalOffsiteUpdate: { mode: 'auto' }, arrivalDealerNote: { mode: 'auto' } } });
    expect(cfg.followUp.actions.arrivalOffsiteUpdate.mode).toBe('approval');
    expect(cfg.followUp.actions.arrivalDealerNote.mode).toBe('approval');
    expect(cfg.warnings).toEqual(['followup-auto-locked:arrivalOffsiteUpdate', 'followup-auto-locked:arrivalDealerNote']);
    expect(resolve().followUp.actions.arrivalOffsiteUpdate).toEqual({ mode: 'shadow' });
    for (const a of ['arrivalOffsiteUpdate', 'arrivalDealerNote']) {
      expect(C.saveAutopilotPatch({ followUp: { actions: { [a]: { mode: 'auto' } } } }, { store: F.settingsStore({}), env: {} }))
        .toEqual({ ok: false, code: 'LOCKED_V2', key: 'followUp.actions.' + a + '.mode' });
    }
  });
});

describe('stored values are re-validated on every read', () => {
  it('a stored auto for a locked action resolves to approval with warning followup-auto-locked:<a>; dealerQuestion auto stays auto', () => {
    const cfg = resolve({ actions: { updateRequest: { mode: 'auto' }, offsiteUpdate: { mode: 'auto' }, dealerQuestion: { mode: 'auto' } } });
    expect(cfg.followUp.actions.updateRequest.mode).toBe('approval');
    expect(cfg.followUp.actions.offsiteUpdate.mode).toBe('approval');
    expect(cfg.followUp.actions.dealerQuestion.mode).toBe('auto');
    expect(cfg.warnings).toEqual(['followup-auto-locked:offsiteUpdate', 'followup-auto-locked:updateRequest']);
  });

  it('invalid stored values fall back to the default (ranges, types, modes, business hours)', () => {
    const f = resolve({
      enabled: 'yes', staleHours: 0, aiDailyMax: 301, stageStallBusinessDays: 1, pruneDays: 6.5, aiCommitmentMinConfidence: 0.4,
      scope: 'everything', actions: { completeFlag: { mode: 'loud' }, proposalText: 'off' },
      businessHours: { enabled: true, start: 18, end: 7, days: [1, 9] },
    }).followUp;
    expect(f).toMatchObject({ enabled: true, staleHours: 24, aiDailyMax: 60, stageStallBusinessDays: 5, pruneDays: 30, aiCommitmentMinConfidence: 0.7, scope: 'offsite' });
    expect(f.actions.completeFlag.mode).toBe('approval');
    expect(f.actions.proposalText.mode).toBe('approval');
    expect(f.businessHours).toEqual({ enabled: true, start: 7, end: 18, days: [1, 2, 3, 4, 5] });
    const ok = resolve({ aiDailyMax: 0, staleHours: 168, scope: 'all', businessHours: { start: 6, end: 20, days: [5, 1, 1] } }).followUp;
    expect(ok).toMatchObject({ aiDailyMax: 0, staleHours: 168, scope: 'all' });
    expect(ok.businessHours).toEqual({ enabled: false, start: 6, end: 20, days: [1, 5] });
  });

  it('cfgFp is unchanged by any follow-up knob (investigation fingerprints are not reset)', () => {
    const a = resolve();
    const b = resolve({ enabled: false, shadow: true, staleHours: 48, actions: { updateRequest: { mode: 'off' } } });
    expect(C.cfgFp(b)).toBe(C.cfgFp(a));
  });
});

describe('saveAutopilotPatch followUp (§B15, §B19)', () => {
  it('auto for each AUTO_LOCKED action -> { ok:false, code:LOCKED_V2, key:followUp.actions.<a>.mode } and nothing is written', () => {
    for (const a of C.AUTO_LOCKED) {
      const st = F.settingsStore({});
      expect(C.saveAutopilotPatch({ followUp: { actions: { [a]: { mode: 'auto' } } } }, { store: st, env: {} }))
        .toEqual({ ok: false, code: 'LOCKED_V2', key: 'followUp.actions.' + a + '.mode' });
      expect(st.writes).toEqual([]);
    }
    const st = F.settingsStore({});
    expect(C.saveAutopilotPatch({ followUp: { actions: { dealerQuestion: { mode: 'auto' } } } }, { store: st, env: {} }).ok).toBe(true);
  });

  it('INVALID_INPUT with the field path for unknown keys, actions, modes and out-of-range values', () => {
    const bad = [
      [{ followUp: 'x' }, 'followUp'],
      [{ followUp: { nope: 1 } }, 'followUp.nope'],
      [{ followUp: { enabled: 1 } }, 'followUp.enabled'],
      [{ followUp: { staleHours: 0 } }, 'followUp.staleHours'],
      [{ followUp: { staleHours: 169 } }, 'followUp.staleHours'],
      [{ followUp: { aiDailyMax: 301 } }, 'followUp.aiDailyMax'],
      [{ followUp: { aiDailyMax: 1.5 } }, 'followUp.aiDailyMax'],
      [{ followUp: { stageStallBusinessDays: 16 } }, 'followUp.stageStallBusinessDays'],
      [{ followUp: { pendingExpiryHours: 11 } }, 'followUp.pendingExpiryHours'],
      [{ followUp: { aiCommitmentMinConfidence: 1.1 } }, 'followUp.aiCommitmentMinConfidence'],
      [{ followUp: { scope: 'fleet' } }, 'followUp.scope'],
      [{ followUp: { actions: { sendEmail: { mode: 'off' } } } }, 'followUp.actions.sendEmail'],
      [{ followUp: { actions: { updateRequest: { mode: 'loud' } } } }, 'followUp.actions.updateRequest.mode'],
      [{ followUp: { actions: { updateRequest: { mode: 'off', extra: 1 } } } }, 'followUp.actions.updateRequest.extra'],
      [{ followUp: { businessHours: { start: 24 } } }, 'followUp.businessHours.start'],
      [{ followUp: { businessHours: { start: 18, end: 7 } } }, 'followUp.businessHours.end'],
      [{ followUp: { businessHours: { days: [7] } } }, 'followUp.businessHours.days'],
      [{ followUp: { businessHours: { tz: 'x' } } }, 'followUp.businessHours.tz'],
    ];
    for (const [patch, key] of bad) {
      const st = F.settingsStore({});
      expect(C.saveAutopilotPatch(patch, { store: st, env: {} }), JSON.stringify(patch)).toEqual({ ok: false, code: 'INVALID_INPUT', key });
      expect(st.writes).toEqual([]);
    }
  });

  it('merges followUp one level deep and actions.<a> / businessHours one more level; persistence round-trip', () => {
    const st = F.settingsStore({ autopilot: { followUp: { staleHours: 12, actions: { offsiteUpdate: { mode: 'shadow' } }, businessHours: { enabled: true, start: 6 } } } });
    const r = C.saveAutopilotPatch({ followUp: { aiDailyMax: 10, actions: { updateRequest: { mode: 'off' } }, businessHours: { end: 20 } } }, { store: st, env: {} });
    expect(r.ok).toBe(true);
    expect(st.doc.autopilot.followUp).toEqual({
      staleHours: 12, aiDailyMax: 10,
      actions: { offsiteUpdate: { mode: 'shadow' }, updateRequest: { mode: 'off' } },
      businessHours: { enabled: true, start: 6, end: 20 },
    });
    const cfg = C.loadAutopilotConfig({ store: st, env: {} });
    expect(cfg.followUp).toMatchObject({ staleHours: 12, aiDailyMax: 10 });
    expect(cfg.followUp.actions).toMatchObject({ offsiteUpdate: { mode: 'shadow' }, updateRequest: { mode: 'off' }, dealerQuestion: { mode: 'auto' } });
    expect(cfg.followUp.businessHours).toEqual({ enabled: true, start: 6, end: 20, days: [1, 2, 3, 4, 5] });
    expect(r.config.followUp).toEqual(cfg.followUp);
  });

  it('setConfig through the facade maps the LOCKED_V2 key to field', () => {
    F.freshDb('cfgfu');
    const env = F.mkEnv();
    expect(env.ap.setConfig({ followUp: { actions: { proposalText: { mode: 'auto' } } } }))
      .toEqual({ ok: false, code: 'LOCKED_V2', field: 'followUp.actions.proposalText.mode' });
    expect(env.ap.setConfig({ followUp: { shadow: true } }).config.followUp.shadow).toBe(true);
  });
});
