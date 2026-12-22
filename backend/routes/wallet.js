'use strict';
const db = require('../db');
const { ok, created, badRequest, notFound, forbidden, readBody, validateReceiptDataUrl } = require('../utils/http');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const walletService = require('../services/walletService');

function getMyWallet(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  const summary = walletService.getUserWalletSummary(user.id);
  if (!summary) return notFound(res);
  ok(res, summary);
}

async function createTopUp(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  if (body.receiptImage) {
    const check = validateReceiptDataUrl(body.receiptImage);
    if (!check.ok) return badRequest(res, check.error);
  }
  const r = walletService.requestTopUp(user.id, body);
  if (!r.ok) return badRequest(res, r.error);
  created(res, { transaction: r.transaction, message: 'تم إرسال طلب شحن المحفظة للمراجعة / top-up request submitted' });
}

async function createWithdrawal(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = walletService.requestWithdrawal(user, body);
  if (!r.ok) return badRequest(res, r.error);
  created(res, {
    withdrawal: r.withdrawal,
    walletAvailable: r.walletAvailable,
    message: 'تم إرسال طلب السحب وستتم مراجعته من الإدارة / withdrawal request submitted',
  });
}

async function confirmOrderDelivery(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  const orders = db.get('orders') || [];
  const idx = orders.findIndex(o => o.id === params.id);
  if (idx === -1) return notFound(res, 'الطلب غير موجود / order not found');
  const order = orders[idx];
  if (user.role !== 'admin' && order.userId !== user.id) {
    return forbidden(res, 'لا تملك صلاحية تأكيد استلام هذا الطلب / forbidden');
  }
  if (order.status !== 'completed') {
    return badRequest(res, 'يمكن تأكيد الاستلام للطلبات المكتملة فقط / order must be completed');
  }
  const releasedCount = walletService.releaseEscrowsForOrder(order.id, 'Buyer confirmed delivery');
  orders[idx].buyerConfirmedAt = new Date().toISOString();
  db.set('orders', orders);
  ok(res, { order: orders[idx], releasedCount, message: 'تم تأكيد الاستلام وتحرير أرباح البائع / delivery confirmed' });
}

function adminFinance(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  ok(res, walletService.getAdminFinanceSummary());
}

async function adminReviewTopUp(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = walletService.reviewTopUp(params.id, body.status, body.note);
  if (!r.ok) return badRequest(res, r.error);
  ok(res, { transaction: r.transaction });
}

async function adminReviewWithdrawal(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = walletService.reviewWithdrawal(params.id, body.status, body.note);
  if (!r.ok) return badRequest(res, r.error);
  ok(res, { withdrawal: r.withdrawal });
}

async function adminReleaseEscrow(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const r = walletService.releaseEscrowEntry(params.id, 'Admin manual escrow release');
  if (!r.ok) return badRequest(res, r.error);
  ok(res, { entry: r.entry });
}

module.exports = {
  getMyWallet,
  createTopUp,
  createWithdrawal,
  confirmOrderDelivery,
  adminFinance,
  adminReviewTopUp,
  adminReviewWithdrawal,
  adminReleaseEscrow,
};
