import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, type TestEnv } from '../helpers/harness.js';
import { InvoClient } from '../../src/invo/client.js';
import { APP_VERSION_STATE, checkInvoAppVersion, type AppVersionCheck } from '../../src/invo/app-version.js';

let t: TestEnv;
beforeEach(async () => { t = await makeTestEnv(); });
afterEach(async () => { await t.close(); });

const HOUR = 3600_000;
const later = (ms: number) => { t.clock.now = new Date(t.clock.now.getTime() + ms); };
const upgradeCalls = () => t.invo.calls.filter(c => c.path === '/v1_0/app_requires_upgrade');
const alerts = async () => (await t.db.query(`SELECT kind, message FROM notifications ORDER BY id`)).rows;
const events = async () => (await t.db.query(`SELECT severity, message FROM system_events WHERE kind='invo_app_version' ORDER BY id`)).rows;

describe('Invo app version', () => {
  it('sends the version, release and build number headers the way Invo\'s web app does', async () => {
    const c = new InvoClient({ baseUrl: 'https://invo.test', appVersion: '0.0.96', appRelease: '1.1.10', appBuildNumber: '94', fetchImpl: t.invo.fetch },
      { getRefreshToken: async () => t.invo.refreshToken });
    await c.getFeed('following');
    expect(t.invo.lastHeaders).toMatchObject({ 'x-app-version': '0.0.96', 'x-app-release': '1.1.10', 'x-app-build-number': '94', 'x-platform': 'web' });

    const bare = new InvoClient({ baseUrl: 'https://invo.test', appVersion: '0.0.96', fetchImpl: t.invo.fetch }, { getRefreshToken: async () => t.invo.refreshToken });
    await bare.getFeed('following');
    expect(Object.keys(t.invo.lastHeaders)).not.toContain('x-app-release');
    expect(Object.keys(t.invo.lastHeaders)).not.toContain('x-app-build-number');
  });

  it('defaults to the version Invo\'s current web app sends', () => {
    expect(t.ctx.env).toMatchObject({ INVO_APP_VERSION: '0.0.96', INVO_APP_RELEASE: '1.1.10', INVO_APP_BUILD_NUMBER: '94' });
  });

  it('checks once a day, asking with the configured version, and stays quiet while Invo is happy', async () => {
    const r = await checkInvoAppVersion(t.ctx);
    expect(r).toMatchObject({ status: 'ok', version: '0.0.96', notified: 'ok' });
    expect(upgradeCalls().at(-1)?.body).toEqual({ appVersion: '0.0.96' });
    later(23 * HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toBeNull(); // not due yet
    expect(upgradeCalls()).toHaveLength(1);
    later(2 * HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toMatchObject({ status: 'ok' });
    expect(upgradeCalls()).toHaveLength(2);
    expect(await alerts()).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it('alerts once when an upgrade becomes recommended, again when required, and when it is fine again', async () => {
    await checkInvoAppVersion(t.ctx);
    t.invo.upgrade = { forceUpgrade: false, recommendUpgrade: true };
    later(25 * HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toMatchObject({ status: 'recommended', notified: 'recommended' });
    later(25 * HOUR);
    await checkInvoAppVersion(t.ctx); // same answer: no second alert
    let a = await alerts();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ kind: 'api_failure' });
    expect(a[0].message).toContain('Invo recommends an app upgrade for version 0.0.96');

    t.invo.upgrade = { forceUpgrade: true, recommendUpgrade: true };
    later(25 * HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toMatchObject({ status: 'required' });
    a = await alerts();
    expect(a).toHaveLength(2);
    expect(a[1].message).toContain('Invo now REQUIRES an app upgrade for version 0.0.96');

    t.invo.upgrade = { forceUpgrade: false, recommendUpgrade: false };
    later(25 * HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toMatchObject({ status: 'ok', notified: 'ok' });
    a = await alerts();
    expect(a).toHaveLength(3);
    expect(a[2].message).toContain('no longer asks to upgrade');
    expect((await events()).map(e => e.severity)).toEqual(['warn', 'error', 'info']);
  });

  it('checks right away when the configured version changes', async () => {
    await checkInvoAppVersion(t.ctx);
    t.ctx.env = { ...t.ctx.env, INVO_APP_VERSION: '0.0.97' };
    later(HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toMatchObject({ version: '0.0.97', status: 'ok' });
    expect(upgradeCalls().at(-1)?.body).toEqual({ appVersion: '0.0.97' });
  });

  it('a failed check is logged once, retried hourly, and never alerts by itself', async () => {
    t.invo.upgrade = { forceUpgrade: false, recommendUpgrade: true };
    await checkInvoAppVersion(t.ctx); // recommended → 1 alert
    t.invo.failPaths.set('/v1_0/app_requires_upgrade', 500);
    later(25 * HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toMatchObject({ status: 'error', notified: 'recommended' });
    later(HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toMatchObject({ status: 'error' }); // retried: due after an error
    expect((await events()).filter(e => e.severity === 'warn' && e.message.startsWith('Could not check'))).toHaveLength(1);
    t.invo.failPaths.delete('/v1_0/app_requires_upgrade');
    later(HOUR);
    expect(await checkInvoAppVersion(t.ctx)).toMatchObject({ status: 'recommended' }); // unchanged answer: no new alert
    expect(await alerts()).toHaveLength(1);
    expect((await t.ctx.state.get<AppVersionCheck>(APP_VERSION_STATE))?.notified).toBe('recommended');
  });

  it('does nothing without an Invo connection', async () => {
    t.ctx.invo = null;
    expect(await checkInvoAppVersion(t.ctx)).toBeNull();
  });
});
