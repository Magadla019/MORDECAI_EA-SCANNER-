import { nanoid } from 'nanoid';
import db from './db.js';
import { hashKey } from './lib-license.js';

// Optional: keep one owner licence alive even if the database is rebuilt (free hosting wipes its disk).
// Set SEED_LICENSE_ID and SEED_LICENSE_KEY on the server. The key is stored only as a hash, like every other key.
export function seedOwnerLicense() {
  const id = String(process.env.SEED_LICENSE_ID || '').trim().toUpperCase();
  const key = String(process.env.SEED_LICENSE_KEY || '').trim();
  if (!id || !key) return;
  if (db.prepare('SELECT 1 FROM licenses WHERE client_id=?').get(id)) return;
  db.prepare('INSERT INTO licenses (id, client_id, client_name, key_hash, status, lifetime, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(nanoid(), id, 'Owner', hashKey(key), 'unused', 1, Date.now());
  console.log(`Owner licence ${id} created from server settings.`);
}
