'use strict';
// Chargily Pay — Algerian online payment gateway (EDAHABIA / CIB cards).
// Docs used for this integration: https://dev.chargily.com/pay-v2/the-full-guide
// Unlike Flexy/BaridiMob/CCP (manual transfer, customer self-reports, admin verifies),
// this is a real hosted checkout: the customer pays on Chargily's page, and Chargily
// confirms the payment to us server-to-server via a signed webhook — no manual step.
const crypto = require('crypto');
const db = require('../db');
const { ok, badRequest, notFound, forbidden, serverError, readBody, readRawBody } = require('../utils/http');
const { currentUser } = require('../middleware/auth');
const { fulfillWebsiteOrderFromBot } = require('../services/botSupplier');
const walletService = require('../services/walletService');
const marketplaceService = require('../services/marketplaceService');

function baseUrl(settings) {
  return settings.chargilyMode === 'live'
    ? 'https://pay.chargily.net/api/v2'
    : 'https://pay.chargily.net/test/api/v2';
}

// POST /api/orders/:id/chargily-checkout
// Creates a hosted Chargily Checkout for an existing order and returns the URL to redirect to.
async function createCheckout(req, res, params) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const orders = db.get('orders');
  const idx = orders.findIndex(o => o.id === params.id);
  if (idx === -1) return notFound(res, 'الطلب غير موجود / order not found');
  const order = orders[idx];

  // Same lightweight ownership check used by /confirm-payment: full auth OR a matching
  // checkout email, since guest checkout means there's often no logged-in user.
  const user = currentUser(req);
  const isOwner = user && (user.role === 'admin' || order.userId === user.id);
  const emailMatches = body.customerEmail && order.customer.email &&
    body.customerEmail.trim().toLowerCase() === order.customer.email.trim().toLowerCase();
  if (!isOwner && !emailMatches) return forbidden(res, 'لا يمكن إنشاء عملية دفع لهذا الطلب / cannot start payment for this order');

  if (!body.successUrl || !body.failureUrl) {
    return badRequest(res, 'successUrl و failureUrl مطلوبان / successUrl and failureUrl are required');
  }

  const settings = db.get('settings');
  if (!settings.chargilySecretKey) {
    return badRequest(res, 'الدفع عبر Chargily غير مُفعّل بعد من لوحة الإدارة / Chargily is not configured yet');
  }

  let chargilyRes, data;
  try {
    chargilyRes = await fetch(`${baseUrl(settings)}/checkouts`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${settings.chargilySecretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: order.total,
        currency: 'dzd',
        success_url: body.successUrl,
        failure_url: body.failureUrl,
        description: `Order ${order.id}`,
        metadata: { orderId: order.id },
      }),
    });
    data = await chargilyRes.json().catch(() => ({}));
  } catch (e) {
    return serverError(res, 'تعذر الاتصال بخادم Chargily / could not reach Chargily');
  }

  if (!chargilyRes.ok || !data.checkout_url) {
    const msg = data.message || (data.errors && JSON.stringify(data.errors)) || 'فشل إنشاء عملية الدفع / failed to create checkout';
    return badRequest(res, msg);
  }

  orders[idx].chargilyCheckoutId = data.id;
  orders[idx].paymentMethod = 'chargily';
  db.set('orders', orders);

  ok(res, { checkoutUrl: data.checkout_url });
}

// POST /api/webhooks/chargily
// Called by Chargily's servers (not the browser) when a checkout's status changes.
async function webhook(req, res) {
  let raw;
  try { raw = await readRawBody(req); } catch (e) { res.writeHead(400); return res.end(); }

  const signature = req.headers['signature'];
  const settings = db.get('settings');
  const secretKey = settings.chargilySecretKey;

  if (!signature || !secretKey) { res.writeHead(400); return res.end(); }

  const computed = crypto.createHmac('sha256', secretKey).update(raw, 'utf8').digest('hex');
  const sigBuf = Buffer.from(String(signature), 'utf8');
  const compBuf = Buffer.from(computed, 'utf8');
  const validSignature = sigBuf.length === compBuf.length && crypto.timingSafeEqual(sigBuf, compBuf);
  if (!validSignature) { res.writeHead(403); return res.end(); }

  let event;
  try { event = JSON.parse(raw); } catch (e) { res.writeHead(400); return res.end(); }

  const checkoutData = event.data || {};
  const orders = db.get('orders');
  const idx = orders.findIndex(o =>
    o.chargilyCheckoutId === checkoutData.id ||
    (checkoutData.metadata && checkoutData.metadata.orderId === o.id)
  );

  if (idx !== -1) {
    const proof = { ...(orders[idx].paymentProof || {}), chargilyEventType: event.type, chargilyUpdatedAt: new Date().toISOString() };
    if (event.type === 'checkout.paid') {
      orders[idx].status = 'completed';
    } else if (event.type === 'checkout.failed') {
      orders[idx].status = 'cancelled';
    } else if (event.type === 'checkout.canceled') {
      orders[idx].status = 'cancelled';
    }
    orders[idx].paymentProof = proof;
    db.set('orders', orders);
    if (event.type === 'checkout.paid') {
      walletService.creditOrderEscrow(orders[idx].id);
      marketplaceService.deliverSellerVaultItems(orders[idx].id);
      await fulfillWebsiteOrderFromBot(orders[idx].id).catch(() => null);
    }
  }
  // Always 200 once the signature is valid, per Chargily's docs, even if we didn't
  // recognize the order (e.g. a retried/duplicate webhook) — avoids needless retries.
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ received: true }));
}

module.exports = { createCheckout, webhook };
