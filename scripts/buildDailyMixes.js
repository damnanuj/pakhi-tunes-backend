import 'dotenv/config';
import mongoose from 'mongoose';
import { runDailyMixJobs } from '../src/jobs/mixJobs.js';

/**
 * Runs the nightly Daily Mix job once, by hand.
 *
 *   node scripts/buildDailyMixes.js
 *
 * Writes to the database in MONGODB_URI. Mixes already built today are kept.
 */

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not set');
    process.exit(1);
  }

  await mongoose.connect(uri);
  const started = Date.now();
  const result = await runDailyMixJobs();
  console.log('[mixes] Done in', Math.round((Date.now() - started) / 1000), 's:', result);
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error('[mixes] Failed:', error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
