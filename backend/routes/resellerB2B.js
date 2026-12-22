'use strict';
const crypto = require('crypto');
const db = require('../db');
const { ok, created, badRequest, unauthorized, notFound, readBody } = require('../utils/http');
const { requireAuth } = require('../middleware/auth');
const { isPublic } = require('./products');
const walletService = require('../services/walletService');
const marketplaceService = require('../services/marketplaceService');
const { fulfillWebsiteOrderFromBot } = require('../services/botSupplier');

function hashKey(raw) {
  return crypto.createHash('sha256').update(String(raw || ''), 'utf8').digest('hex');
}

function generateApiKey(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  const rawKey = `cpk_${crypto.randomBytes(16).toString('hex')}`;
  const apiKeyPrefix = rawKey.slice(0, 12);
  const apiKeyHash = hashKey(rawKey);

  const users = db.get('users') || [];
  const idx = users.findIndex(u => u.id === user.id);
  if (idx === -1) return notFound(res);
  users[idx].apiKeyHash = apiKeyHash;
  users[idx].apiKeyPrefix = apiKeyPrefix;
  db.set('users', users);

  ok(res, { rawKey, apiKeyPrefix });
}

function authenticateB2BKey(req, res) {
  const h = req.headers.authorization || '';
  const raw = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!raw.startsWith('cpk_') || raw.length < 20) {
    unauthorized(res, 'Unauthorized: valid cpk_ Bearer API key required');
    return null;
  }
  const cand = hashKey(raw);
  const users = db.get('users') || [];
  const user = users.find(u => u.apiKeyHash && u.apiKeyHash === cand);
  if (!user) {
    unauthorized(res, 'Unauthorized: invalid API key');
    return null;
  }
  return user;
}

function v1Health(req, res) {
  ok(res, { status: 'ok', service: 'marketplace-b2b-api', time: new Date().toISOString() });
}

function v1Me(req, res) {
  const user = authenticateB2BKey(req, res);
  if (!user) return;
  walletService.releaseDueEscrows();
  const cfg = walletService.getMarketplaceConfig();
  const fresh = (db.get('users') || []).find(u => u.id === user.id) || user;
  const avail = Math.max(0, Math.round(Number(fresh.walletAvailable) || 0));
  ok(res, {
    user: {
      id: fresh.id,
      name: fresh.name,
      walletAvailableDzd: avail,
      walletAvailableUsd: Number((avail / cfg.usdToDzdRate).toFixed(2)),
      usdToDzdRate: cfg.usdToDzdRate,
      buyerFeePercent: cfg.buyerFeePercent,
      sellerTier: walletService.getEffectiveSellerTier(fresh),
    },
  });
}

function v1Products(req, res) {
  const user = authenticateB2BKey(req, res);
  if (!user) return;
  const cfg = walletService.getMarketplaceConfig();
  const users = db.get('users') || [];
  const products = (db.get('products') || []).filter(p => isPublic(p, users));
  const items = products.map(p => {
    const su = p.sellerId ? users.find(u => u.id === p.sellerId) : null;
    return {
      id: p.id,
      nameAr: p.nameAr,
      nameEn: p.nameEn || p.nameAr,
      category: p.cat,
      priceDzd: p.price,
      priceUsd: Number((p.price / cfg.usdToDzdRate).toFixed(2)),
      stock: Number(p.stock) || 0,
      instantDelivery: !!(p.instantDelivery || p.botProductId),
      sellerName: p.sellerName || '',
      sellerVerified: !!(su && su.seller && su.seller.verified),
      catalogGroup: p.catalogGroup || '',
    };
  });
  ok(res, { count: items.length, items });
}

async function v1CreateOrder(req, res) {
  const user = authenticateB2BKey(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const productId = String(body.productId || '').trim();
  const quantity = Math.min(100, Math.max(1, Math.floor(Number(body.quantity)) || 1));
  const idempotencyKey = body.idempotencyKey ? String(body.idempotencyKey).trim().slice(0, 100) : null;
  if (!productId) return badRequest(res, 'productId is required');

  const orders = db.get('orders') || [];
  if (idempotencyKey) {
    const existing = orders.find(o => o.userId === user.id && o.b2bIdempotencyKey === idempotencyKey);
    if (existing) return ok(res, { idempotent: true, order: existing });
  }

  const products = db.get('products') || [];
  const users = db.get('users') || [];
  const pIdx = products.findIndex(p => p.id === productId);
  if (pIdx === -1 || !isPublic(products[pIdx], users)) {
    return notFound(res, 'Product not found or unavailable');
  }
  const product = products[pIdx];
  if ((Number(product.stock) || 0) < quantity) {
    return badRequest(res, `Insufficient stock (available ${Number(product.stock) || 0})`);
  }

  const subtotal = product.price * quantity;
  const feeBreakdown = walletService.computeBuyerFee(subtotal);
  const orderId = db.nextId('orders', 'ORD-');

  const payRes = walletService.payOrderWithWallet(user.id, feeBreakdown.total, orderId);
  if (!payRes.ok) return badRequest(res, payRes.error);

  const order = {
    id: orderId,
    userId: user.id,
    b2bIdempotencyKey: idempotencyKey,
    items: [{
      productId: product.id,
      name: product.nameAr,
      variant: null,
      price: product.price,
      qty: quantity,
      lineTotal: subtotal,
      sellerId: product.sellerId || null,
      sellerName: product.sellerName || '',
    }],
    subtotal: feeBreakdown.subtotal,
    buyerFeePercent: feeBreakdown.buyerFeePercent,
    buyerFee: feeBreakdown.buyerFee,
    total: feeBreakdown.total,
    customer: {
      name: user.name,
      email: user.email,
      phone: user.phone || 'B2B-API',
      whatsapp: '',
      notes: 'B2B API Order',
    },
    paymentMethod: 'wallet',
    paymentProof: { method: 'b2b_api', paidAt: new Date().toISOString() },
    status: 'completed',
    createdAt: new Date().toISOString(),
  };

  orders.push(order);
  db.set('orders', orders);

  products[pIdx].stock = Math.max(0, (Number(products[pIdx].stock) || 0) - quantity);
  db.set('products', products);

  walletService.creditOrderEscrow(order.id);
  marketplaceService.deliverSellerVaultItems(order.id);
  await fulfillWebsiteOrderFromBot(order.id).catch(() => null);

  const refreshed = (db.get('orders') || []).find(o => o.id === order.id) || order;
  created(res, { order: refreshed });
}

module.exports = {
  generateApiKey,
  v1Health,
  v1Me,
  v1Products,
  v1CreateOrder,
};
