import { Router } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { nanoid } from 'nanoid';
import db from './db.js';
import { newKey, hashKey, licenseStatus, safeEq, isMultiDevice } from './lib-license.js';
import { ensureReferralCode, recordPayment, affiliateStats } from './lib-affiliate.js';

const router = Router();
const ADMIN_SECRET = () => process.env.JWT_SECRET + ':admin';
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const DAY = 86400_000;

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Too many attempts. Try again later.' } });

router.post('/login', loginLimiter, (req, res) => {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw || pw.length < 10) return res.status(503).json({ error: 'Admin is not configured. Set ADMIN_PASSWORD (10+ characters) on the server.' });
  if (!safeEq(sha(req.body.password || ''), sha(pw))) return res.status(401).json({ error: 'Wrong password.' });
  res.json({ token: jwt.sign({ admin: true }, ADMIN_SECRET(), { expiresIn: '8h' }) });
});

function requireAdmin(req, res, next) {
  const h = req.headers.authorization || '';
  try {
    const p = jwt.verify(h.startsWith('Bearer ') ? h.slice(7) : '', ADMIN_SECRET());
    if (!p.admin) throw new Error();
    next();
  } catch { res.status(401).json({ error: 'Admin session expired. Sign in again.' }); }
}
router.use(requireAdmin);

function clientId() {
  for (let i = 0; i < 20; i++) {
    const id = 'SXU-' + String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    if (!db.prepare('SELECT 1 FROM licenses WHERE client_id=?').get(id)) return id;
  }
  throw new Error('Could not generate a unique ID');
}

function view(l) {
  const conns = l.user_id ? db.prepare('SELECT * FROM mt5_connections WHERE user_id=? AND slot IS NOT NULL').all(l.user_id) : [];
  const now = Date.now();
  const paid = db.prepare('SELECT COALESCE(SUM(amount_zar),0) s FROM payments WHERE licence_id=?').get(l.id).s;
  const ref = l.referred_by ? db.prepare('SELECT client_id, client_name FROM licenses WHERE id=?').get(l.referred_by) : null;
  return {
    id: l.id, clientId: l.client_id, name: l.client_name, status: licenseStatus(l), notes: l.notes,
    activatedAt: l.activated_at, lastSeen: l.last_seen_at, expiresAt: l.expires_at, createdAt: l.created_at,
    durationDays: l.duration_days, lifetime: !!l.lifetime, multiDevice: isMultiDevice(l),
    daysLeft: l.expires_at ? Math.ceil((l.expires_at - now) / DAY) : null,
    referralCode: l.referral_code, referredBy: ref ? (ref.client_name || ref.client_id) : null, paidZar: paid,
    accounts: conns.filter(c => c.status === 'connected').length,
    eaOnline: conns.filter(c => c.ea_last_seen && now - c.ea_last_seen < 30_000).length,
    running: conns.filter(c => c.running).length,
    slots: conns.map(c => ({ slot: c.slot, broker: c.broker, account: c.account_number ? '*****' + String(c.account_number).slice(-4) : null,
      type: c.account_type, status: c.status, eaOnline: !!(c.ea_last_seen && now - c.ea_last_seen < 30_000), running: !!c.running, lastSeen: c.ea_last_seen }))
  };
}

router.get('/overview', (req, res) => {
  const all = db.prepare('SELECT * FROM licenses').all();
  const by = { unused: 0, active: 0, revoked: 0, expired: 0 };
  all.forEach(l => { by[licenseStatus(l)]++; });
  const now = Date.now();
  const c = db.prepare('SELECT * FROM mt5_connections WHERE slot IS NOT NULL').all();
  const soon = all.filter(l => licenseStatus(l) === 'active' && l.expires_at && l.expires_at - now < 7 * DAY).length;
  res.json({
    licenses: by, total: all.length, expiringSoon: soon,
    accountsConnected: c.filter(x => x.status === 'connected').length,
    eaOnline: c.filter(x => x.ea_last_seen && now - x.ea_last_seen < 30_000).length,
    running: c.filter(x => x.running).length,
    pendingCommands: db.prepare("SELECT COUNT(*) n FROM commands WHERE status IN ('pending','sent')").get().n,
    revenueZar: db.prepare('SELECT COALESCE(SUM(amount_zar),0) s FROM payments').get().s,
    pendingWithdrawals: db.prepare("SELECT COUNT(*) n FROM withdrawals WHERE status='pending'").get().n,
    uptimeSec: Math.round(process.uptime()), serverTime: now
  });
});

router.get('/licenses', (req, res) => {
  res.json({ licenses: db.prepare('SELECT * FROM licenses ORDER BY created_at DESC').all().map(view) });
});

router.get('/accounts', (req, res) => {
  const now = Date.now();
  const rows = db.prepare(`SELECT m.*, l.client_name, l.client_id FROM mt5_connections m LEFT JOIN licenses l ON l.user_id=m.user_id
                           WHERE m.slot IS NOT NULL AND m.status='connected' ORDER BY m.ea_last_seen DESC`).all();
  res.json({ accounts: rows.map(m => ({
    client: m.client_name || m.client_id || 'Owner', clientId: m.client_id, slot: m.slot, broker: m.broker, server: m.server,
    account: m.account_number ? '*****' + String(m.account_number).slice(-4) : null, type: m.account_type, currency: m.currency,
    eaOnline: !!(m.ea_last_seen && now - m.ea_last_seen < 30_000), running: !!m.running, lastSeen: m.ea_last_seen
  })) });
});

// The key is returned ONCE here and never again (only its hash is stored).
router.post('/licenses', (req, res) => {
  const name = String(req.body.clientName || '').trim().slice(0, 80);
  let id = String(req.body.clientId || '').trim().toUpperCase();
  if (id && !/^[A-Z0-9-]{3,24}$/.test(id)) return res.status(400).json({ error: 'Client ID: 3-24 letters, numbers or dashes.' });
  if (id && db.prepare('SELECT 1 FROM licenses WHERE client_id=?').get(id)) return res.status(409).json({ error: 'That Client ID already exists.' });
  id = id || clientId();

  const lifetime = !!req.body.lifetime;
  const days = Number(req.body.durationDays);
  if (!lifetime && !(days > 0 && days <= 3650)) return res.status(400).json({ error: 'Choose how long this licence lasts.' });
  const paid = Number(req.body.amountPaid || 0);
  if (paid < 0 || paid > 10_000_000) return res.status(400).json({ error: 'Amount paid is not valid.' });

  const key = newKey();
  const lid = nanoid();
  // The duration clock starts when the client activates, so a late activation never costs them days.
  db.prepare('INSERT INTO licenses (id, client_id, client_name, key_hash, status, duration_days, lifetime, notes, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(lid, id, name || null, hashKey(key), 'unused', lifetime ? null : days, lifetime ? 1 : 0, String(req.body.notes || '').slice(0, 300) || null, Date.now());
  ensureReferralCode(db.prepare('SELECT * FROM licenses WHERE id=?').get(lid));
  if (paid > 0) recordPayment(lid, paid, 'first payment');
  res.json({ clientId: id, key, license: view(db.prepare('SELECT * FROM licenses WHERE id=?').get(lid)) });
});

const get = id => db.prepare('SELECT * FROM licenses WHERE id=?').get(id);

// Renew after the client pays again. Adds time on top of what is left (or from today if it already ended).
router.post('/licenses/:id/renew', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  const lifetime = !!req.body.lifetime;
  const days = Number(req.body.durationDays);
  if (!lifetime && !(days > 0 && days <= 3650)) return res.status(400).json({ error: 'Choose how long to add.' });
  const paid = Number(req.body.amountPaid || 0);
  if (paid < 0 || paid > 10_000_000) return res.status(400).json({ error: 'Amount paid is not valid.' });

  if (lifetime) {
    db.prepare('UPDATE licenses SET lifetime=1, expires_at=NULL WHERE id=?').run(l.id);
  } else if (l.lifetime) {
    return res.status(400).json({ error: 'This client already has a lifetime licence.' });
  } else if (l.device_hash) {
    const base = Math.max(l.expires_at || 0, Date.now());
    db.prepare('UPDATE licenses SET expires_at=? WHERE id=?').run(base + days * DAY, l.id);
  } else {
    db.prepare('UPDATE licenses SET duration_days=COALESCE(duration_days,0)+? WHERE id=?').run(days, l.id);
  }
  if (paid > 0) recordPayment(l.id, paid, 'renewal');
  res.json({ ok: true, license: view(get(l.id)) });
});
router.post('/licenses/:id/revoke', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  db.prepare("UPDATE licenses SET status='revoked' WHERE id=?").run(l.id);
  if (l.user_id) db.prepare('UPDATE mt5_connections SET running=0 WHERE user_id=?').run(l.user_id);   // and stop its EAs
  res.json({ ok: true });
});
router.post('/licenses/:id/restore', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  db.prepare("UPDATE licenses SET status=? WHERE id=?").run(l.device_hash ? 'active' : 'unused', l.id);
  res.json({ ok: true });
});
// Lets the client move to a new phone: the next activation binds the new device.
router.post('/licenses/:id/reset-device', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  db.prepare("UPDATE licenses SET device_hash=NULL, status=CASE WHEN status='revoked' THEN 'revoked' ELSE 'unused' END WHERE id=?").run(l.id);
  res.json({ ok: true });
});
// Turn "works on many devices" on or off for a licence (for you and your team). Off = locked to one phone again.
router.post('/licenses/:id/multi', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  const on = !!req.body.on;
  if (on) db.prepare("UPDATE licenses SET multi_device=1, device_hash=COALESCE(device_hash,'MULTI') WHERE id=?").run(l.id);
  else db.prepare("UPDATE licenses SET multi_device=0, device_hash=NULL, status=CASE WHEN status='revoked' THEN 'revoked' ELSE 'unused' END WHERE id=?").run(l.id);
  res.json({ ok: true });
});
router.post('/licenses/:id/new-key', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  const key = newKey();
  db.prepare("UPDATE licenses SET key_hash=?, device_hash=NULL, failed_attempts=0, locked_until=NULL, status=CASE WHEN status='revoked' THEN 'revoked' ELSE 'unused' END WHERE id=?").run(hashKey(key), l.id);
  res.json({ clientId: l.client_id, key });
});
router.delete('/licenses/:id', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  if (l.user_id) return res.status(400).json({ error: 'This licence has been used. Revoke it instead of deleting.' });
  db.prepare('DELETE FROM payments WHERE licence_id=?').run(l.id);
  db.prepare('DELETE FROM licenses WHERE id=?').run(l.id);
  res.json({ ok: true });
});

// Kill switch: stops every EA (all clients, or one client). Open trades are not touched.
router.post('/kill', (req, res) => {
  let n;
  if (req.body.licenseId) {
    const l = get(req.body.licenseId); if (!l?.user_id) return res.json({ stopped: 0 });
    n = db.prepare('UPDATE mt5_connections SET running=0 WHERE user_id=? AND running=1').run(l.user_id).changes;
  } else n = db.prepare('UPDATE mt5_connections SET running=0 WHERE running=1').run().changes;
  res.json({ stopped: n });
});

// ---- Affiliate: who refers whom, what is owed, and withdrawal requests to pay ----
router.get('/affiliate', (req, res) => {
  const refs = db.prepare(`SELECT * FROM licenses l WHERE EXISTS (SELECT 1 FROM licenses r WHERE r.referred_by=l.id)
                           OR EXISTS (SELECT 1 FROM affiliate_earnings e WHERE e.referrer_licence_id=l.id)`).all();
  const referrers = refs.map(l => {
    const s = affiliateStats(l.id);
    return { id: l.id, clientId: l.client_id, name: l.client_name, code: l.referral_code, referrals: s.totalReferrals, paidReferrals: s.paidReferrals,
             earnedZar: s.totalEarnedZar, availableZar: s.availableZar, withdrawnZar: s.withdrawnZar, rate: s.currentRate };
  });
  const withdrawals = db.prepare(`SELECT w.*, l.client_name, l.client_id FROM withdrawals w JOIN licenses l ON l.id=w.licence_id
                                  ORDER BY (w.status='pending') DESC, w.created_at DESC LIMIT 100`).all()
    .map(w => ({ id: w.id, client: w.client_name || w.client_id, clientId: w.client_id, amountZar: w.amount_zar, amountUsd: w.amount_usd,
                 method: w.method, details: JSON.parse(w.details_json), status: w.status, createdAt: w.created_at, paidAt: w.paid_at }));
  res.json({ referrers, withdrawals });
});
router.post('/withdrawals/:id/paid', (req, res) => {
  const r = db.prepare("UPDATE withdrawals SET status='paid', paid_at=? WHERE id=? AND status='pending'").run(Date.now(), req.params.id);
  if (!r.changes) return res.status(400).json({ error: 'Not found or already handled.' });
  res.json({ ok: true });
});
router.post('/withdrawals/:id/reject', (req, res) => {
  const r = db.prepare("UPDATE withdrawals SET status='rejected' WHERE id=? AND status='pending'").run(req.params.id);
  if (!r.changes) return res.status(400).json({ error: 'Not found or already handled.' });
  res.json({ ok: true });   // rejected withdrawals return to the client's available balance
});

export default router;
