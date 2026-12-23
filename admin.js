import { Router } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { nanoid } from 'nanoid';
import db from '../db.js';
import { newKey, hashKey, licenseStatus, safeEq } from '../lib/license.js';

const router = Router();
const ADMIN_SECRET = () => process.env.JWT_SECRET + ':admin';
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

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
  return {
    id: l.id, clientId: l.client_id, name: l.client_name, status: licenseStatus(l), notes: l.notes,
    activatedAt: l.activated_at, lastSeen: l.last_seen_at, expiresAt: l.expires_at, createdAt: l.created_at,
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
  res.json({
    licenses: by, total: all.length,
    accountsConnected: c.filter(x => x.status === 'connected').length,
    eaOnline: c.filter(x => x.ea_last_seen && now - x.ea_last_seen < 30_000).length,
    running: c.filter(x => x.running).length,
    pendingCommands: db.prepare("SELECT COUNT(*) n FROM commands WHERE status IN ('pending','sent')").get().n,
    uptimeSec: Math.round(process.uptime()), serverTime: now
  });
});

router.get('/licenses', (req, res) => {
  res.json({ licenses: db.prepare('SELECT * FROM licenses ORDER BY created_at DESC').all().map(view) });
});

// The key is returned ONCE here and never again (only its hash is stored).
router.post('/licenses', (req, res) => {
  const name = String(req.body.clientName || '').trim().slice(0, 80);
  let id = String(req.body.clientId || '').trim().toUpperCase();
  if (id && !/^[A-Z0-9-]{3,24}$/.test(id)) return res.status(400).json({ error: 'Client ID: 3-24 letters, numbers or dashes.' });
  if (id && db.prepare('SELECT 1 FROM licenses WHERE client_id=?').get(id)) return res.status(409).json({ error: 'That Client ID already exists.' });
  id = id || clientId();
  const days = Number(req.body.days) > 0 ? Number(req.body.days) : null;
  const key = newKey();
  const lid = nanoid();
  db.prepare('INSERT INTO licenses (id, client_id, client_name, key_hash, status, expires_at, notes, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(lid, id, name || null, hashKey(key), 'unused', days ? Date.now() + days * 86400_000 : null, String(req.body.notes || '').slice(0, 300) || null, Date.now());
  res.json({ clientId: id, key, license: view(db.prepare('SELECT * FROM licenses WHERE id=?').get(lid)) });
});

const get = id => db.prepare('SELECT * FROM licenses WHERE id=?').get(id);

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
router.post('/licenses/:id/new-key', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  const key = newKey();
  db.prepare("UPDATE licenses SET key_hash=?, device_hash=NULL, failed_attempts=0, locked_until=NULL, status=CASE WHEN status='revoked' THEN 'revoked' ELSE 'unused' END WHERE id=?").run(hashKey(key), l.id);
  res.json({ clientId: l.client_id, key });
});
router.post('/licenses/:id/extend', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  const days = Number(req.body.days);
  if (!(days > 0 && days <= 3650)) return res.status(400).json({ error: 'Days must be between 1 and 3650.' });
  const base = Math.max(l.expires_at || 0, Date.now());
  db.prepare('UPDATE licenses SET expires_at=? WHERE id=?').run(base + days * 86400_000, l.id);
  res.json({ ok: true });
});
router.delete('/licenses/:id', (req, res) => {
  const l = get(req.params.id); if (!l) return res.status(404).json({ error: 'Not found' });
  if (l.user_id) return res.status(400).json({ error: 'This licence has been used. Revoke it instead of deleting.' });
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

export default router;
