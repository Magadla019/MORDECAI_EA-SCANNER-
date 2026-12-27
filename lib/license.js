import crypto from 'crypto';
import db from './db.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O/1/I to avoid typing mistakes

// SXU-XXXX-XXXX-XXXX-XXXX  (16 random characters, about 80 bits: not guessable)
export function newKey() {
  const bytes = crypto.randomBytes(20);
  const chars = [...bytes].map(b => ALPHABET[b % ALPHABET.length]);
  const g = [0, 4, 8, 12, 16].map(i => chars.slice(i, i + 4).join(''));
  return `SXU-${g[0]}-${g[1]}-${g[2]}-${g[3]}`;   // 16 chars used after prefix
}

const norm = k => String(k || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const hashKey = k => crypto.createHmac('sha256', process.env.JWT_SECRET).update(norm(k)).digest('hex');
export const hashDevice = d => crypto.createHash('sha256').update(String(d)).digest('hex');

export function safeEq(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function licenseStatus(lic) {
  if (lic.status === 'revoked') return 'revoked';
  if (lic.expires_at && lic.expires_at < Date.now()) return 'expired';
  return lic.device_hash ? 'active' : 'unused';
}

// For a user that belongs to a licence: is it still allowed to operate? Users without a licence (the owner) always are.
export function licenseGate(userId) {
  const lic = db.prepare('SELECT * FROM licenses WHERE user_id=?').get(userId);
  if (!lic) return { ok: true };
  const st = licenseStatus(lic);
  if (st === 'revoked') return { ok: false, code: 'LICENSE_REVOKED', error: 'This licence has been revoked.' };
  if (st === 'expired') return { ok: false, code: 'LICENSE_EXPIRED', error: 'This licence has expired.' };
  return { ok: true, lic };
}


// A permanent reference (referral) code per client. Derived from the client ID, so it never changes or resets.
export function refCodeFor(clientId, attempt = 0) {
  const h = crypto.createHmac('sha256', process.env.JWT_SECRET).update(`ref:${clientId}:${attempt}`).digest();
  return 'SXR-' + [...h.subarray(0, 6)].map(b => ALPHABET[b % ALPHABET.length]).join('');
}
