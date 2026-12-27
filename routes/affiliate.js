import { Router } from 'express';
import { nanoid } from 'nanoid';
import db from './db.js';
import { requireAuth } from './route-auth.js';
import { affiliateStats, usdPerZar, TIERS, MIN_WITHDRAW_ZAR, ensureReferralCode } from './lib-affiliate.js';

const router = Router();
router.use(requireAuth);

const licFor = userId => db.prepare('SELECT * FROM licenses WHERE user_id=?').get(userId);
const round2 = n => Math.round(n * 100) / 100;

router.get('/', async (req, res) => {
  const lic = licFor(req.userId);
  if (!lic) return res.json({ enabled: false });
  const code = ensureReferralCode(lic);
  const s = affiliateStats(lic.id);
  const fx = await usdPerZar();
  const withdrawals = db.prepare('SELECT * FROM withdrawals WHERE licence_id=? ORDER BY created_at DESC LIMIT 30').all(lic.id)
    .map(w => ({ id: w.id, amountZar: w.amount_zar, amountUsd: w.amount_usd, method: w.method, status: w.status, createdAt: w.created_at, paidAt: w.paid_at }));
  res.json({
    enabled: true, code,
    stats: s, tiers: TIERS, minWithdrawZar: MIN_WITHDRAW_ZAR,
    usdPerZar: fx.rate, rateSource: fx.source,
    minWithdrawUsd: round2(MIN_WITHDRAW_ZAR * fx.rate),
    totalEarnedUsd: round2(s.totalEarnedZar * fx.rate), availableUsd: round2(s.availableZar * fx.rate),
    pendingWithdrawal: withdrawals.some(w => w.status === 'pending'),
    withdrawals
  });
});

const clean = (v, max = 80) => String(v || '').trim().slice(0, max);

// The client asks to be paid. You see these details in the Admin area and pay them by hand.
router.post('/withdraw', async (req, res) => {
  const lic = licFor(req.userId);
  if (!lic) return res.status(400).json({ error: 'Affiliate is only for licensed clients.' });
  const s = affiliateStats(lic.id);
  if (s.availableZar < MIN_WITHDRAW_ZAR) return res.status(400).json({ error: `The minimum withdrawal is R${MIN_WITHDRAW_ZAR}. You have R${s.availableZar.toFixed(2)}.` });
  if (db.prepare("SELECT 1 FROM withdrawals WHERE licence_id=? AND status='pending'").get(lic.id)) {
    return res.status(400).json({ error: 'You already have a withdrawal waiting to be paid.' });
  }

  const method = req.body.method;
  let details;
  if (method === 'bank') {
    details = { bankName: clean(req.body.bankName), accountHolder: clean(req.body.accountHolder), accountNumber: clean(req.body.accountNumber, 30),
                branchCode: clean(req.body.branchCode, 20), accountType: clean(req.body.accountType, 30) };
    if (!details.bankName || !details.accountHolder || !/^\d{5,20}$/.test(details.accountNumber) || !details.branchCode) {
      return res.status(400).json({ error: 'Fill in the bank name, account holder, account number (digits only) and branch code.' });
    }
  } else if (method === 'paypal') {
    details = { email: clean(req.body.email, 120) };
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(details.email)) return res.status(400).json({ error: 'Enter the email address of your PayPal account.' });
  } else return res.status(400).json({ error: 'Choose how you want to be paid.' });

  const fx = await usdPerZar();
  const amount = round2(s.availableZar);
  db.prepare('INSERT INTO withdrawals (id, licence_id, amount_zar, amount_usd, usd_per_zar, method, details_json, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(nanoid(), lic.id, amount, round2(amount * fx.rate), fx.rate, method, JSON.stringify(details), 'pending', Date.now());
  res.json({ ok: true, amountZar: amount });
});

export default router;
