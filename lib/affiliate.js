import { nanoid } from 'nanoid';
import db from './db.js';
import { refCodeFor, licenseStatus } from './lib-license.js';

// Commission tiers by number of paying referrals the referrer already has.
export const TIERS = [
  { from: 0, to: 99, rate: 0.10 },
  { from: 100, to: 199, rate: 0.20 },
  { from: 200, to: 299, rate: 0.40 },
  { from: 300, to: null, rate: 0.495 }
];
export const MIN_WITHDRAW_ZAR = 1000;

export function rateForCount(n) {
  const t = TIERS.find(t => n >= t.from && (t.to === null || n <= t.to));
  return t ? t.rate : TIERS[0].rate;
}
const round2 = n => Math.round(n * 100) / 100;

export function ensureReferralCode(lic) {
  if (lic.referral_code) return lic.referral_code;
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = refCodeFor(lic.client_id, attempt);
    try {
      db.prepare('UPDATE licenses SET referral_code=? WHERE id=? AND referral_code IS NULL').run(code, lic.id);
      return db.prepare('SELECT referral_code FROM licenses WHERE id=?').get(lic.id).referral_code;
    } catch { /* code already used by another licence: try the next variation */ }
  }
  return null;
}
export function ensureAllReferralCodes() {
  db.prepare('SELECT * FROM licenses WHERE referral_code IS NULL').all().forEach(ensureReferralCode);
}

// The commission is created ONCE per referred client, from that client's first payment above zero.
export function maybeCreateCommission(licId) {
  const lic = db.prepare('SELECT * FROM licenses WHERE id=?').get(licId);
  if (!lic?.referred_by) return null;
  if (db.prepare('SELECT 1 FROM affiliate_earnings WHERE referred_licence_id=?').get(licId)) return null;
  const first = db.prepare('SELECT amount_zar FROM payments WHERE licence_id=? AND amount_zar>0 ORDER BY created_at ASC LIMIT 1').get(licId);
  if (!first) return null;
  const n = db.prepare('SELECT COUNT(*) n FROM affiliate_earnings WHERE referrer_licence_id=?').get(lic.referred_by).n;
  const rate = rateForCount(n);
  const row = { id: nanoid(), amount: first.amount_zar, rate, commission: round2(first.amount_zar * rate) };
  db.prepare('INSERT INTO affiliate_earnings (id, referrer_licence_id, referred_licence_id, amount_zar, rate, commission_zar, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(row.id, lic.referred_by, licId, row.amount, rate, row.commission, Date.now());
  return row;
}

export function recordPayment(licId, amountZar, note) {
  const amt = Number(amountZar);
  if (!(amt > 0)) return null;
  const had = db.prepare('SELECT 1 FROM payments WHERE licence_id=? AND amount_zar>0').get(licId);
  db.prepare('INSERT INTO payments (id, licence_id, amount_zar, kind, note, created_at) VALUES (?,?,?,?,?,?)')
    .run(nanoid(), licId, round2(amt), had ? 'renewal' : 'first', note || null, Date.now());
  return maybeCreateCommission(licId);
}

export function affiliateStats(licId) {
  const refs = db.prepare('SELECT * FROM licenses WHERE referred_by=?').all(licId);
  const earn = db.prepare('SELECT * FROM affiliate_earnings WHERE referrer_licence_id=? ORDER BY created_at DESC').all(licId);
  const earned = round2(earn.reduce((a, e) => a + e.commission_zar, 0));
  const reserved = round2(db.prepare("SELECT COALESCE(SUM(amount_zar),0) s FROM withdrawals WHERE licence_id=? AND status IN ('pending','paid')").get(licId).s);
  const paidOut = round2(db.prepare("SELECT COALESCE(SUM(amount_zar),0) s FROM withdrawals WHERE licence_id=? AND status='paid'").get(licId).s);
  const paidRefs = earn.length;
  const rate = rateForCount(paidRefs);
  const next = TIERS.find(t => t.from > paidRefs) || null;
  return {
    totalReferrals: refs.length,
    activeUsers: refs.filter(r => licenseStatus(r) === 'active').length,
    paidReferrals: paidRefs,
    totalEarnedZar: earned,
    withdrawnZar: paidOut,
    availableZar: round2(earned - reserved),
    currentRate: rate,
    nextTier: next ? { referralsNeeded: next.from - paidRefs, rate: next.rate } : null,
    earnings: earn.slice(0, 50).map(e => {
      const r = db.prepare('SELECT client_id FROM licenses WHERE id=?').get(e.referred_licence_id);
      return { date: e.created_at, client: r ? r.client_id.slice(0, 4) + '***' + r.client_id.slice(-2) : '', paidZar: e.amount_zar, rate: e.rate, commissionZar: e.commission_zar };
    })
  };
}

// ZAR -> USD rate (cached 6 hours). Falls back to FALLBACK_USD_PER_ZAR if the lookup fails.
let fx = { rate: null, at: 0, source: 'fallback' };
export async function usdPerZar() {
  if (fx.rate && Date.now() - fx.at < 6 * 3600_000) return fx;
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/ZAR', { signal: AbortSignal.timeout(6000) });
    const d = await r.json();
    if (d?.rates?.USD > 0) { fx = { rate: d.rates.USD, at: Date.now(), source: 'live' }; return fx; }
  } catch { /* use fallback */ }
  fx = { rate: Number(process.env.FALLBACK_USD_PER_ZAR) || 0.054, at: Date.now() - 5 * 3600_000, source: 'fallback' };
  return fx;
}
