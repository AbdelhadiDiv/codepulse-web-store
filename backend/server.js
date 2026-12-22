'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const Router = require('./utils/router');
const { sendJson, notFound, serverError } = require('./utils/http');
const db = require('./db');

const authRoutes = require('./routes/auth');
const productRoutes = require('./routes/products');
const categoryRoutes = require('./routes/categories');
const orderRoutes = require('./routes/orders');
const settingsRoutes = require('./routes/settings');
const paymentRoutes = require('./routes/payments');
const reviewRoutes = require('./routes/reviews');
const faqRoutes = require('./routes/faq');
const adminRoutes = require('./routes/admin');
const chargilyRoutes = require('./routes/chargily');
const gsmpayRoutes = require('./routes/gsmpay');
const chatRoutes = require('./routes/chat');
const jobRoutes = require('./routes/jobs');
const aiMatcherRoutes = require('./routes/aiMatcher');
const sellerRoutes = require('./routes/sellers');
const botSupplierRoutes = require('./routes/botSupplier');
const walletRoutes = require('./routes/wallet');
const marketplaceRoutes = require('./routes/marketplace');
const resellerB2BRoutes = require('./routes/resellerB2B');
const { requireAdmin } = require('./middleware/auth');

const PORT = process.env.PORT || 4000;
const FRONTEND_DIR = path.resolve(__dirname, '..', 'frontend');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};
const router = new Router();

// ---------------- Health ----------------
router.get('/api/health', (req, res) => sendJson(res, 200, { status: 'ok', time: new Date().toISOString() }));

// ---------------- Auth ----------------
router.post('/api/auth/register', authRoutes.register);
router.post('/api/auth/login', authRoutes.login);
router.post('/api/auth/google', authRoutes.googleLogin);
router.post('/api/auth/telegram', authRoutes.telegramLogin);
router.post('/api/auth/telegram-bot-code', authRoutes.telegramBotCode);
router.post('/api/auth/telegram-bot-verify', authRoutes.telegramBotVerify);
router.get('/api/auth/providers', authRoutes.authProviders);
router.post('/api/auth/forgot-password', authRoutes.forgotPassword);
router.post('/api/auth/logout', authRoutes.logout);
router.get('/api/auth/me', authRoutes.me);
router.put('/api/auth/me', authRoutes.updateProfile);
router.post('/api/auth/change-password', authRoutes.changePassword);

// ---------------- Products ----------------
router.get('/api/products', (req, res, params, query) => productRoutes.list(req, res, query));
router.get('/api/products/:id', (req, res, params) => productRoutes.getOne(req, res, params));
router.post('/api/products/:id/like', (req, res, params) => productRoutes.toggleLike(req, res, params));
router.post('/api/products', productRoutes.create);
router.put('/api/products/:id', (req, res, params) => productRoutes.update(req, res, params));
router.delete('/api/products/:id', (req, res, params) => productRoutes.remove(req, res, params));

// ---------------- Categories ----------------
router.get('/api/categories', categoryRoutes.list);
router.post('/api/categories', categoryRoutes.create);
router.put('/api/categories/:id', (req, res, params) => categoryRoutes.update(req, res, params));
router.delete('/api/categories/:id', (req, res, params) => categoryRoutes.remove(req, res, params));

// ---------------- Orders ----------------
router.post('/api/orders', orderRoutes.create);
router.get('/api/orders', (req, res, params, query) => orderRoutes.list(req, res, params, query));
router.get('/api/orders/:id', (req, res, params, query) => orderRoutes.getOne(req, res, params, query));
router.put('/api/orders/:id/status', (req, res, params) => orderRoutes.updateStatus(req, res, params));
router.post('/api/orders/:id/confirm-payment', (req, res, params) => orderRoutes.confirmPayment(req, res, params));
router.post('/api/orders/:id/global-pay', (req, res, params) => orderRoutes.globalPay(req, res, params));
router.post('/api/orders/:id/confirm-delivery', (req, res, params) => walletRoutes.confirmOrderDelivery(req, res, params));
router.post('/api/orders/:id/rate', (req, res, params) => marketplaceRoutes.rateOrder(req, res, params));
router.get('/api/orders/:id/messages', (req, res, params) => marketplaceRoutes.getOrderMessages(req, res, params));
router.post('/api/orders/:id/messages', (req, res, params) => marketplaceRoutes.createOrderMessage(req, res, params));
router.post('/api/orders/:id/dispute', (req, res, params) => marketplaceRoutes.openDispute(req, res, params));
router.post('/api/admin/orders/:id/resolve-dispute', (req, res, params) => marketplaceRoutes.resolveDispute(req, res, params));

// ---------------- Wallet, Escrow & Withdrawals ----------------
router.get('/api/wallet', walletRoutes.getMyWallet);
router.post('/api/wallet/topup', walletRoutes.createTopUp);
router.post('/api/wallet/withdraw', walletRoutes.createWithdrawal);
router.post('/api/wallet/api-key', resellerB2BRoutes.generateApiKey);
router.get('/api/notifications', marketplaceRoutes.getNotifications);
router.post('/api/notifications/read', marketplaceRoutes.readNotifications);
router.get('/api/chat/threads', chatRoutes.listThreads);
router.get('/api/chat/messages', (req, res, params, query) => chatRoutes.getMessages(req, res, query));
router.post('/api/chat/messages', chatRoutes.sendMessage);
router.get('/api/admin/finance', walletRoutes.adminFinance);
router.get('/api/admin/export-backup', adminRoutes.exportBackup);
router.put('/api/admin/wallet/topups/:id', (req, res, params) => walletRoutes.adminReviewTopUp(req, res, params));
router.put('/api/admin/withdrawals/:id', (req, res, params) => walletRoutes.adminReviewWithdrawal(req, res, params));
router.post('/api/admin/escrow/:id/release', (req, res, params) => walletRoutes.adminReleaseEscrow(req, res, params));

// ---------------- Website B2B Reseller API (/api/v1) ----------------
router.get('/api/v1/health', resellerB2BRoutes.v1Health);
router.get('/api/v1/me', resellerB2BRoutes.v1Me);
router.get('/api/v1/products', resellerB2BRoutes.v1Products);
router.post('/api/v1/orders', resellerB2BRoutes.v1CreateOrder);

// ---------------- Chargily Pay (online gateway) ----------------
router.post('/api/orders/:id/chargily-checkout', (req, res, params) => chargilyRoutes.createCheckout(req, res, params));
router.post('/api/webhooks/chargily', chargilyRoutes.webhook);
router.post('/api/orders/:id/gsmpay-checkout', (req, res, params) => gsmpayRoutes.createCheckout(req, res, params));
router.post('/api/webhooks/gsmpay', gsmpayRoutes.webhook);

// ---------------- Settings ----------------
router.get('/api/settings', settingsRoutes.get);
router.put('/api/settings', settingsRoutes.update);

// ---------------- Payment methods ----------------
router.get('/api/payment-methods', paymentRoutes.list);
router.post('/api/payment-methods', paymentRoutes.create);
router.put('/api/payment-methods/:id', (req, res, params) => paymentRoutes.update(req, res, params));
router.delete('/api/payment-methods/:id', (req, res, params) => paymentRoutes.remove(req, res, params));

// ---------------- Reviews ----------------
router.get('/api/reviews', (req, res, params, query) => reviewRoutes.list(req, res, params, query));
router.post('/api/reviews', reviewRoutes.create);
router.put('/api/reviews/:id', (req, res, params) => reviewRoutes.update(req, res, params));
router.delete('/api/reviews/:id', (req, res, params) => reviewRoutes.remove(req, res, params));

// ---------------- FAQ ----------------
router.get('/api/faq', faqRoutes.list);
router.post('/api/faq', faqRoutes.create);
router.put('/api/faq/:id', (req, res, params) => faqRoutes.update(req, res, params));
router.delete('/api/faq/:id', (req, res, params) => faqRoutes.remove(req, res, params));

// ---------------- Marketplace: sellers ----------------
router.post('/api/seller/apply', sellerRoutes.apply);
router.get('/api/seller/me', sellerRoutes.me);
router.get('/api/seller/stats', sellerRoutes.stats);
router.get('/api/seller/orders', sellerRoutes.listOrders);
router.get('/api/seller/products', sellerRoutes.listProducts);
router.post('/api/seller/plan', marketplaceRoutes.upgradePlan);
router.post('/api/seller/unlock-slot', sellerRoutes.unlockSlot);
router.post('/api/seller/products', sellerRoutes.createProduct);
router.put('/api/seller/products/:id', (req, res, params) => sellerRoutes.updateProduct(req, res, params));
router.delete('/api/seller/products/:id', (req, res, params) => sellerRoutes.removeProduct(req, res, params));
router.get('/api/seller/products/:id/vault', (req, res, params) => marketplaceRoutes.getSellerProductVault(req, res, params));
router.post('/api/seller/products/:id/vault', (req, res, params) => marketplaceRoutes.addSellerProductVault(req, res, params));
router.post('/api/seller/products/:id/boost', (req, res, params) => marketplaceRoutes.boostProduct(req, res, params));
router.get('/api/sellers/:id', (req, res, params) => marketplaceRoutes.publicSellerStore(req, res, params));
router.get('/api/admin/sellers', sellerRoutes.adminList);
router.put('/api/admin/sellers/:id/status', (req, res, params) => sellerRoutes.adminSetStatus(req, res, params));
router.post('/api/admin/sellers/:id/verify', (req, res, params) => marketplaceRoutes.adminVerifySeller(req, res, params));

// ---------------- Admin aggregates ----------------
router.get('/api/admin/dashboard', adminRoutes.dashboard);
router.get('/api/admin/customers', adminRoutes.customers);
router.get('/api/admin/jobs', jobRoutes.adminList);
router.put('/api/admin/jobs/:id/status', (req, res, params) => jobRoutes.adminSetStatus(req, res, params));
router.get('/api/admin/bot-supplier/status', botSupplierRoutes.status);
router.post('/api/admin/bot-supplier/sync', botSupplierRoutes.sync);
router.post('/api/admin/orders/:id/fulfill-bot', (req, res, params) => botSupplierRoutes.fulfillOrder(req, res, params));

// ---------------- Jobs (employer-posted, paid ads + free job-seeker profiles/applications) ----------------
// NOTE: fixed-path GET routes (featured, mine, profile, applications/mine) must be registered
// BEFORE the generic '/api/jobs/:id' route below — the router matches in registration order and
// '/api/jobs/:id' would otherwise swallow them (e.g. treat "mine" as a job id).
router.get('/api/jobs/featured', jobRoutes.featured);
router.get('/api/jobs/mine', jobRoutes.mine);
router.get('/api/jobs/profile', jobRoutes.getJobProfile);
router.put('/api/jobs/profile', jobRoutes.updateJobProfile);
router.get('/api/jobs/applications/mine', jobRoutes.myApplications);
router.get('/api/jobs', (req, res, params, query) => jobRoutes.list(req, res, params, query));
router.post('/api/jobs', jobRoutes.create);
router.get('/api/jobs/:id', (req, res, params) => jobRoutes.getOne(req, res, params));
router.put('/api/jobs/:id', (req, res, params) => jobRoutes.update(req, res, params));
router.delete('/api/jobs/:id', (req, res, params) => jobRoutes.remove(req, res, params));
router.post('/api/jobs/:id/confirm-payment', (req, res, params) => jobRoutes.confirmPayment(req, res, params));
router.post('/api/jobs/:id/apply', (req, res, params) => jobRoutes.apply(req, res, params));
router.get('/api/jobs/:id/applicants', (req, res, params) => jobRoutes.jobApplicants(req, res, params));

// ---------------- AI Career & Business Matcher (Phase 1 — rule-based, no external AI call) ----------------
router.post('/api/ai/match', aiMatcherRoutes.match);

// ---------------- Dev-only: reset demo DB to seed data ----------------
// SECURITY FIX: this endpoint used to be open to anyone and could wipe the whole database.
// It now requires an admin session and is disabled entirely when NODE_ENV=production.
router.post('/api/dev/reset', (req, res) => {
  if (process.env.NODE_ENV === 'production') return notFound(res, 'No route: POST /api/dev/reset');
  if (!requireAdmin(req, res)) return;
  db.resetToSeed();
  sendJson(res, 200, { message: 'database reset to seed data' });
});

function setCors(res) {
  // Demo setting: allow any origin so the static frontend can be opened from anywhere.
  // In production, restrict this to your real storefront domain.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const fullUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = fullUrl.pathname;
  const query = Object.fromEntries(fullUrl.searchParams.entries());

  const match = router.match(req.method, pathname);
  if (!match) {
    if (req.method === 'GET' && !pathname.startsWith('/api')) {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = path.resolve(FRONTEND_DIR, rel);
      if ((target === FRONTEND_DIR || target.startsWith(FRONTEND_DIR + path.sep)) && fs.existsSync(target) && fs.statSync(target).isFile()) {
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        return fs.createReadStream(target).pipe(res);
      }
    }
    return notFound(res, `No route: ${req.method} ${pathname}`);
  }

  try {
    await match.handler(req, res, match.params, query);
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) serverError(res, err.message);
  }
});

server.listen(PORT, () => {
  console.log(`DigiCode DZ backend API running at http://localhost:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
  db.load(); // ensure db.json + admin bootstrap happen on startup
});

module.exports = server;
