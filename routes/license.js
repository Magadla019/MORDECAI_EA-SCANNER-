import { Router } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import { nanoid } from 'nanoid';
import db from '../db.js';
import { hashKey, hashDevice, safeEq, licenseStatus } from '../lib/license.js';

const router = Router();
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Try again later.' } });

// A client activates once with ID + key. The phone sends a random secret that only it knows;
// the licence is permanently tied to that secret, so another phone can never use the same key.
router.post('/activate', limiter, (req, res) => {
  const clientId = String(req.body.clientId || '').trim().toUpperCase();
  const key = String(req.body.key || '');
  const device = String(req.body.device || '');
  if (!clientId || !key || !/^[a-f0-9]{32,128}$/i.test(device)) return res.status(400).json({ error: 'Enter your Client ID and licence key.' });

  const bad = () => res.status(401).json({ error: 'Invalid Client ID or licence key.' });
  const lic = db.prepare('SELECT * FROM licenses WHERE client_id=?').get(clientId);
  if (!lic) return bad();
  if (lic.locked_until && lic.locked_until > Date.now()) return res.status(429).json({ error: 'Too many wrong attempts. Try again in 15 minutes.' });

  if (!safeEq(hashKey(key), lic.key_hash)) {
    const fails = (lic.failed_attempts || 0) + 1;
    db.prepare('UPDATE licenses SET failed_attempts=?, locked_until=? WHERE id=?')
      .run(fails >= 8 ? 0 : fails, fails >= 8 ? Date.now() + 15 * 60_000 : null, lic.id);
    return bad();
  }
  db.prepare('UPDATE licenses SET failed_attempts=0, locked_until=NULL WHERE id=?').run(lic.id);

  const st = licenseStatus(lic);
  if (st === 'revoked') return res.status(403).json({ error: 'This licence has been revoked.', code: 'LICENSE_REVOKED' });
  if (st === 'expired') return res.status(403).json({ error: 'This licence has expired.', code: 'LICENSE_EXPIRED' });

  const dh = hashDevice(device);
  let userId = lic.user_id;
  const claim = db.transaction(() => {
    if (!lic.device_hash) {
      // First activation: bind to this phone. The WHERE clause makes a simultaneous second phone lose.
      const r = db.prepare('UPDATE licenses SET device_hash=?, status=\'active\', activated_at=? WHERE id=? AND device_hash IS NULL')
        .run(dh, Date.now(), lic.id);
      if (r.changes !== 1) return false;
    }
    const fresh = db.prepare('SELECT * FROM licenses WHERE id=?').get(lic.id);
    if (!safeEq(dh, fresh.device_hash)) return false;
    if (!fresh.user_id) {
      userId = crypto.createHmac('sha256', process.env.JWT_SECRET).update(`user:${lic.client_id}`).digest('hex').slice(0, 21);
      db.prepare('INSERT INTO users (id, email, password_hash, created_at) VALUES (?,?,?,?)')
        .run(userId, `${lic.client_id.toLowerCase()}@license.local`, bcrypt.hashSync(nanoid(40), 8), Date.now());
      db.prepare('UPDATE licenses SET user_id=? WHERE id=?').run(userId, lic.id);
    } else userId = fresh.user_id;
    return true;
  })();

  if (!claim) {
    return res.status(403).json({ error: 'This licence is already activated on another device. Ask your provider to transfer it.', code: 'LICENSE_OTHER_DEVICE' });
  }
  const token = jwt.sign({ userId, lic: lic.id }, process.env.JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, clientId: lic.client_id, expiresAt: lic.expires_at || null });
});

export default router;
