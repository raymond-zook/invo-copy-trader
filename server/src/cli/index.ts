import { createInterface } from 'node:readline/promises';
import { loadEnv } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { hashPassword } from '../crypto/secrets.js';
import { HlInfo, HL_URLS } from '../hyperliquid/client.js';
import { baseContext, livePreflight, loadCredentialedClients } from '../worker/bootstrap.js';
import { StateStore } from '../state/store.js';
import { runSimulation } from '../simulation/run.js';

/**
 * Operator CLI (no AI involved):
 *   create-user <username>        create/reset a dashboard user (prompts for password)
 *   preflight                     live-trading readiness checks (keys, builder fee, balance)
 *   verify                        public endpoint connectivity (Hyperliquid + Invo auth)
 *   status                        trading state + last syncs
 *   pause                         pause new entries immediately (works without the dashboard)
 *   simulate                      scripted paper-trading scenario through the full pipeline (empty DB only)
 */
const [cmd, ...args] = process.argv.slice(2);
const env = loadEnv();
const db = createPool(env.DATABASE_URL, 2);

async function main() {
  await migrate(db);
  switch (cmd) {
    case 'create-user': {
      const username = args[0];
      if (!username) throw new Error('usage: create-user <username>');
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const pw = await rl.question('Password (min 12 chars): ');
      rl.close();
      if (pw.length < 12) throw new Error('password too short');
      await db.query(`INSERT INTO users(username, password_hash) VALUES ($1,$2) ON CONFLICT (username) DO UPDATE SET password_hash=$2`, [username, await hashPassword(pw)]);
      await db.query(`DELETE FROM sessions WHERE user_id=(SELECT id FROM users WHERE username=$1)`, [username]);
      console.log(`User ${username} saved.`);
      break;
    }
    case 'preflight': {
      const ctx = baseContext(db, env);
      const c = await loadCredentialedClients(ctx);
      console.log(JSON.stringify({ credentials: c, live: await livePreflight(ctx) }, null, 2));
      break;
    }
    case 'verify': {
      const info = new HlInfo(HL_URLS[env.HL_NETWORK]);
      const meta = await info.meta();
      console.log(`Hyperliquid ${env.HL_NETWORK}: ${meta.length} assets`);
      const ctx = baseContext(db, env);
      await loadCredentialedClients(ctx);
      if (ctx.invo) { await ctx.invo.refreshAccessToken(); console.log('Invo: access token refreshed OK'); } else console.log('Invo: no refresh token configured');
      break;
    }
    case 'status': {
      const s = new StateStore(db);
      console.log(JSON.stringify({ trading: await s.getTradingState(), heartbeat: await s.get('heartbeat'), invo: await s.get('sync_invo'), hyperliquid: await s.get('sync_hyperliquid'), reconcile: await s.get('reconcile_status') }, null, 2));
      break;
    }
    case 'pause': {
      await new StateStore(db).setTradingState('paused_entries', 'paused from CLI', 'cli');
      console.log('New entries paused. Exits continue to be mirrored.');
      break;
    }
    case 'simulate':
      await runSimulation(db, env);
      break;
    default:
      console.log('commands: create-user <username> | preflight | verify | status | pause | simulate');
  }
}
main().then(() => db.end()).catch(async e => { console.error(e.message); await db.end(); process.exit(1); });
