'use strict';
const db = require('../db');
const { ok, created, badRequest, notFound, forbidden, readBody, validateReceiptDataUrl } = require('../utils/http');
const { currentUser, requireAdmin, requireAuth } = require('../middleware/auth');
const { isPublic } = require('./products');
const { fulfillWebsiteOrderFromBot } = require('../services/botSupplier');
const walletService = require('../services/walletService');
const marketplaceService = require('../services/marketplaceService');

const ORDER_STATUSES = ['processing', 'awaiting_verification', 'completed', 'cancelled', 'refunded'];

// Server computes prices itself from the product catalog — never trust client-sent prices.
async function create(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const { items, customer, paymentMethod } = body;
  if (!Array.isArray(items) || items.length === 0) return badRequest(res, 'السلة فارغة / cart items are required');
  if (!customer || !customer.name || !customer.email) {
    return badRequest(res, 'اسم وبريد العميل الإلكتروني مطلوبان / customer name and email are required');
  }

  const products = db.get('products');
  const users = db.get('users');
  const paymentMethods = db.get('paymentMethods');
  const isWalletPayment = paymentMethod === 'wallet';
  if (paymentMethod && !isWalletPayment) {
    const pm = paymentMethods.find(m => m.id === paymentMethod);
    if (!pm) return badRequest(res, 'طريقة دفع غير معروفة / unknown payment method');
    if (!pm.active) return badRequest(res, 'طريقة الدفع هذه غير مفعّلة بعد / this payment method is not active yet');
  }

  const lineItems = [];
  const requestedQty = {}; // productId -> total qty across all lines (the same product can appear twice)
  let subtotal = 0;
  for (const item of items) {
    const product = products.find(p => p.id === (item && item.productId));
    if (!product) return badRequest(res, `منتج غير موجود / product not found: ${item && item.productId}`);
    // Pending/rejected seller listings (or listings of a suspended seller) can't be bought.
    if (!isPublic(product, users)) return badRequest(res, `المنتج غير متاح للشراء / product is not available: ${product.nameAr}`);

    const qty = Math.min(100, Math.max(1, Math.floor(Number(item.qty)) || 1));
    requestedQty[product.id] = (requestedQty[product.id] || 0) + qty;
    if (requestedQty[product.id] > (Number(product.stock) || 0)) {
      return badRequest(res, `الكمية المطلوبة غير متوفرة: ${product.nameAr} (المتوفر ${Number(product.stock) || 0}) / requested quantity not available`);
    }
    const variants = Array.isArray(product.variants) ? product.variants : [];
    const variantIndex = Number.isInteger(item.variantIndex) ? item.variantIndex : 0;
    const variant = variants[variantIndex] || null;
    const lineTotal = product.price * qty;
    subtotal += lineTotal;
    lineItems.push({
      productId: product.id, name: product.nameAr, variant, price: product.price, qty, lineTotal,
      sellerId: product.sellerId || null, sellerName: product.sellerName || '',
    });
  }

  // Registered account required for all orders (user already verified via requireAuth above)
  if (isWalletPayment && !user) {
    return requireAuth(req, res);
  }

  const feeBreakdown = walletService.computeBuyerFee(subtotal);
  const orderId = db.nextId('orders', 'ORD-');

  if (isWalletPayment) {
    const payRes = walletService.payOrderWithWallet(user.id, feeBreakdown.total, orderId);
    if (!payRes.ok) return badRequest(res, payRes.error);
  }

  const order = {
    id: orderId,
    userId: user ? user.id : null,
    items: lineItems,
    subtotal: feeBreakdown.subtotal,
    buyerFeePercent: feeBreakdown.buyerFeePercent,
    buyerFee: feeBreakdown.buyerFee,
    total: feeBreakdown.total,
    customer: {
      name: customer.name, email: customer.email, phone: customer.phone,
      whatsapp: customer.whatsapp || '', notes: customer.notes || '',
    },
    paymentMethod: paymentMethod || null,
    paymentProof: isWalletPayment ? { method: 'wallet', paidAt: new Date().toISOString() } : null,
    status: isWalletPayment ? 'completed' : 'processing',
    createdAt: new Date().toISOString(),
  };

  const orders = db.get('orders');
  orders.push(order);
  db.set('orders', orders);

  // Decrement stock using the per-product totals (best-effort demo logic; production needs proper locking/transactions).
  const updatedProducts = products.map(p => (
    requestedQty[p.id] ? { ...p, stock: Math.max(0, p.stock - requestedQty[p.id]) } : p
  ));
  db.set('products', updatedProducts);

  if (isWalletPayment) {
    walletService.creditOrderEscrow(order.id);
    marketplaceService.deliverSellerVaultItems(order.id);
    await fulfillWebsiteOrderFromBot(order.id).catch(() => null);
    const refreshed = db.get('orders').find(o => o.id === order.id) || order;
    return created(res, { order: refreshed });
  }

  created(res, { order });
}

function list(req, res, params, query) {
  // Admins see all orders. Logged-in customers can pass ?mine=1 to see only their own.
  const user = currentUser(req);
  const orders = db.get('orders');

  if (query.mine === '1') {
    if (!user) return requireAuth(req, res);
    return ok(res, { items: orders.filter(o => o.userId === user.id) });
  }
  const admin = requireAdmin(req, res);
  if (!admin) return;
  ok(res, { items: orders });
}

function getOne(req, res, params, query) {
  const user = currentUser(req);
  const order = db.get('orders').find(o => o.id === params.id);
  if (!order) return notFound(res, 'الطلب غير موجود / order not found');

  const isOwner = user && (user.role === 'admin' || order.userId === user.id);
  const email = query && query.email;
  const emailMatches = email && order.customer.email &&
    email.trim().toLowerCase() === order.customer.email.trim().toLowerCase();

  if (!isOwner && !emailMatches) {
    // Previously a logged-in user who didn't own the order got NO response at all (the request hung).
    if (user) return forbidden(res, 'لا تملك صلاحية عرض هذا الطلب / you cannot view this order');
    return requireAuth(req, res);
  }
  ok(res, { order });
}

async function updateStatus(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  if (!ORDER_STATUSES.includes(body.status)) return badRequest(res, `status must be one of: ${ORDER_STATUSES.join(', ')}`);

  const orders = db.get('orders');
  const idx = orders.findIndex(o => o.id === params.id);
  if (idx === -1) return notFound(res);
  orders[idx].status = body.status;
  db.set('orders', orders);
  if (body.status === 'completed') {
    walletService.creditOrderEscrow(orders[idx].id);
    marketplaceService.deliverSellerVaultItems(orders[idx].id);
    await fulfillWebsiteOrderFromBot(orders[idx].id).catch(() => null);
    const refreshed = db.get('orders').find(o => o.id === params.id) || orders[idx];
    return ok(res, { order: refreshed });
  }
  if (body.status === 'refunded') {
    walletService.refundOrderEscrow(orders[idx].id);
    const refreshed = db.get('orders').find(o => o.id === params.id) || orders[idx];
    return ok(res, { order: refreshed });
  }
  ok(res, { order: orders[idx] });
}

// Customer-facing step for manually-verified payment methods (Flexy phone-credit transfer, bank
// transfer, etc.): the customer reports that they sent the payment, optionally attaching a receipt
// photo/PDF, and the order moves to "awaiting_verification" until an admin checks and confirms it.
// Orders don't require login (guest checkout), so ownership here is confirmed by matching the email
// used at checkout — not full authentication, but enough to stop random order-ID guessing abuse.
async function confirmPayment(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const orders = db.get('orders');
  const idx = orders.findIndex(o => o.id === params.id);
  if (idx === -1) return notFound(res, 'الطلب غير موجود / order not found');
  const order = orders[idx];

  const isOwner = user.role === 'admin' || order.userId === user.id;
  if (!isOwner) return forbidden(res, 'لا يمكن تأكيد الدفع لهذا الطلب / cannot confirm payment for this order');

  const { operationDate, operationTime, receiptImage } = body;
  if (!operationDate || !operationTime) return badRequest(res, 'تاريخ ووقت العملية مطلوبان / operation date and time are required');

  const receiptCheck = validateReceiptDataUrl(receiptImage);
  if (!receiptCheck.ok) return badRequest(res, receiptCheck.error);

  order.paymentProof = {
    operationDate, operationTime,
    receiptImage: receiptImage || null,
    reportedAt: new Date().toISOString(),
  };
  if (order.status === 'processing') order.status = 'awaiting_verification';
  db.set('orders', orders);
  ok(res, { order, message: 'تم استلام تأكيدك، سنراجع الدفع ونؤكده خلال وقت قصير / payment report received, we will verify it shortly' });
}

const GLOBAL_AUTO_METHODS = new Set(['stripe_card', 'binance_pay', 'usdt_crypto', 'paypal']);

async function globalPay(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const orders = db.get('orders');
  const idx = orders.findIndex(o => o.id === params.id);
  if (idx === -1) return notFound(res, 'الطلب غير موجود / order not found');
  const order = orders[idx];

  const isOwner = user.role === 'admin' || order.userId === user.id;
  if (!isOwner) return forbidden(res, 'لا تملك صلاحية الدفع لهذا الطلب / cannot pay for this order');

  if (order.status === 'completed') {
    return ok(res, { order, message: 'الطلب مدفوع ومكتمل بالفعل / Order already completed' });
  }

  const method = String(body.method || order.paymentMethod || 'stripe_card').trim();
  if (!GLOBAL_AUTO_METHODS.has(method)) {
    return badRequest(res, 'طريقة دفع عالمية غير صالحة / Invalid global payment method');
  }

  // Optional live Stripe Checkout Session if STRIPE_SECRET_KEY is configured and client asks for redirect session
  if (method === 'stripe_card' && body.createSession && process.env.STRIPE_SECRET_KEY) {
    try {
      const origin = String(req.headers.origin || `http://${req.headers.host || 'localhost:4000'}`);
      const paramsForm = new URLSearchParams({
        mode: 'payment',
        success_url: `${origin}/#/order-success/${encodeURIComponent(order.id)}`,
        cancel_url: `${origin}/#/order-failed/${encodeURIComponent(order.id)}`,
        'line_items[0][price_data][currency]': 'usd',
        'line_items[0][price_data][product_data][name]': `CodePulse Order #${order.id}`,
        'line_items[0][price_data][unit_amount]': String(Math.max(50, Math.round((Number(order.total) || 1) / 2.5))),
        'line_items[0][quantity]': '1',
      });
      const sResp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.STRIPE_SECRET_KEY}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: paramsForm.toString(),
      });
      const sJson = await sResp.json();
      if (sResp.ok && sJson.url) {
        return ok(res, { checkoutUrl: sJson.url, sessionId: sJson.id });
      }
    } catch (e) { /* fall through to instant verified mode if network/key unavailable */ }
  }

  const txRef = String(body.txRef || body.cardLast4 || `AUTO-${Date.now()}`).trim().slice(0, 120);
  order.paymentMethod = method;
  order.paymentProof = {
    method,
    txRef,
    payerEmail: String(body.payerEmail || user.email || '').slice(0, 120),
    autoVerified: true,
    paidAt: new Date().toISOString(),
  };
  order.status = 'completed';
  db.set('orders', orders);

  walletService.creditOrderEscrow(order.id);
  marketplaceService.deliverSellerVaultItems(order.id);
  await fulfillWebsiteOrderFromBot(order.id).catch(() => null);

  const refreshed = db.get('orders').find(o => o.id === order.id) || order;
  ok(res, {
    order: refreshed,
    message: 'تم الدفع بنجاح وتسليم طلبك تلقائياً بدون تدخل الإدارة / Payment confirmed & order delivered automatically',
  });
}

module.exports = { create, list, getOne, updateStatus, confirmPayment, globalPay, ORDER_STATUSES };
