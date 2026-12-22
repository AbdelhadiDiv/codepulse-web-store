'use strict';
const db = require('../db');
const { ok, created, badRequest, notFound, forbidden, readBody } = require('../utils/http');
const { requireAuth, requireAdmin, requireSeller } = require('../middleware/auth');
const marketplaceService = require('../services/marketplaceService');
const walletService = require('../services/walletService');

function publicSellerStore(req, res, params) {
  const store = marketplaceService.getPublicSellerStore(params.id);
  if (!store) return notFound(res, 'المتجر غير موجود / seller store not found');
  ok(res, store);
}

function getSellerProductVault(req, res, params) {
  const user = requireSeller(req, res);
  if (!user) return;
  const summary = marketplaceService.getProductVaultSummary(user.id, params.id);
  if (!summary) return notFound(res, 'المنتج غير موجود / product not found');
  ok(res, summary);
}

async function addSellerProductVault(req, res, params) {
  const user = requireSeller(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = marketplaceService.addProductVaultItems(user.id, params.id, body);
  if (!r.ok) return badRequest(res, r.error);
  created(res, r);
}

async function adminVerifySeller(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const users = db.get('users') || [];
  const idx = users.findIndex(u => u.id === params.id && u.seller);
  if (idx === -1) return notFound(res, 'البائع غير موجود / seller not found');
  users[idx].seller.verified = !!body.verified;
  db.set('users', users);
  ok(res, { seller: { id: users[idx].id, storeName: users[idx].seller.storeName, verified: users[idx].seller.verified } });
}

function getOrderMessages(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  const r = marketplaceService.listOrderMessages(user, params.id);
  if (!r.ok) {
    if (r.status === 404) return notFound(res, r.error);
    if (r.status === 403) return forbidden(res, r.error);
    return badRequest(res, r.error);
  }
  ok(res, { messages: r.messages, dispute: r.order.dispute || null });
}

async function createOrderMessage(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = marketplaceService.postOrderMessage(user, params.id, body.text);
  if (!r.ok) {
    if (r.status === 404) return notFound(res, r.error);
    if (r.status === 403) return forbidden(res, r.error);
    return badRequest(res, r.error);
  }
  created(res, { message: r.message });
}

async function openDispute(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = marketplaceService.openOrderDispute(user, params.id, body.reason);
  if (!r.ok) {
    if (r.status === 404) return notFound(res, r.error);
    if (r.status === 403) return forbidden(res, r.error);
    return badRequest(res, r.error);
  }
  created(res, { order: r.order, message: 'تم فتح النزاع وتجميد الضمان للمراجعة / dispute opened and escrow frozen' });
}

async function resolveDispute(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = marketplaceService.resolveOrderDispute(admin, params.id, body.resolution, body.note);
  if (!r.ok) {
    if (r.status === 404) return notFound(res, r.error);
    return badRequest(res, r.error);
  }
  ok(res, { order: r.order });
}

async function upgradePlan(req, res) {
  const user = requireSeller(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = walletService.upgradeSellerPlan(user, body.tier);
  if (!r.ok) return badRequest(res, r.error);
  ok(res, r);
}

async function boostProduct(req, res, params) {
  const user = requireSeller(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = walletService.boostSellerProduct(user, params.id, body.days);
  if (!r.ok) return badRequest(res, r.error);
  ok(res, r);
}

async function rateOrder(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const r = marketplaceService.rateOrder(user, params.id, body);
  if (!r.ok) {
    if (r.status === 404) return notFound(res, r.error);
    if (r.status === 403) return forbidden(res, r.error);
    return badRequest(res, r.error);
  }
  ok(res, { order: r.order, message: 'شكراً لتقييمك! / Thank you for your rating!' });
}

function getNotifications(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  ok(res, marketplaceService.listNotifications(user.id));
}

function readNotifications(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  ok(res, marketplaceService.markNotificationsRead(user.id));
}

module.exports = {
  publicSellerStore,
  getSellerProductVault,
  addSellerProductVault,
  adminVerifySeller,
  getOrderMessages,
  createOrderMessage,
  openDispute,
  resolveDispute,
  upgradePlan,
  boostProduct,
  rateOrder,
  getNotifications,
  readNotifications,
};
