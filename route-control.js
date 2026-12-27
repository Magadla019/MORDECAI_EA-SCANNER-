import { Router } from 'express';
import { nanoid } from 'nanoid';
import db from './db.js';
import { requireAuth } from './route-auth.js';
import { mapSymbol } from './symbolmap.js';
import { SLOTS, validSlot, connBySlot, isConnected, isEaOnline, settingsFor, latestSnapshot, refreshFromMetaApi } from './lib-slots.js';

const router = Router();
router.use(requireAuth);

const SIGNAL_TTL_MS = (Number(process.env.SIGNAL_TTL_SEC) || 180) * 1000; // a signal older than this is never executed
const pad = n => String(n).padStart(2, '0');
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timed out')), ms))]);

function connectedConns(userId) {
  return SLOTS.map(n => connBySlot(userId, n)).filter(isConnected);
}

// Which slots does this request act on? One connected account needs no selection; several do.
function resolveSlots(userId, requested) {
  const connected = connectedConns(userId);
  if (Array.isArray(requested) && requested.length) {
    return { slots: [...new Set(requested.map(Number))].filter(validSlot) };
  }
  if (connected.length === 1) return { slots: [connected[0].slot] };
  if (connected.length === 0) return { error: 'No MT5 account is connected.' };
  return { error: 'SELECT_ACCOUNTS' };
}

// ---------------- START ----------------
// Only the selected accounts are touched. Each is checked on its own; one failing never blocks the rest.
router.post('/start', async (req, res) => {
  const r = resolveSlots(req.userId, req.body.slots);
  if (r.error) return res.status(400).json({ error: r.error });

  const results = await Promise.all(r.slots.map(async slot => {
    const conn = connBySlot(req.userId, slot);
    if (!isConnected(conn)) return { slot, ok: false, error: 'NOT_CONNECTED' };
    const s = settingsFor(conn.id);
    if (!s || !s.symbols.length || !s.symbols.every(x => x.max_positions > 0 && x.max_lot > 0)) {
      return { slot, ok: false, error: 'NOT_CONFIGURED', message: 'Open Quotes and choose at least one pair, with its maximum positions and maximum lot.' };
    }
    if (!s.enabled) return { slot, ok: false, error: 'DISABLED', message: 'Execution is switched off for this account.' };

    if (conn.link_method === 'login' && conn.metaapi_account_id && !isEaOnline(conn)) {
      try { await withTimeout(refreshFromMetaApi(conn), 10_000); }
      catch (e) {
        db.prepare(`UPDATE mt5_connections SET status='error', last_error=? WHERE id=?`).run(e.message, conn.id);
        return { slot, ok: false, error: 'CONNECTION_LOST', message: `Could not verify the connection: ${e.message}` };
      }
    }
    db.prepare('UPDATE mt5_connections SET running=1 WHERE id=?').run(conn.id);
    const fresh = connBySlot(req.userId, slot);
    return { slot, ok: true, eaOnline: isEaOnline(fresh), config: s,
             warning: isEaOnline(fresh) ? null : 'EA_OFFLINE: the EA on this account\'s terminal is not connected yet. It will start as soon as it connects.' };
  }));
  res.json({ results });
});

// ---------------- STOP ---------------- (never closes or modifies open trades)
router.post('/stop', (req, res) => {
  const slots = Array.isArray(req.body.slots) && req.body.slots.length ? req.body.slots.map(Number) : SLOTS;
  let n = 0;
  for (const slot of slots.filter(validSlot)) {
    const c = connBySlot(req.userId, slot);
    if (c && c.running) { db.prepare('UPDATE mt5_connections SET running=0 WHERE id=?').run(c.id); n++; }
  }
  res.json({ ok: true, stopped: n });
});

// ---------------- EXECUTE an existing scanner signal ----------------
function actionable(sig) {
  return sig && (sig.direction === 'buy' || sig.direction === 'sell') &&
         sig.stop_loss != null && sig.tp1 != null && !/NO TRADE/i.test(sig.verdict || '');
}

router.post('/execute', (req, res) => {
  const sig = db.prepare('SELECT * FROM signals WHERE id=? AND user_id=?').get(req.body.signalId, req.userId);
  if (!sig) return res.status(404).json({ error: 'Signal not found' });
  if (!actionable(sig)) return res.status(400).json({ error: 'This signal is not actionable (needs BUY/SELL with stop loss and take profit).' });
  if (Date.now() - sig.created_at > SIGNAL_TTL_MS) {
    return res.status(400).json({ error: `This signal is older than ${SIGNAL_TTL_MS / 60000} minutes and can no longer be executed. Run the scanner again.` });
  }

  const r = resolveSlots(req.userId, req.body.slots);
  if (r.error) return res.status(400).json({ error: r.error });

  const results = r.slots.map(slot => {
    const conn = connBySlot(req.userId, slot);
    if (!isConnected(conn)) return { slot, status: 'FAILED', error: 'NOT_CONNECTED' };
    const s = settingsFor(conn.id);
    if (!s || !s.symbols.length) return { slot, status: 'FAILED', error: 'NOT_CONFIGURED' };
    if (!s.enabled) return { slot, status: 'FAILED', error: 'DISABLED' };

    // Broker-specific symbol: same instrument only, never a substitute.
    const avail = db.prepare('SELECT name, trade_mode FROM account_symbols WHERE connection_id=?').all(conn.id);
    const m = mapSymbol(sig.symbol, avail);
    if (!m.symbol) {
      const code = m.reason === 'NO_SYMBOL_LIST' ? 'SYMBOLS_NOT_LOADED' : m.reason === 'AMBIGUOUS' ? 'SYMBOL_AMBIGUOUS' : 'SYMBOL_UNAVAILABLE';
      return { slot, status: 'FAILED', error: code, candidates: m.candidates };
    }
    if (m.tradable === 0) return { slot, status: 'FAILED', error: 'SYMBOL_NOT_TRADABLE' };
    const pair = s.symbols.find(a => a.name.toUpperCase() === m.symbol.toUpperCase());
    if (!pair) return { slot, status: 'FAILED', error: 'SYMBOL_NOT_ALLOWED', symbol: m.symbol };
    const snap = latestSnapshot(conn.id);
    const open = snap ? JSON.parse(snap.open_positions_json || '[]').filter(p => String(p.symbol).toUpperCase() === m.symbol.toUpperCase()).length : 0;
    if (open >= pair.max_positions) return { slot, status: 'FAILED', error: 'MAX_POSITIONS_REACHED' };

    const now = Date.now();
    const key = `signal:${sig.id}`;
    const payload = {
      symbol: m.symbol, side: sig.direction, entry_low: sig.entry_low, entry_high: sig.entry_high,
      sl: sig.stop_loss, tp: sig.tp1, tp1: sig.tp1, tp2: sig.tp2, tp3: sig.tp3,
      max_lot: pair.max_lot, max_positions: pair.max_positions, setup_id: sig.setup_id
    };
    const existing = db.prepare('SELECT * FROM commands WHERE connection_id=? AND idempotency_key=?').get(conn.id, key);
    if (existing && ['pending', 'sent', 'done'].includes(existing.status) && existing.expires_at > now || existing?.status === 'done') {
      return { slot, status: existing.status === 'done' ? 'EXECUTED' : 'QUEUED', commandId: existing.id, duplicate: true, symbol: m.symbol };
    }
    if (existing) { // failed or expired earlier: re-arm the same row so a second order can never be created
      db.prepare(`UPDATE commands SET status='pending', attempts=attempts+1, payload_json=?, result_json=NULL, expires_at=?, updated_at=? WHERE id=?`)
        .run(JSON.stringify(payload), now + SIGNAL_TTL_MS, now, existing.id);
      return { slot, status: 'QUEUED', commandId: existing.id, symbol: m.symbol, eaOnline: isEaOnline(conn) };
    }
    const id = nanoid();
    db.prepare(`INSERT INTO commands (id, user_id, connection_id, type, signal_id, payload_json, idempotency_key, status, expires_at, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,'pending',?,?,?)`)
      .run(id, req.userId, conn.id, 'signal', sig.id, JSON.stringify(payload), key, now + SIGNAL_TTL_MS, now, now);
    return { slot, status: 'QUEUED', commandId: id, symbol: m.symbol, eaOnline: isEaOnline(conn) };
  });
  res.json({ signalId: sig.id, results });
});

// Status of an execution, per account. EXECUTED only appears after the EA reports a broker ticket.
router.get('/commands', (req, res) => {
  const now = Date.now();
  db.prepare(`UPDATE commands SET status='expired', updated_at=? WHERE status IN ('pending','sent') AND expires_at<?`).run(now, now);
  const rows = db.prepare(`SELECT c.*, m.slot FROM commands c JOIN mt5_connections m ON m.id=c.connection_id
                           WHERE c.user_id=? AND c.signal_id=?`).all(req.userId, req.query.signalId);
  res.json({ commands: rows.map(r => {
    const result = r.result_json ? JSON.parse(r.result_json) : {};
    const label = r.status === 'done' ? 'EXECUTED' : r.status === 'failed' ? 'FAILED' : r.status === 'expired' ? 'EXPIRED'
                : r.status === 'sent' ? 'SENT TO EA' : 'QUEUED';
    return { slot: r.slot, commandId: r.id, status: label, ticket: result.ticket, price: result.price, volume: result.volume, error: result.message };
  }) });
});

export default router;
