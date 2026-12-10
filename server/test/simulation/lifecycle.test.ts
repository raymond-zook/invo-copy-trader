import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestEnv, setupTrading, type TestEnv } from '../helpers/harness.js';
import { baseline, cycle, follow, orders, paperSzi, positions, signals } from '../helpers/flow.js';
import { SignalProcessor } from '../../src/signals/processor.js';
import { FeedMonitor } from '../../src/signals/monitor.js';

let t: TestEnv;
beforeEach(async () => {
  t = await makeTestEnv();
  await follow(t, 'trader1');
  await follow(t, 'trader2');
  await setupTrading(t);
  await baseline(t);
});
afterEach(async () => { await t.close(); });

describe('copy lifecycle (paper, full pipeline)', () => {
  it('first start treats existing posts as baseline (never copies history)', async () => {
    const t2 = await makeTestEnv();
    await follow(t2); await setupTrading(t2);
    t2.invo.post({ baseId: 'old1' });
    await cycle(t2);
    expect((await signals(t2))[0]).toMatchObject({ status: 'ignored' });
    expect(await orders(t2)).toHaveLength(0);
    await t2.close();
  });

  it('long entry → long copy with transparent sizing', async () => {
    t.invo.post({ baseId: 'b1', long: true, lev: 5, entry: 140 });
    await cycle(t);
    const [p] = await positions(t);
    expect(p).toMatchObject({ coin: 'SOL', direction: 'long', status: 'open', mode: 'paper' });
    expect(p.size).toBe(0.35); // $50 / $140 floored to 0.01
    expect(Number(p.leverage)).toBe(5);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35);
    const d = (await t.db.query('SELECT * FROM copy_decisions')).rows[0];
    expect(d.decision).toBe('accept');
    expect(d.sizing.steps.length).toBeGreaterThan(3);
    expect(d.risk_checks.every((c: any) => c.passed)).toBe(true);
    expect((await signals(t)).at(-1)).toMatchObject({ event_type: 'open', status: 'executed' });
  });

  it('short entry → short copy', async () => {
    t.invo.post({ baseId: 'b2', coin: 'ETH', long: false, lev: 3, entry: 3500 });
    await cycle(t);
    const [p] = await positions(t);
    expect(p.direction).toBe('short');
    expect(await paperSzi(t, 'ETH')).toBeCloseTo(-0.0142);
  });

  it('ACCEPTANCE 1: one source event → at most one copied action (duplicates and replays)', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    // replay: the same post appears again (feed re-delivery) and the processor runs again
    const again = JSON.parse(JSON.stringify(t.invo.feed[0]));
    t.invo.feed.unshift(again);
    await t.ctx.state.set('feed_seen_posts', []);
    await cycle(t); await cycle(t);
    await new SignalProcessor(t.ctx).drain();
    expect((await orders(t)).filter(o => o.purpose === 'open')).toHaveLength(1);
    expect(await signals(t)).toHaveLength(1); // the replayed post is deduplicated at ingestion
  });

  it('ACCEPTANCE 2: increases and partial reductions are mirrored proportionally', async () => {
    t.invo.post({ baseId: 'b1', size: 1 });
    await cycle(t);
    t.invo.post({ baseId: 'b1', size: 2 });
    await cycle(t);
    expect((await positions(t))[0].size).toBe(0.7);
    t.invo.post({ baseId: 'b1', size: 0.5 });
    await cycle(t);
    expect((await positions(t))[0].size).toBe(0.18); // 0.35 × 0.5 = 0.175 → ceil to 0.18 (never over-reduce)
    const red = (await orders(t)).filter(o => o.purpose === 'reduce');
    expect(red).toHaveLength(1);
    expect(red[0].reduce_only).toBe(true);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.18);
    expect(t.invo.calls.filter(c => /^\/dex\/(position|mimic)/.test(c.path))).toHaveLength(0); // paper: nothing reported to Invo
  });

  it('ACCEPTANCE 3: a source exit closes the correct copied position only', async () => {
    t.invo.post({ baseId: 'a', trader: 'trader1', coin: 'SOL' });
    t.invo.post({ baseId: 'b', trader: 'trader2', coin: 'SOL' });
    t.invo.post({ baseId: 'c', trader: 'trader2', coin: 'ETH', long: false, entry: 3500 });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.7);
    t.invo.post({ baseId: 'a', trader: 'trader1', open: false });
    await cycle(t);
    const ps = await positions(t);
    expect(ps.find(p => p.trader_id && p.status === 'closed')).toBeTruthy();
    expect(ps.filter(p => p.status === 'open')).toHaveLength(2);
    expect(await paperSzi(t, 'SOL')).toBeCloseTo(0.35); // trader2's SOL copy untouched
    expect(await paperSzi(t, 'ETH')).toBeLessThan(0);
  });

  it('ACCEPTANCE 4: a closing order can never reverse the position', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    // the exchange position was flipped outside the app (short 1 SOL) — DB still says long 0.35
    await t.db.query(`UPDATE paper_positions SET szi=-1 WHERE coin='SOL'`);
    t.invo.post({ baseId: 'b1', open: false });
    await cycle(t);
    expect((await orders(t)).filter(o => o.purpose === 'close')).toHaveLength(0); // refused, nothing sent
    expect(await paperSzi(t, 'SOL')).toBe(-1);
    expect((await positions(t))[0].status).toBe('needs_review');
    expect((await t.ctx.state.getTradingState()).state).toBe('paused_entries');
    expect((await signals(t)).at(-1).status).toBe('needs_review');
  });

  it('close size is capped by the live exchange size and orders are reduce-only', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    await t.db.query(`UPDATE paper_positions SET szi=0.2 WHERE coin='SOL'`); // exchange smaller than DB
    t.invo.post({ baseId: 'b1', open: false });
    await cycle(t);
    const c = (await orders(t)).filter(o => o.purpose === 'close');
    expect(c[0].size).toBe(0.2);
    expect(c.every(o => o.reduce_only)).toBe(true);
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('a second close signal for the same source position does nothing', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    t.invo.post({ baseId: 'b1', open: false });
    t.invo.post({ baseId: 'b1', open: false }); // duplicate close post
    await cycle(t);
    expect((await orders(t)).filter(o => o.purpose === 'close')).toHaveLength(1);
  });

  it('opposite-direction copy on the same asset is rejected (HL nets per asset)', async () => {
    t.invo.post({ baseId: 'a', trader: 'trader1', long: true });
    t.invo.post({ baseId: 'b', trader: 'trader2', long: false });
    await cycle(t);
    const s = await signals(t);
    expect(s.at(-1).status).toBe('rejected');
    expect(s.at(-1).status_reason).toMatch(/opposite-direction/);
  });

  it('ACCEPTANCE 7: stale and unverified signals are rejected; stale exits are still honoured', async () => {
    t.invo.post({ baseId: 's1', at: new Date(Date.now() - 600_000) });
    t.invo.post({ baseId: 'u1', verified: false, coin: 'ETH' });
    await cycle(t);
    const s = await signals(t);
    expect(s.find(x => x.source_event_key.startsWith('post:') && x.status_reason?.includes('old'))).toBeTruthy();
    expect(s.find(x => x.status_reason?.includes('not a verified'))).toBeTruthy();
    expect(await orders(t)).toHaveLength(0);
    // a fresh entry, then a stale-looking close → still closed
    t.invo.post({ baseId: 'f1' });
    await cycle(t);
    t.invo.post({ baseId: 'f1', open: false, at: new Date(Date.now() - 3600_000) });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBe(0);
  });

  it('increase for a source position we never copied does not open one', async () => {
    t.invo.post({ baseId: 'x', size: 1, at: new Date(Date.now() - 600_000) }); // stale → rejected
    await cycle(t);
    t.invo.post({ baseId: 'x', size: 2 });
    await cycle(t);
    expect(await orders(t)).toHaveLength(0);
    expect((await signals(t)).at(-1).status).toBe('ignored');
  });

  it('paused entries still mirror exits', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    await t.ctx.state.setTradingState('paused_entries', 'test', 'test');
    t.invo.post({ baseId: 'b2', coin: 'ETH' });
    t.invo.post({ baseId: 'b1', open: false });
    await cycle(t);
    expect(await paperSzi(t, 'SOL')).toBe(0);
    expect(await paperSzi(t, 'ETH')).toBe(0);
  });

  it('simultaneous signals from multiple traders are processed in order, each once', async () => {
    for (let i = 0; i < 4; i++) t.invo.post({ baseId: `m${i}`, trader: i % 2 ? 'trader1' : 'trader2', coin: ['SOL', 'ETH', 'BTC', 'DOGE'][i], entry: 1 });
    await t.ctx.settings.update('trading', { fixedUsd: 20 }, 'test');
    await Promise.all([new FeedMonitor(t.ctx).poll(), new FeedMonitor(t.ctx).poll()]);
    await Promise.all([new SignalProcessor(t.ctx).drain(), new SignalProcessor(t.ctx).drain()]);
    const o = await orders(t);
    expect(o.filter(x => x.purpose === 'open')).toHaveLength(4);
    expect(new Set(o.map(x => x.signal_id)).size).toBe(4);
  });

  it('signals from traders not followed in the app are recorded and rejected', async () => {
    t.invo.post({ baseId: 'z', trader: 'stranger' });
    await cycle(t);
    expect((await signals(t)).at(-1)).toMatchObject({ status: 'rejected', status_reason: 'trader is not followed' });
  });

  it('every action is auditable (ACCEPTANCE 10)', async () => {
    t.invo.post({ baseId: 'b1' });
    await cycle(t);
    t.invo.post({ baseId: 'b1', open: false });
    await cycle(t);
    for (const s of await signals(t)) {
      const ev = (await t.db.query('SELECT * FROM signal_events WHERE signal_id=$1', [s.id])).rows;
      expect(ev.length).toBeGreaterThanOrEqual(2);
    }
    for (const o of await orders(t)) {
      expect(o.cloid).toMatch(/^0x[0-9a-f]{32}$/);
      expect(o.signal_id).not.toBeNull();
      expect(o.request).toBeTruthy();
      expect(o.response).toBeTruthy();
    }
    const ex = (await t.db.query('SELECT * FROM executions ORDER BY id')).rows;
    expect(ex.map(e => e.action)).toEqual(['open', 'close']);
    const pu = (await t.db.query('SELECT kind FROM position_updates ORDER BY id')).rows.map(r => r.kind);
    expect(pu).toEqual(['open', 'close']);
  });
  it('trader activity alerts: opens, adds and closes of followed traders only; no alert for unchanged re-posts', async () => {
    const alerts = async () => (await t.db.query(`SELECT message FROM notifications WHERE kind='source_signal' ORDER BY id`)).rows.map(r => r.message);
    t.invo.post({ baseId: 'n1', coin: 'SOL', long: true, lev: 5, entry: 140, size: 2 });
    await cycle(t);
    t.invo.post({ baseId: 'n1', coin: 'SOL', long: true, lev: 5, entry: 140, size: 2 });          // same size → no change
    await cycle(t);
    t.invo.post({ baseId: 'n1', coin: 'SOL', long: true, lev: 5, entry: 140, size: 3 });          // add
    await cycle(t);
    t.invo.post({ trader: 'stranger', baseId: 'x1', coin: 'ETH', long: false, lev: 3, entry: 3500 }); // not followed in the app
    await cycle(t);
    t.invo.post({ baseId: 'n1', coin: 'SOL', long: true, lev: 5, entry: 140, size: 3, open: false, closing: 151.5 });
    await cycle(t);
    expect(await alerts()).toEqual([
      '🟢 NEW TRADE: trader1 opened LONG SOL 5x @ 140',
      '➕ trader1 added to LONG SOL 5x (size 2 → 3)',
      '🔴 CLOSED: trader1 closed LONG SOL @ 151.5 (entry 140)',
    ]);
  });
  it('rejected / copied / closed alerts name the trader by username', async () => {
    const msgs = async (kind: string) => (await t.db.query(`SELECT message FROM notifications WHERE kind=$1 ORDER BY id`, [kind])).rows.map(r => r.message);
    t.invo.post({ baseId: 'u1', coin: 'SOL', long: true, lev: 5, entry: 140 });
    await cycle(t);
    t.invo.post({ baseId: 'u2', coin: 'ETH', long: true, lev: 3, entry: 3500, at: new Date(Date.now() - 3600_000) }); // stale → rejected
    await cycle(t);
    t.market.mids.SOL = 142;
    t.invo.post({ baseId: 'u1', coin: 'SOL', long: true, lev: 5, entry: 140, open: false, closing: 142 });
    await cycle(t);
    expect((await msgs('trade_copied'))[0]).toMatch(/^✅ Copied @trader1: open LONG SOL /);
    expect((await msgs('trade_rejected'))[0]).toMatch(/^⛔ Not copied: @trader1 LONG ETH — signal is \d+s old/);
    const closed = (await msgs('position_closed'))[0];
    expect(closed).toMatch(/^🏁 Closed your copy of @trader1: LONG SOL \(trader closed\) @ 142\.000 — return \+\d+\.\d\d% on its \$\d+\.\d\d margin \(net \+\$\d+\.\d\d after fees; price moved 1\.43% in its favour, 5x\)$/);
    // the return is the copy's net result after all fees on the margin it put up
    const p = (await t.db.query(`SELECT p.id, p.realized_pnl, p.fees, u.size_after, u.price FROM positions p JOIN position_updates u ON u.position_id=p.id AND u.kind='open' WHERE p.coin='SOL'`)).rows[0];
    const net = Number(p.realized_pnl) - Number(p.fees), margin = (Number(p.size_after) * Number(p.price)) / 5;
    expect(closed).toContain(`return +${((net / margin) * 100).toFixed(2)}% on its $${margin.toFixed(2)} margin (net +$${net.toFixed(2)} after fees;`);
  });
  it('paper: Invo\'s builder fee is charged only while reporting to Invo is on', async () => {
    t.invo.post({ baseId: 'f1' });
    await cycle(t);
    await t.ctx.settings.update('execution', { invoRecordPositions: false }, 'test');
    t.invo.post({ baseId: 'f2', coin: 'ETH', entry: 3500 });
    await cycle(t);
    const os = (await orders(t)).filter(o => o.purpose === 'open');
    const rate = (o: any) => Number(o.fee) / (Number(o.filled_size) * Number(o.avg_fill_price));
    expect(rate(os[0])).toBeCloseTo(0.00045 + 0.000035, 9); // taker + Invo
    expect(rate(os[1])).toBeCloseTo(0.00045, 9);            // taker only
  });
});
