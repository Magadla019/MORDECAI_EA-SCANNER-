import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import rateLimit from 'express-rate-limit';

import authRoutes from './route-auth.js';
import syncRoutes from './route-sync.js';
import analyzeRoutes from './route-analyze.js';
import signalsRoutes from './route-signals.js';
import performanceRoutes from './route-performance.js';
import mt5linkRoutes from './route-mt5link.js';
import accountsRoutes from './route-accounts.js';
import controlRoutes from './route-control.js';
import eaRoutes from './route-ea.js';
import licenseRoutes from './route-license.js';
import adminRoutes from './route-admin.js';
import { seedOwnerLicense } from './lib-seed.js';
import affiliateRoutes from './route-affiliate.js';
import { ensureAllReferralCodes } from './lib-affiliate.js';

dotenv.config();

if (!process.env.JWT_SECRET) {
  console.error('Missing JWT_SECRET in .env - refusing to start. See .env.example.');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);   // behind Render's proxy: correct client IPs for rate limiting
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    // allow no-origin requests (e.g. the MT5 EA's WebRequest) and any whitelisted frontend origin
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error('Origin not allowed'));
  }
}));
app.use(express.json({ limit: '2mb' }));

const limiter = rateLimit({ windowMs: 60 * 1000, max: 600 });
app.use(limiter);

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'SERIES X ULTRA backend', version: '2026.12.28-owner-multidevice' }));

app.use('/api/auth', authRoutes);
app.use('/api/sync', syncRoutes);
app.use('/api/analyze', analyzeRoutes);
app.use('/api/signals', signalsRoutes);
app.use('/api/performance', performanceRoutes);
app.use('/api/mt5', mt5linkRoutes);
app.use('/api/accounts', accountsRoutes);
app.use('/api/control', controlRoutes);
app.use('/api/ea', eaRoutes);
app.use('/api/license', licenseRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/affiliate', affiliateRoutes);

// This backend never places, closes or modifies a trade itself. It queues instructions that the user's OWN EA,
// running in the user's own MT5 terminal, picks up (/api/ea/poll), validates, and executes. Execution is only
// reported as done when that EA returns a real broker ticket (/api/ea/ack).

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message || 'Server error' });
});

const port = process.env.PORT || 8080;
seedOwnerLicense();
ensureAllReferralCodes();
app.listen(port, () => console.log(`SERIES X ULTRA backend running on port ${port}`));
