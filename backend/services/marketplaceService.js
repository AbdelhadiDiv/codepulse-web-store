'use strict';
const db = require('../db');
const walletService = require('./walletService');

function parseVaultLines(rawLines) {
  const lines = String(rawLines || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const parsed = [];
  for (const line of lines) {
    let main = line;
    let extraInfo = '';
    const pipeIdx = line.indexOf('|');
    if (pipeIdx !== -1) {
      main = line.slice(0, pipeIdx).trim();
      extraInfo = line.slice(pipeIdx + 1).trim();
    }
    const colonIdx = main.indexOf(':');
    if (colonIdx > 0 && colonIdx < main.length - 1 && !main.startsWith('http')) {
      parsed.push({
        type: 'ACCOUNT',
        email: main.slice(0, colonIdx).trim(),
        password: main.slice(colonIdx + 1).trim(),
        extraInfo,
      });
    } else {
      parsed.push({
        type: 'KEY',
        email: '',
        password: main,
        extraInfo,
      });
    }
  }
  return parsed;
}

function addProductVaultItems(sellerId, productId, body) {
  const products = db.get('products') || [];
  const pIdx = products.findIndex(p => p.id === productId && p.sellerId === sellerId);
  if (pIdx === -1) return { ok: false, error: 'المنتج غير موجود / product not found' };

  const entries = Array.isArray(body.items)
    ? body.items.map(it => ({
        type: it.email ? 'ACCOUNT' : 'KEY',
        email: String(it.email || '').trim(),
        password: String(it.password || it.code || '').trim(),
        extraInfo: String(it.extraInfo || '').trim(),
      })).filter(it => it.password || it.email)
    : parseVaultLines(body.lines);

  if (!entries.length) {
    return { ok: false, error: 'أدخل حساباً أو كوداً واحداً على الأقل (سطر لكل منتج) / enter at least one credential or key line' };
  }
  if (entries.length > 500) {
    return { ok: false, error: 'الحد الأقصى 500 عنصر في الدفعة / max 500 items per batch' };
  }

  const vault = db.get('sellerVault') || [];
  const now = new Date().toISOString();
  for (const item of entries) {
    vault.push({
      id: db.nextId('sellerVault', 'VLT-'),
      productId,
      sellerId,
      type: item.type,
      email: item.email,
      password: item.password,
      extraInfo: item.extraInfo || null,
      used: false,
      orderId: null,
      addedAt: now,
      usedAt: null,
    });
  }
  db.set('sellerVault', vault);

  const availableCount = vault.filter(v => v.productId === productId && !v.used).length;
  products[pIdx].stock = availableCount;
  products[pIdx].instantDelivery = availableCount > 0;
  db.set('products', products);

  return { ok: true, addedCount: entries.length, availableCount, product: products[pIdx] };
}

function getProductVaultSummary(sellerId, productId) {
  const products = db.get('products') || [];
  const product = products.find(p => p.id === productId && p.sellerId === sellerId);
  if (!product) return null;
  const rows = (db.get('sellerVault') || []).filter(v => v.productId === productId);
  const available = rows.filter(v => !v.used);
  const used = rows.filter(v => v.used);
  return {
    productId,
    availableCount: available.length,
    usedCount: used.length,
    preview: available.slice(0, 20).map(v => ({
      id: v.id,
      email: v.email || '—',
      masked: v.password ? `${v.password.slice(0, 2)}***` : '—',
      addedAt: v.addedAt,
    })),
  };
}

function deliverSellerVaultItems(orderId) {
  const orders = db.get('orders') || [];
  const oIdx = orders.findIndex(o => o.id === orderId);
  if (oIdx === -1) return { delivered: 0 };
  const order = orders[oIdx];
  if (order.status !== 'completed' || order.sellerVaultDeliveredAt) return { delivered: 0 };

  const vault = db.get('sellerVault') || [];
  const products = db.get('products') || [];
  const deliveredItems = Array.isArray(order.deliveredItems) ? [...order.deliveredItems] : [];
  const now = new Date().toISOString();
  let deliveredCount = 0;
  let productsChanged = false;

  for (const li of (order.items || [])) {
    if (!li.sellerId) continue;
    const pIdx = products.findIndex(p => p.id === li.productId);
    const availableForProduct = vault.filter(v => v.productId === li.productId && !v.used);
    if (!availableForProduct.length) continue;

    const toTake = availableForProduct.slice(0, Math.max(1, Number(li.qty) || 1));
    for (const v of toTake) {
      v.used = true;
      v.orderId = order.id;
      v.usedAt = now;
      deliveredItems.push({
        type: 'ACCOUNT',
        productName: li.name,
        email: v.email || v.password,
        password: v.email ? v.password : '',
        extraInfo: v.extraInfo || (v.email ? null : 'Key / Code'),
      });
      deliveredCount++;
    }

    if (pIdx !== -1 && products[pIdx].instantDelivery) {
      const remaining = vault.filter(v => v.productId === li.productId && !v.used).length;
      products[pIdx].stock = remaining;
      productsChanged = true;
    }
  }

  if (deliveredCount > 0) {
    orders[oIdx].deliveredItems = deliveredItems;
    db.set('sellerVault', vault);
    if (productsChanged) db.set('products', products);
  }
  orders[oIdx].sellerVaultDeliveredAt = now;
  db.set('orders', orders);
  return { delivered: deliveredCount };
}

function getPublicSellerStore(sellerId) {
  const users = db.get('users') || [];
  const seller = users.find(u => u.id === sellerId && u.role === 'seller' && u.seller && u.seller.status === 'approved');
  if (!seller) return null;

  const products = (db.get('products') || []).filter(p =>
    p.sellerId === sellerId && (p.status || 'approved') === 'approved'
  );
  const orders = db.get('orders') || [];
  const completedOrders = orders.filter(o =>
    o.status === 'completed' && (o.items || []).some(li => li.sellerId === sellerId)
  ).length;

  const ratedProducts = products.filter(p => (Number(p.reviews) || 0) > 0);
  const reviewsCount = ratedProducts.reduce((s, p) => s + (Number(p.reviews) || 0), 0);
  const rating = reviewsCount > 0
    ? Number((ratedProducts.reduce((s, p) => s + (Number(p.rating) || 0) * (Number(p.reviews) || 0), 0) / reviewsCount).toFixed(1))
    : 5.0;

  return {
    seller: {
      id: seller.id,
      storeName: seller.seller.storeName,
      description: seller.seller.description || '',
      verified: !!seller.seller.verified,
      joinedAt: seller.createdAt,
      completedOrders,
      rating,
      reviewsCount,
      productsCount: products.length,
    },
    products: products.map(p => ({ ...p, sellerVerified: !!seller.seller.verified })),
  };
}

function canAccessOrderChat(user, order) {
  if (!user || !order) return false;
  if (user.role === 'admin') return true;
  if (order.userId && order.userId === user.id) return true;
  return (order.items || []).some(li => li.sellerId === user.id);
}

function listOrderMessages(user, orderId) {
  const orders = db.get('orders') || [];
  const order = orders.find(o => o.id === orderId);
  if (!order) return { ok: false, status: 404, error: 'الطلب غير موجود / order not found' };
  if (!canAccessOrderChat(user, order)) return { ok: false, status: 403, error: 'غير مصرح / forbidden' };

  const messages = (db.get('orderMessages') || []).filter(m => m.orderId === orderId);
  return { ok: true, order, messages };
}

function postOrderMessage(user, orderId, rawText) {
  const orders = db.get('orders') || [];
  const order = orders.find(o => o.id === orderId);
  if (!order) return { ok: false, status: 404, error: 'الطلب غير موجود / order not found' };
  if (!canAccessOrderChat(user, order)) return { ok: false, status: 403, error: 'غير مصرح / forbidden' };

  const text = String(rawText || '').trim().slice(0, 1000);
  if (!text) return { ok: false, status: 400, error: 'نص الرسالة مطلوب / message text is required' };

  const senderRole = user.role === 'admin'
    ? 'admin'
    : (order.userId === user.id ? 'buyer' : 'seller');
  const senderName = senderRole === 'seller' && user.seller ? user.seller.storeName : user.name;

  const list = db.get('orderMessages') || [];
  const msg = {
    id: db.nextId('orderMessages', 'MSG-'),
    orderId,
    senderId: user.id,
    senderName,
    senderRole,
    text,
    createdAt: new Date().toISOString(),
  };
  list.push(msg);
  db.set('orderMessages', list);
  return { ok: true, message: msg };
}

function openOrderDispute(user, orderId, rawReason) {
  const orders = db.get('orders') || [];
  const idx = orders.findIndex(o => o.id === orderId);
  if (idx === -1) return { ok: false, status: 404, error: 'الطلب غير موجود / order not found' };
  const order = orders[idx];
  if (user.role !== 'admin' && order.userId !== user.id) {
    return { ok: false, status: 403, error: 'لا تملك صلاحية فتح نزاع لهذا الطلب / forbidden' };
  }
  if (order.status !== 'completed') {
    return { ok: false, status: 400, error: 'يمكن فتح النزاع على الطلبات المكتملة فقط / dispute only applies to completed orders' };
  }
  if (order.dispute && order.dispute.status === 'open') {
    return { ok: false, status: 400, error: 'يوجد نزاع مفتوح بالفعل على هذا الطلب / dispute already open' };
  }
  const reason = String(rawReason || '').trim().slice(0, 500);
  if (reason.length < 5) {
    return { ok: false, status: 400, error: 'اشرح سبب النزاع (5 أحرف على الأقل) / provide a dispute reason' };
  }

  const now = new Date().toISOString();
  orders[idx].dispute = {
    status: 'open',
    reason,
    openedBy: user.id,
    openedAt: now,
    resolvedAt: null,
    resolution: null,
    note: '',
  };
  db.set('orders', orders);

  // Freeze any held escrow entries for this order so funds do not auto-release during dispute
  const escrows = db.get('escrowEntries') || [];
  let changed = false;
  for (const e of escrows) {
    if (e.orderId === orderId && e.status === 'held') {
      e.frozen = true;
      changed = true;
    }
  }
  if (changed) db.set('escrowEntries', escrows);

  const msgs = db.get('orderMessages') || [];
  msgs.push({
    id: db.nextId('orderMessages', 'MSG-'),
    orderId,
    senderId: user.id,
    senderName: user.name,
    senderRole: 'system',
    text: `Dispute opened: ${reason}`,
    createdAt: now,
  });
  db.set('orderMessages', msgs);

  return { ok: true, order: orders[idx] };
}

function resolveOrderDispute(adminUser, orderId, resolution, note) {
  if (!['refund_buyer', 'release_seller'].includes(resolution)) {
    return { ok: false, status: 400, error: 'resolution must be refund_buyer or release_seller' };
  }
  const orders = db.get('orders') || [];
  const idx = orders.findIndex(o => o.id === orderId);
  if (idx === -1) return { ok: false, status: 404, error: 'الطلب غير موجود / order not found' };
  if (!orders[idx].dispute || orders[idx].dispute.status !== 'open') {
    return { ok: false, status: 400, error: 'لا يوجد نزاع مفتوح على هذا الطلب / no open dispute on this order' };
  }

  const now = new Date().toISOString();
  orders[idx].dispute.status = resolution === 'refund_buyer' ? 'resolved_refund' : 'resolved_release';
  orders[idx].dispute.resolution = resolution;
  orders[idx].dispute.resolvedAt = now;
  orders[idx].dispute.resolvedBy = adminUser.id;
  orders[idx].dispute.note = String(note || '').slice(0, 300);

  if (resolution === 'refund_buyer') {
    orders[idx].status = 'refunded';
    db.set('orders', orders);
    walletService.refundOrderEscrow(orderId);
  } else {
    db.set('orders', orders);
    walletService.releaseEscrowsForOrder(orderId, 'Admin resolved dispute for seller', true);
  }

  const msgs = db.get('orderMessages') || [];
  msgs.push({
    id: db.nextId('orderMessages', 'MSG-'),
    orderId,
    senderId: adminUser.id,
    senderName: 'Admin',
    senderRole: 'system',
    text: `Dispute resolved (${resolution})${note ? ': ' + note : ''}`,
    createdAt: now,
  });
  db.set('orderMessages', msgs);

  const updatedOrder = (db.get('orders') || []).find(o => o.id === orderId) || orders[idx];
  return { ok: true, order: updatedOrder };
}

function rateOrder(user, orderId, body) {
  const orders = db.get('orders') || [];
  const idx = orders.findIndex(o => o.id === orderId);
  if (idx === -1) return { ok: false, status: 404, error: 'الطلب غير موجود / order not found' };
  const order = orders[idx];
  if (user.role !== 'admin' && order.userId !== user.id) {
    return { ok: false, status: 403, error: 'غير مصرح / forbidden' };
  }
  if (order.status !== 'completed') {
    return { ok: false, status: 400, error: 'يمكن تقييم الطلبات المكتملة فقط / completed orders only' };
  }
  if (order.ratedAt) {
    return { ok: false, status: 400, error: 'تم تقييم هذا الطلب مسبقاً / order already rated' };
  }
  const stars = Math.floor(Number(body.rating));
  if (!Number.isFinite(stars) || stars < 1 || stars > 5) {
    return { ok: false, status: 400, error: 'التقييم يجب أن يكون من 1 إلى 5 / rating must be 1-5' };
  }
  const comment = String(body.comment || '').trim().slice(0, 400);
  const now = new Date().toISOString();

  orders[idx].ratedAt = now;
  orders[idx].buyerRating = { stars, comment };
  db.set('orders', orders);

  const products = db.get('products') || [];
  for (const li of (order.items || [])) {
    const pIdx = products.findIndex(p => p.id === li.productId);
    if (pIdx !== -1) {
      const oldCount = Number(products[pIdx].reviews) || 0;
      const oldRating = Number(products[pIdx].rating) || 0;
      const newCount = oldCount + 1;
      const newAvg = Number((((oldRating * oldCount) + stars) / newCount).toFixed(1));
      products[pIdx].reviews = newCount;
      products[pIdx].rating = newAvg;
    }
  }
  db.set('products', products);

  const reviews = db.get('reviews') || [];
  reviews.push({
    id: db.nextId('reviews', 'r'),
    name: { ar: user.name, fr: user.name, en: user.name },
    text: {
      ar: comment || 'تقييم موثق لطلب مكتمل.',
      fr: comment || 'Avis vérifié pour une commande terminée.',
      en: comment || 'Verified purchase rating.',
    },
    stars,
    approved: true,
    verifiedPurchase: true,
    orderId,
    createdAt: now,
  });
  db.set('reviews', reviews);

  return { ok: true, order: orders[idx] };
}

function listNotifications(userId) {
  const all = (db.get('notifications') || []).filter(n => n.userId === userId).slice().reverse();
  const unreadCount = all.filter(n => !n.read).length;
  return { items: all.slice(0, 30), unreadCount };
}

function markNotificationsRead(userId) {
  const list = db.get('notifications') || [];
  let updated = 0;
  for (const n of list) {
    if (n.userId === userId && !n.read) {
      n.read = true;
      updated++;
    }
  }
  if (updated > 0) db.set('notifications', list);
  return { updated };
}

module.exports = {
  parseVaultLines,
  addProductVaultItems,
  getProductVaultSummary,
  deliverSellerVaultItems,
  getPublicSellerStore,
  listOrderMessages,
  postOrderMessage,
  openOrderDispute,
  resolveOrderDispute,
  rateOrder,
  listNotifications,
  markNotificationsRead,
};
