import crypto from 'crypto';
import { nanoid } from 'nanoid';
import db from './db.js';
import { fetchAccountSnapshot, detectAccountType } from './metaapi.js';

export const SLOTS = [1, 2, 3, 4, 5];
export const validSlot = n => SLOTS.includes(Number(n));

// The EA token for a slot is derived from the user + slot, so it stays the same if the database is ever rebuilt.
export function slotToken(userId, slot) {
  return crypto.createHmac('sha256', process.env.JWT_SECRET).update(`ea-token:${userId}:${slot}`).digest('hex').slice(0, 32);
}

export function connBySlot(userId, slot) {
  return db.prepare('SELECT * FROM mt5_connections WHERE user_id=? AND slot=?').get(userId, Number(slot));
}

// Creates the row for a slot the first time it is needed. Each slot owns its own row, token and settings.
export function ensureSlot(userId, slot) {
  let c = connBySlot(userId, slot);
  if (c) return c;
  db.prepare(`INSERT INTO mt5_connections (id, user_id, device_token, slot, status, link_method, created_at)
              VALUES (?,?,?,?, 'disconnected', 'login', ?)`)
    .run(nanoid(), userId, slotToken(userId, slot), Number(slot), Date.now());
  return connBySlot(userId, slot);
}

export function latestSnapshot(connId) {
  return db.prepare('SELECT * FROM account_snapshots WHERE connection_id=? ORDER BY taken_at DESC LIMIT 1').get(connId);
}

// Store a snapshot, updating the newest row in place if it is under 10 s old (keeps the table small with 5s EA polling).
export function saveSnapshot(connId, s) {
  const last = latestSnapshot(connId);
  const positions = JSON.stringify(s.positions || []);
  if (last && Date.now() - last.taken_at < 10_000) {
    db.prepare(`UPDATE account_snapshots SET balance=?, equity=?, margin=?, free_margin=?, margin_level=?, open_positions_json=?, taken_at=? WHERE id=?`)
      .run(s.balance, s.equity, s.margin, s.freeMargin, s.marginLevel, positions, Date.now(), last.id);
  } else {
    db.prepare(`INSERT INTO account_snapshots (id, connection_id, balance, equity, margin, free_margin, margin_level, open_positions_json, taken_at)
                VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(nanoid(), connId, s.balance, s.equity, s.margin, s.freeMargin, s.marginLevel, positions, Date.now());
    db.prepare('DELETE FROM account_snapshots WHERE connection_id=? AND taken_at < ?').run(connId, Date.now() - 7 * 86400_000);
  }
}

// Pull fresh numbers for ONE login-linked account from MetaApi. Failure only affects that account.
export async function refreshFromMetaApi(conn) {
  const snap = await fetchAccountSnapshot(conn.metaapi_account_id);
  const detected = detectAccountType(snap.tradeMode);
  const type = detected || conn.account_type || 'live';
  const verified = detected ? 1 : (conn.type_verified || 0);
  db.prepare(`UPDATE mt5_connections SET status='connected', broker=?, server=?, currency=?, leverage=?,
              last_sync_at=?, last_error=NULL, account_type=?, type_verified=? WHERE id=?`)
    .run(snap.broker || conn.broker, snap.server || conn.server, snap.currency, snap.leverage ?? null,
         Date.now(), type, verified, conn.id);
  saveSnapshot(conn.id, snap);
  return snap;
}

export function maskAccount(n) {
  const s = String(n || '');
  return s ? '*****' + s.slice(-4) : '';
}

export function settingsFor(connId) {
  const r = db.prepare('SELECT * FROM account_settings WHERE connection_id=?').get(connId);
  if (!r) return null;
  const names = JSON.parse(r.allowed_symbols_json || '[]');
  const map = JSON.parse(r.symbol_settings_json || '{}');
  // Every pair has its OWN maximum positions and maximum lot. Older saves fall back to the old account-wide numbers.
  const symbols = names.map(n => ({ name: n, max_positions: map[n]?.max_positions ?? r.max_positions ?? 1, max_lot: map[n]?.max_lot ?? r.max_lot ?? 0.01 }));
  return { allowed_symbols: names, symbols, enabled: !!r.enabled, updated_at: r.updated_at };
}

export function isEaOnline(conn) {
  return !!conn.ea_last_seen && Date.now() - conn.ea_last_seen < 30_000;
}

// A slot counts as connected when it has verified credentials/data. Used everywhere (cards, Start, Quotes, Execute).
export function isConnected(conn) {
  return !!conn && conn.status === 'connected';
}

export function slotView(conn, slot) {
  if (!conn) return { slot, status: 'disconnected' };
  const snap = latestSnapshot(conn.id);
  const positions = snap ? JSON.parse(snap.open_positions_json || '[]') : [];
  const settings = settingsFor(conn.id);
  return {
    slot,
    status: conn.status,
    connected: isConnected(conn),
    maskedAccount: maskAccount(conn.account_number),
    broker: conn.broker, server: conn.server,
    accountType: conn.account_number ? conn.account_type : null, typeVerified: !!conn.type_verified,
    currency: conn.currency, leverage: conn.leverage,
    balance: snap?.balance ?? null, equity: snap?.equity ?? null,
    floatingPL: snap ? positions.reduce((a, p) => a + (Number(p.profit) || 0), 0) : null,
    openPositions: positions.length,
    lastSync: conn.last_sync_at, lastError: conn.last_error,
    linkMethod: conn.link_method, eaOnline: isEaOnline(conn),
    running: !!conn.running,
    configured: !!(settings && settings.symbols.length && settings.symbols.every(x => x.max_positions > 0 && x.max_lot > 0)),
    positions: positions.map(p => ({ ticket: p.ticket, symbol: p.symbol, type: p.type, volume: p.volume, profit: p.profit, price_open: p.price_open })),
    enabled: settings ? settings.enabled : true
  };
}
