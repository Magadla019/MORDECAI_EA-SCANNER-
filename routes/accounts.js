import { Router } from 'express';
import db from '../db.js';
import { requireAuth } from './auth.js';
import { encrypt } from '../crypto.js';
import { linkAccount, fetchSymbols } from '../metaapi.js';
import { SLOTS, validSlot, connBySlot, ensureSlot, refreshFromMetaApi, slotView, settingsFor, isConnected } from '../lib/slots.js';

const router = Router();
router.use(requireAuth);

const withTimeout = (p, ms, label) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), ms))
]);

// ---- All five slots. ?refresh=1 re-reads balances from the broker, per account, independently. ----
router.get('/', async (req, res) => {
  const conns = SLOTS.map(n => connBySlot(req.userId, n));
  if (req.query.refresh === '1') {
    await Promise.allSettled(conns.map(async (c, i) => {
      if (!c || c.link_method !== 'login' || !c.metaapi_account_id || c.status === 'disconnected') return;
      try { await withTimeout(refreshFromMetaApi(c), 10_000, 'Refresh'); }
      catch (e) { db.prepare('UPDATE mt5_connections SET status=?, last_error=? WHERE id=?').run('error', e.message, c.id); }
    }));
  }
  const fresh = SLOTS.map(n => connBySlot(req.userId, n));
  const slots = fresh.map((c, i) => slotView(c, SLOTS[i]));
  res.json({ slots, connectedCount: slots.filter(s => s.connected).length, max: 5 });
});

// ---- Connect (or edit) ONE slot. Touches only that slot's row. ----
router.post('/:slot/connect', async (req, res) => {
  const slot = Number(req.params.slot);
  if (!validSlot(slot)) return res.status(400).json({ error: 'Slot must be 1-5' });
  const { broker, server, login, password, edit } = req.body;
  if (!broker?.trim() || !server?.trim() || !login || !password) {
    return res.status(400).json({ error: 'Broker name, server, account number and password are all required.' });
  }
  if (!/^\d{4,12}$/.test(String(login).trim())) return res.status(400).json({ error: 'Account number must be digits only.' });

  const existing = connBySlot(req.userId, slot);
  if (existing && isConnected(existing) && !edit) {
    return res.status(409).json({ error: `Account ${String(slot).padStart(2, '0')} is already connected. Hold the card for 5 seconds to edit it.` });
  }
  // The same MT5 account can never sit in two slots.
  const dup = db.prepare(`SELECT slot FROM mt5_connections WHERE user_id=? AND account_number=? AND server=? AND slot IS NOT NULL AND slot<>? AND status<>'disconnected'`)
    .get(req.userId, Number(login), server.trim(), slot);
  if (dup) return res.status(409).json({ error: `That account is already connected in Account ${String(dup.slot).padStart(2, '0')}.` });

  const conn = ensureSlot(req.userId, slot);
  const changedAccount = conn.account_number && (String(conn.account_number) !== String(login).trim() || conn.server !== server.trim());
  const enc = encrypt(password);

  db.prepare(`UPDATE mt5_connections SET broker=?, server=?, account_number=?, status='connecting', link_method='login',
              encrypted_password=?, encrypted_iv=?, encrypted_authtag=?, last_error=NULL, metaapi_account_id=NULL WHERE id=?`)
    .run(broker.trim(), server.trim(), Number(login), enc.ciphertext, enc.iv, enc.authTag, conn.id);

  if (changedAccount) {
    // A different broker account: its symbols and limits must never carry over from the previous one.
    db.prepare('DELETE FROM account_settings WHERE connection_id=?').run(conn.id);
    db.prepare('DELETE FROM account_symbols WHERE connection_id=?').run(conn.id);
    db.prepare('UPDATE mt5_connections SET running=0, type_verified=0 WHERE id=?').run(conn.id);
  }

  try {
    const metaId = await withTimeout(linkAccount({ login: String(login).trim(), password, server: server.trim(), label: `SERIES X ULTRA-${slot}-${login}` }), 90_000, 'Connection');
    db.prepare('UPDATE mt5_connections SET metaapi_account_id=? WHERE id=?').run(metaId, conn.id);
    const fresh = connBySlot(req.userId, slot);
    await withTimeout(refreshFromMetaApi(fresh), 30_000, 'Account read');
    res.json({ ok: true, slot: slotView(connBySlot(req.userId, slot), slot) });
  } catch (err) {
    let msg = err.message || 'Connection failed';
    if (/METAAPI_TOKEN/i.test(msg)) msg = 'Password login is not switched on for this server. Use CONNECT WITH EA instead.';
    else if (/auth|password|invalid account/i.test(msg)) msg = 'Login failed: check the account number, password and server name.';
    else if (/server/i.test(msg) && /not found|unknown/i.test(msg)) msg = 'Server not found: check the exact server name in your MT5 terminal.';
    db.prepare(`UPDATE mt5_connections SET status='error', last_error=? WHERE id=?`).run(msg, conn.id);
    res.status(502).json({ ok: false, error: msg });
  }
});

// ---- Disconnect one slot: wipes its stored password and stops it. Other slots untouched. ----
router.post('/:slot/disconnect', (req, res) => {
  const slot = Number(req.params.slot);
  const conn = validSlot(slot) && connBySlot(req.userId, slot);
  if (!conn) return res.status(404).json({ error: 'Nothing to disconnect' });
  db.prepare(`UPDATE mt5_connections SET status='disconnected', running=0, encrypted_password=NULL, encrypted_iv=NULL, encrypted_authtag=NULL WHERE id=?`).run(conn.id);
  if (conn.link_method === 'ea') {
    // An EA-paired slot is defined by the terminal. Free it fully so any account can be paired to it again.
    db.prepare('UPDATE mt5_connections SET account_number=NULL, broker=NULL, server=NULL, type_verified=0 WHERE id=?').run(conn.id);
    db.prepare('DELETE FROM account_settings WHERE connection_id=?').run(conn.id);
    db.prepare('DELETE FROM account_symbols WHERE connection_id=?').run(conn.id);
  }
  res.json({ ok: true });
});

// ---- EA pairing token for this slot (paste into the EA input on that account's terminal) ----
router.get('/:slot/token', (req, res) => {
  const slot = Number(req.params.slot);
  if (!validSlot(slot)) return res.status(400).json({ error: 'Slot must be 1-5' });
  const conn = ensureSlot(req.userId, slot);
  res.json({ token: conn.device_token });
});

// ---- Symbols for THIS account, exactly as its broker names them. ----
router.get('/:slot/symbols', async (req, res) => {
  const slot = Number(req.params.slot);
  const conn = validSlot(slot) && connBySlot(req.userId, slot);
  if (!conn || !isConnected(conn)) return res.status(400).json({ error: 'This account is not connected.', retry: false });

  let rows = db.prepare('SELECT * FROM account_symbols WHERE connection_id=? ORDER BY name').all(conn.id);
  const haveEaSpecs = rows.some(r => r.contract_size != null);
  if ((rows.length === 0 || req.query.refresh === '1') && !haveEaSpecs && conn.metaapi_account_id) {
    try {
      const list = await withTimeout(fetchSymbols(conn.metaapi_account_id), 30_000, 'Symbol download');
      const up = db.prepare(`INSERT INTO account_symbols (connection_id, name, updated_at) VALUES (?,?,?)
                             ON CONFLICT(connection_id, name) DO UPDATE SET updated_at=excluded.updated_at`);
      db.transaction(() => list.forEach(s => up.run(conn.id, s.name, Date.now())))();
      rows = db.prepare('SELECT * FROM account_symbols WHERE connection_id=? ORDER BY name').all(conn.id);
    } catch (e) {
      if (rows.length === 0) return res.status(502).json({ error: `Could not load symbols from the broker: ${e.message}`, retry: true });
    }
  }
  if (rows.length === 0) {
    return res.status(502).json({ error: 'The broker has not returned any symbols yet. Make sure the account is connected, then retry.', retry: true });
  }
  res.json({ source: haveEaSpecs ? 'ea' : 'metaapi', symbols: rows.map(r => ({
    name: r.name, description: r.description, digits: r.digits, contract_size: r.contract_size,
    volume_min: r.volume_min, volume_max: r.volume_max, volume_step: r.volume_step, trade_mode: r.trade_mode })) });
});

// ---- Settings for THIS account only ----
router.get('/:slot/settings', (req, res) => {
  const slot = Number(req.params.slot);
  const conn = validSlot(slot) && connBySlot(req.userId, slot);
  if (!conn) return res.status(404).json({ error: 'Account not found' });
  res.json(settingsFor(conn.id) || { allowed_symbols: [], max_positions: 1, max_lot: 0.01, enabled: true });
});

router.put('/:slot/settings', (req, res) => {
  const slot = Number(req.params.slot);
  const conn = validSlot(slot) && connBySlot(req.userId, slot);
  if (!conn || !isConnected(conn)) return res.status(400).json({ error: 'This account is not connected.' });

  const { allowed_symbols, max_positions, max_lot, enabled } = req.body;
  if (!Array.isArray(allowed_symbols)) return res.status(400).json({ error: 'allowed_symbols must be a list' });
  const mp = Math.floor(Number(max_positions)), ml = Number(max_lot);
  if (!(mp >= 1 && mp <= 100)) return res.status(400).json({ error: 'Maximum positions must be between 1 and 100.' });
  if (!(ml > 0 && ml <= 100)) return res.status(400).json({ error: 'Maximum lot must be greater than 0 (and at most 100).' });

  // Every chosen symbol must really exist at THIS broker.
  const known = new Set(db.prepare('SELECT name FROM account_symbols WHERE connection_id=?').all(conn.id).map(r => r.name));
  const bad = allowed_symbols.filter(s => !known.has(s));
  if (known.size && bad.length) return res.status(400).json({ error: `Not offered by this broker: ${bad.slice(0, 5).join(', ')}` });

  const clean = [...new Set(allowed_symbols.map(String))];
  db.prepare(`INSERT INTO account_settings (connection_id, allowed_symbols_json, max_positions, max_lot, enabled, updated_at)
              VALUES (?,?,?,?,?,?)
              ON CONFLICT(connection_id) DO UPDATE SET allowed_symbols_json=excluded.allowed_symbols_json,
                max_positions=excluded.max_positions, max_lot=excluded.max_lot, enabled=excluded.enabled, updated_at=excluded.updated_at`)
    .run(conn.id, JSON.stringify(clean), mp, ml, enabled === false ? 0 : 1, Date.now());
  res.json({ ok: true, settings: settingsFor(conn.id) });
});

export default router;
