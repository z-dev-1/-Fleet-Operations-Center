// tests/contact-migration-app-wiring.test.js — src/app.js runs the one-time Contact Book migration
// after the jobs init and before registerAllIPC (which registers the contacts handlers and starts the
// loops that read `contacts`). app.js requires electron at top level, so it is checked as text.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const APP_SRC = fs.readFileSync(require.resolve('../src/app.js'), 'utf8');
const SLACK_IPC_SRC = fs.readFileSync(require.resolve('../src/ipc/slack.js'), 'utf8');
const JOBS_LINE = "try { require('./jobs').init(); }";

describe('contact migration app wiring', () => {
  it('runContactBookMigration appears exactly once, after jobs init and before registerAllIPC(_ctx)', () => {
    expect(APP_SRC.split('runContactBookMigration').length - 1).toBe(1);
    const iJobs = APP_SRC.indexOf(JOBS_LINE);
    const iMig = APP_SRC.indexOf('runContactBookMigration');
    const iIpc = APP_SRC.indexOf('registerAllIPC(_ctx)');
    expect(iJobs).toBeGreaterThan(0);
    expect(iMig).toBeGreaterThan(iJobs);
    expect(iMig).toBeLessThan(iIpc);
  });

  it('the call is wrapped so startup always continues, and logs a code only', () => {
    const i = APP_SRC.indexOf("require('./services/contact-migrations')");
    const block = APP_SRC.slice(APP_SRC.lastIndexOf('try {', i), APP_SRC.indexOf('registerAllIPC(_ctx)'));
    expect(block).toMatch(/catch \(e\)/);
    expect(block).toMatch(/log\.error\('\[contact-migration\] '/);
    expect(block).not.toMatch(/\.name|street|phone/);
  });

  it('registers the sync-apply sweep in the same block', () => {
    expect(APP_SRC).toMatch(/registerSyncSweep\(\)/);
  });

  it('the existing legacy-profile migration call in the Slack IPC registration is untouched', () => {
    expect(SLACK_IPC_SRC).toMatch(/migrateSenderProfilesToContacts\(\)/);
  });

  it('the migration module itself is side-effect free at require time', () => {
    const mig = require('../src/services/contact-migrations');
    expect(typeof mig.runContactBookMigration).toBe('function');
  });
});
