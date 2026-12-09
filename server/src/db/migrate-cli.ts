import { loadEnv } from '../config/env.js';
import { createPool } from './pool.js';
import { migrate } from './migrate.js';

const env = loadEnv();
const pool = createPool(env.DATABASE_URL, 1);
migrate(pool)
  .then(a => { console.log(a.length ? `Applied: ${a.join(', ')}` : 'Database up to date'); return pool.end(); })
  .catch(async e => { console.error(e.message); await pool.end(); process.exit(1); });
