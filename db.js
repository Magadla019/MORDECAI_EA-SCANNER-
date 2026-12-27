import Database from 'better-sqlite3';
import fs from 'fs';
import dotenv from 'dotenv';
dotenv.config();

const dbPath = process.env.DB_PATH || './seriesx.db';
export const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

const schema = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
db.exec(schema);


// Lightweight migrations for databases created before the 5-slot upgrade.
function addCol(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addCol('mt5_connections', 'slot', 'INTEGER');
addCol('mt5_connections', 'leverage', 'REAL');
addCol('mt5_connections', 'type_verified', 'INTEGER DEFAULT 0');
addCol('mt5_connections', 'last_error', 'TEXT');
addCol('mt5_connections', 'ea_last_seen', 'INTEGER');
addCol('mt5_connections', 'running', 'INTEGER DEFAULT 0');
addCol('licenses', 'referral_code', 'TEXT');
addCol('licenses', 'referred_by', 'TEXT');
addCol('licenses', 'duration_days', 'INTEGER');
addCol('licenses', 'lifetime', 'INTEGER DEFAULT 0');
addCol('account_settings', 'symbol_settings_json', 'TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_lic_ref ON licenses(referral_code) WHERE referral_code IS NOT NULL');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_conn_slot ON mt5_connections(user_id, slot) WHERE slot IS NOT NULL');

export default db;
