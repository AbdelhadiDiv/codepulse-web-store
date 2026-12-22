'use strict';
const db = require('../db');

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function getBotConfig() {
  const settings = db.get('settings') || {};
  const baseUrl = normalizeBaseUrl(settings.botApiUrl);
  const apiKey = String(settings.botApiKey || '').trim();
  const usdToDzdRate = Number(settings.botUsdToDzdRate) > 0 ? Number(settings.botUsdToDzdRate) : 250;
  const marginPercent = Number(settings.botMarginPercent) >= 0 ? Number(settings.botMarginPercent) : 20;
  return { baseUrl, apiKey, usdToDzdRate, marginPercent };
}

async function botFetch(path, options = {}) {
  const { baseUrl, apiKey } = getBotConfig();
  if (!baseUrl || !apiKey) {
    const err = new Error('Bot Reseller API is not configured in settings');
    err.statusCode = 400;
    throw err;
  }
  if (/^https?:\/\/(t\.me|telegram\.me)\//i.test(baseUrl)) {
    const err = new Error('رابط t.me هو رابط تيليغرام وليس رابط خادم البوت — أدخل رابط الخادم من تبويب Inbound في FadeHost / Bot API URL must be the bot HTTP/HTTPS server URL, not a t.me link');
    err.statusCode = 400;
    throw err;
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Bot API request failed (${res.status})`);
    err.statusCode = res.status;
    throw err;
  }
  return data;
}

async function getBotSupplierStatus() {
  const [meData, catalogData] = await Promise.all([
    botFetch('/api/v1/me'),
    botFetch('/api/v1/products'),
  ]);
  return {
    connected: true,
    reseller: meData.reseller,
    botProductsCount: catalogData.count || 0,
  };
}

function pickStoreCategoryId(botCategoryName, categories) {
  const fallback = categories[0] ? categories[0].id : 'subs';
  const name = String(botCategoryName || '').toLowerCase();
  const exact = categories.find(c =>
    String(c.id).toLowerCase() === name ||
    String(c.en || '').toLowerCase() === name ||
    String(c.ar || '').toLowerCase() === name
  );
  if (exact) return exact.id;
  if (name.includes('game')) return categories.find(c => c.id === 'games')?.id || fallback;
  if (name.includes('gift')) return categories.find(c => c.id === 'gifts')?.id || fallback;
  if (name.includes('soft') || name.includes('api')) return categories.find(c => c.id === 'software')?.id || fallback;
  return categories.find(c => c.id === 'subs')?.id || fallback;
}

async function syncBotProductsToStore() {
  const { usdToDzdRate, marginPercent } = getBotConfig();
  const catalogData = await botFetch('/api/v1/products');
  const botItems = Array.isArray(catalogData.items) ? catalogData.items : [];

  const products = db.get('products') || [];
  const categories = db.get('categories') || [];

  let createdCount = 0;
  let updatedCount = 0;

  for (const item of botItems) {
    const usdCost = Number(item.yourPriceCents) / 100;
    const dzdPrice = Math.max(10, Math.round(usdCost * usdToDzdRate * (1 + marginPercent / 100)));
    const stock = item.inStock
      ? (item.availableStock === null || item.availableStock === undefined ? 999 : Number(item.availableStock))
      : 0;

    const existingIdx = products.findIndex(p => Number(p.botProductId) === Number(item.id));
    if (existingIdx !== -1) {
      products[existingIdx] = {
        ...products[existingIdx],
        nameAr: item.name,
        nameFr: item.name,
        nameEn: item.name,
        descAr: item.description || products[existingIdx].descAr || '',
        descFr: item.description || products[existingIdx].descFr || '',
        descEn: item.description || products[existingIdx].descEn || '',
        price: dzdPrice,
        stock,
        botProductId: Number(item.id),
        botDeliveryType: item.deliveryType,
      };
      updatedCount++;
    } else {
      const placeholderImg = `https://placehold.co/500x500/111111/FFFFFF?text=${encodeURIComponent(String(item.name || 'Product').slice(0, 14))}`;
      products.push({
        id: db.nextId('products', 'p'),
        cat: pickStoreCategoryId(item.category?.name, categories),
        nameAr: item.name,
        nameFr: item.name,
        nameEn: item.name,
        price: dzdPrice,
        oldPrice: null,
        rating: 5,
        reviews: 0,
        stock,
        img: placeholderImg,
        best: false,
        offer: false,
        descAr: item.description || '',
        descFr: item.description || '',
        descEn: item.description || '',
        variants: [],
        sellerId: null,
        sellerName: '',
        status: 'approved',
        botProductId: Number(item.id),
        botDeliveryType: item.deliveryType,
      });
      createdCount++;
    }
  }

  const activeBotIds = new Set(botItems.map(i => Number(i.id)));
  for (let i = 0; i < products.length; i++) {
    if (products[i].botProductId && !activeBotIds.has(Number(products[i].botProductId))) {
      products[i] = { ...products[i], stock: 0 };
    }
  }

  db.set('products', products);
  return {
    syncedCount: botItems.length,
    createdCount,
    updatedCount,
  };
}

async function fulfillWebsiteOrderFromBot(orderId) {
  const orders = db.get('orders') || [];
  const idx = orders.findIndex(o => o.id === orderId);
  if (idx === -1) return { fulfilled: false, reason: 'order_not_found' };

  const order = orders[idx];
  if (order.status !== 'completed') return { fulfilled: false, reason: 'not_completed' };
  if (order.botFulfilledAt) return { fulfilled: true, alreadyFulfilled: true, order };

  const products = db.get('products') || [];
  const botLines = (order.items || [])
    .map(item => {
      const product = products.find(p => p.id === item.productId);
      return product && product.botProductId
        ? { item, botProductId: Number(product.botProductId) }
        : null;
    })
    .filter(Boolean);

  if (botLines.length === 0) {
    return { fulfilled: false, reason: 'no_bot_items' };
  }

  const { baseUrl, apiKey } = getBotConfig();
  if (!baseUrl || !apiKey) {
    orders[idx].botFulfillmentError = 'Bot Reseller API is not configured';
    db.set('orders', orders);
    return { fulfilled: false, reason: 'not_configured' };
  }

  const deliveredItems = Array.isArray(order.deliveredItems) ? [...order.deliveredItems] : [];
  const botOrderNumbers = Array.isArray(order.botOrderNumbers) ? [...order.botOrderNumbers] : [];

  try {
    for (const line of botLines) {
      const idempotencyKey = `site-${order.id}-${line.botProductId}`;
      if (botOrderNumbers.some(b => b.idempotencyKey === idempotencyKey)) continue;

      const apiRes = await botFetch('/api/v1/orders', {
        method: 'POST',
        body: {
          productId: line.botProductId,
          quantity: line.item.qty,
          idempotencyKey,
        },
      });

      const botOrder = apiRes.order || {};
      botOrderNumbers.push({
        idempotencyKey,
        orderNumber: botOrder.orderNumber || null,
      });

      if (Array.isArray(botOrder.credentials)) {
        for (const cred of botOrder.credentials) {
          deliveredItems.push({
            type: 'ACCOUNT',
            productName: cred.productName || line.item.name,
            email: cred.email,
            password: cred.password,
            extraInfo: cred.extraInfo || null,
          });
        }
      }

      if (Array.isArray(botOrder.downloads)) {
        for (const dl of botOrder.downloads) {
          deliveredItems.push({
            type: 'FILE',
            productName: dl.productName || line.item.name,
            downloadToken: dl.token,
            expiresAt: dl.expiresAt,
          });
        }
      }
    }

    orders[idx].deliveredItems = deliveredItems;
    orders[idx].botOrderNumbers = botOrderNumbers;
    orders[idx].botFulfilledAt = new Date().toISOString();
    orders[idx].botFulfillmentError = null;
    db.set('orders', orders);

    return { fulfilled: true, order: orders[idx] };
  } catch (err) {
    orders[idx].deliveredItems = deliveredItems;
    orders[idx].botOrderNumbers = botOrderNumbers;
    orders[idx].botFulfillmentError = err.message;
    db.set('orders', orders);
    return { fulfilled: false, error: err.message, order: orders[idx] };
  }
}

module.exports = {
  getBotSupplierStatus,
  syncBotProductsToStore,
  fulfillWebsiteOrderFromBot,
};
