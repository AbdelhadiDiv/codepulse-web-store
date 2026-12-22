'use strict';
const crypto = require('crypto');
const db = require('../db');
const { ok, badRequest, notFound, forbidden, readBody } = require('../utils/http');
const { requireAuth } = require('../middleware/auth');
const walletService = require('../services/walletService');
const marketplaceService = require('../services/marketplaceService');
const { fulfillWebsiteOrderFromBot } = require('../services/botSupplier');

function gsmpayConfig() {
  return {
    apiKey: (process.env.GSMPAY_API_KEY || '').trim(),
    apiSecret: (process.env.GSMPAY_API_SECRET || '').trim(),
    apiBase: (process.env.GSMPAY_API_BASE || 'https://app.gsmpay.io/api').replace(/\/+$/, ''),
    createPath: (process.env.GSMPAY_CREATE_PATH || '/payment/create').trim(),
  };
}

function getUsdAmount(order) {
  const settings = db.get('settings') || {};
  const rate = Number(settings.botUsdToDzdRate || settings.usdToDzdRate || 250) || 250;
  // Orders store total in DZD; convert cleanly to USD for GSM PAY
  return Math.max(0.1, Number(((Number(order.total) || 0) / rate).toFixed(2)));
}

async function createCheckout(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;

  const orders = db.get('orders');
  const idx = orders.findIndex(o => o.id === params.id);
  if (idx === -1) return notFound(res, 'الطلب غير موجود / Order not found');
  const order = orders[idx];

  if (user.role !== 'admin' && order.userId !== user.id) {
    return forbidden(res, 'لا تملك صلاحية الدفع لهذا الطلب / Forbidden');
  }
  if (order.status === 'completed') {
    return ok(res, { order, alreadyCompleted: true });
  }

  const cfg = gsmpayConfig();
  if (!cfg.apiKey || !cfg.apiSecret) {
    return badRequest(
      res,
      'بوابة GSM PAY غير مضبوطة على الخادم بعد: أضف GSMPAY_API_KEY و GSMPAY_API_SECRET في متغيرات البيئة على Render / GSM PAY credentials not configured'
    );
  }

  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers.host || 'localhost:4000');
  const baseUrl = `${proto}://${host}`;
  const amountUsd = getUsdAmount(order);

  const payload = {
    amount: amountUsd,
    currency: 'USD',
    order_id: order.id,
    customer_email: (order.customer && order.customer.email) || user.email || '',
    customer_name: (order.customer && order.customer.name) || user.name || 'Customer',
    return_url: `${baseUrl}/#/order-success/${encodeURIComponent(order.id)}`,
    cancel_url: `${baseUrl}/#/order-failed/${encodeURIComponent(order.id)}`,
    callback_url: `${baseUrl}/api/webhooks/gsmpay`,
  };

  const rawPayload = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', cfg.apiSecret).update(rawPayload).digest('hex');

  try {
    const resp = await fetch(`${cfg.apiBase}${cfg.createPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': cfg.apiKey,
        'X-API-SECRET': cfg.apiSecret,
        'X-Signature': signature,
      },
      body: rawPayload,
    });
    const json = await resp.json().catch(() => ({}));
    const checkoutUrl =
      json.payment_url ||
      json.checkout_url ||
      json.url ||
      (json.data && (json.data.payment_url || json.data.checkout_url || json.data.url)) ||
      '';

    if (!resp.ok || !checkoutUrl) {
      return badRequest(
        res,
        json.message || json.error || `تعذر إنشاء فاتورة GSM PAY (HTTP ${resp.status})`
      );
    }

    orders[idx].paymentMethod = 'gsmpay';
    orders[idx].paymentProof = {
      method: 'gsmpay',
      providerOrderId: String(json.transaction_id || json.invoice_id || (json.data && json.data.id) || ''),
      checkoutUrl,
      amountUsd,
      createdAt: new Date().toISOString(),
    };
    db.set('orders', orders);

    ok(res, { checkoutUrl, amountUsd, order: orders[idx] });
  } catch (e) {
    badRequest(res, `تعذر الاتصال ببوابة GSM PAY: ${e.message}`);
  }
}

async function webhook(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const cfg = gsmpayConfig();
  const sigHeader = String(req.headers['x-signature'] || req.headers['x-gsmpay-signature'] || '').trim();
  if (cfg.apiSecret && sigHeader) {
    const expected = crypto.createHmac('sha256', cfg.apiSecret).update(JSON.stringify(body)).digest('hex');
    if (sigHeader.toLowerCase() !== expected.toLowerCase()) {
      return forbidden(res, 'Invalid GSM PAY webhook signature');
    }
  }

  const orderId = String(body.order_id || body.orderId || (body.data && body.data.order_id) || '').trim();
  const status = String(body.status || (body.data && body.data.status) || '').toLowerCase();
  if (!orderId) return badRequest(res, 'order_id required');

  const orders = db.get('orders');
  const idx = orders.findIndex(o => o.id === orderId);
  if (idx === -1) return notFound(res, 'Order not found');

  if (['paid', 'completed', 'success', 'confirmed'].includes(status)) {
    if (orders[idx].status !== 'completed') {
      orders[idx].status = 'completed';
      orders[idx].paymentProof = {
        ...(orders[idx].paymentProof || {}),
        method: 'gsmpay',
        autoVerified: true,
        txRef: String(body.transaction_id || body.txid || orders[idx].id),
        paidAt: new Date().toISOString(),
      };
      db.set('orders', orders);
      walletService.creditOrderEscrow(orders[idx].id);
      marketplaceService.deliverSellerVaultItems(orders[idx].id);
      await fulfillWebsiteOrderFromBot(orders[idx].id).catch(() => null);
    }
  }
  ok(res, { received: true });
}

module.exports = { createCheckout, webhook };
