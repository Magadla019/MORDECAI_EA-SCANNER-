import { Router } from 'express';
import { nanoid } from 'nanoid';
import db from './db.js';
import { saveSnapshot, settingsFor } from './lib-slots.js';
import { licenseGate } from './lib-license.js';

// Endpoints called by the EA running in the user's own MT5 terminal (authenticated by that slot's pairing token).
const router = Router();

function byToken(req) {
  const t = req.body?.device_token || req.get('x-device-token');
  return t ? db.prepare('SELECT * FROM mt5_connections WHERE device_token=?').get(t) : null;
}

router.post('/poll', (req, res) => {
  const conn = byToken(req);
  if (!conn) return res.status(404).json({ error: 'Unknown device token' });
  const b = req.body;
  const now = Date.now();

  // Safety: an EA may only ever report for the account that slot is linked to.
  if (conn.account_number && b.account && String(conn.account_number) !== String(b.account)) {
    return res.status(409).json({ error: 'ACCOUNT_MISMATCH: this token belongs to a different MT5 account.' });
  }
  const firstPairing = !conn.account_number;
  if (firstPairing && b.account) {
    // The same MT5 account must never sit in two slots.
    const dup = db.prepare(`SELECT slot FROM mt5_connections WHERE user_id=? AND account_number=? AND server=? AND slot IS NOT NULL AND id<>? AND status<>'disconnected'`)
      .get(conn.user_id, Number(b.account), b.server, conn.id);
    if (dup) return res.status(409).json({ error: `ACCOUNT_ALREADY_IN_SLOT_${dup.slot}: this MT5 account is already connected in another card.` });
  }
  const type = b.account_type === 'demo' ? 'demo' : b.account_type === 'live' ? 'live' : null;
  db.prepare(`UPDATE mt5_connections SET ea_last_seen=?, last_sync_at=?, currency=COALESCE(?, currency), leverage=COALESCE(?, leverage),
              account_type=COALESCE(?, account_type), type_verified=CASE WHEN ? IS NOT NULL THEN 1 ELSE type_verified END WHERE id=?`)
    .run(now, now, b.currency || null, b.leverage || null, type, type, conn.id);
  if (firstPairing) { // EA-only pairing (no password link): the terminal itself defines the account
    db.prepare(`UPDATE mt5_connections SET status='connected', link_method='ea', account_number=?, broker=?, server=? WHERE id=?`)
      .run(b.account, b.broker, b.server, conn.id);
  }
  saveSnapshot(conn.id, { balance: b.balance, equity: b.equity, margin: b.margin, freeMargin: b.free_margin,
                          marginLevel: b.margin_level, positions: b.positions });

  const c = db.prepare('SELECT * FROM mt5_connections WHERE id=?').get(conn.id);
  db.prepare(`UPDATE commands SET status='expired', updated_at=? WHERE status IN ('pending','sent') AND expires_at<?`).run(now, now);

  let commands = [];
  const gate = licenseGate(c.user_id);          // a revoked/expired licence stops its EAs too
  const live = c.status === 'connected' && c.running && gate.ok;
  if (live) {
    // 'sent' commands whose ack never arrived are offered again; the EA de-duplicates by order comment.
    const due = db.prepare(`SELECT * FROM commands WHERE connection_id=? AND (status='pending' OR (status='sent' AND updated_at<?)) AND expires_at>?`)
      .all(c.id, now - 45_000, now);
    for (const d of due) {
      db.prepare(`UPDATE commands SET status='sent', attempts=attempts+1, updated_at=? WHERE id=?`).run(now, d.id);
      commands.push({ id: d.id, type: d.type, expires_at: d.expires_at, ...JSON.parse(d.payload_json) });
    }
  }
  const s = settingsFor(c.id);
  res.json({
    ok: true,
    config: {
      running: !!(c.status === 'connected' && c.running && s?.enabled && gate.ok),
      symbols: s?.symbols || [], allowed_symbols: s?.allowed_symbols || []
    },
    commands
  });
});

// The account's full symbol list with specs, in chunks.
router.post('/symbols', (req, res) => {
  const conn = byToken(req);
  if (!conn) return res.status(404).json({ error: 'Unknown device token' });
  const { batch, part, parts, symbols } = req.body;
  if (!Array.isArray(symbols) || !batch) return res.status(400).json({ error: 'Bad payload' });
  const up = db.prepare(`INSERT INTO account_symbols (connection_id, name, description, digits, contract_size, tick_size, tick_value,
      volume_min, volume_max, volume_step, trade_mode, batch, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(connection_id, name) DO UPDATE SET description=excluded.description, digits=excluded.digits, contract_size=excluded.contract_size,
      tick_size=excluded.tick_size, tick_value=excluded.tick_value, volume_min=excluded.volume_min, volume_max=excluded.volume_max,
      volume_step=excluded.volume_step, trade_mode=excluded.trade_mode, batch=excluded.batch, updated_at=excluded.updated_at`);
  db.transaction(() => {
    for (const s of symbols) up.run(conn.id, s.name, s.description || null, s.digits, s.contract_size, s.tick_size, s.tick_value,
      s.volume_min, s.volume_max, s.volume_step, s.trade_mode, String(batch), Date.now());
    if (part === parts) db.prepare('DELETE FROM account_symbols WHERE connection_id=? AND batch<>?').run(conn.id, String(batch));
  })();
  res.json({ ok: true });
});

// The EA reports what the broker actually did. Only a real ticket counts as executed.
router.post('/ack', (req, res) => {
  const conn = byToken(req);
  if (!conn) return res.status(404).json({ error: 'Unknown device token' });
  const { command_id, status, ticket, price, volume, message } = req.body;
  const cmd = db.prepare('SELECT * FROM commands WHERE id=? AND connection_id=?').get(command_id, conn.id);
  if (!cmd) return res.status(404).json({ error: 'Unknown command' });
  const ok = status === 'done' && Number(ticket) > 0;
  db.prepare('UPDATE commands SET status=?, result_json=?, updated_at=? WHERE id=?')
    .run(ok ? 'done' : 'failed', JSON.stringify({ ticket, price, volume, message: ok ? null : (message || 'Rejected by broker') }), Date.now(), cmd.id);
  res.json({ ok: true });
});

// Closed trades (for the Performance page), de-duplicated by deal id.
router.post('/history', (req, res) => {
  const conn = byToken(req);
  if (!conn) return res.status(404).json({ error: 'Unknown device token' });
  const deals = Array.isArray(req.body.deals) ? req.body.deals.slice(0, 500) : [];
  const ins = db.prepare(`INSERT OR IGNORE INTO trade_history (id, connection_id, deal_id, order_id, symbol, direction, volume, price, profit, commission, swap, closed_at)
                          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  let imported = 0;
  db.transaction(() => {
    for (const d of deals) {
      const r = ins.run(nanoid(), conn.id, d.deal_id, d.order_id, d.symbol, d.type, d.volume, d.price, d.profit, d.commission || 0, d.swap || 0, (d.time || 0) * 1000);
      if (r.changes) imported++;
    }
  })();
  res.json({ ok: true, imported });
});

export default router;
