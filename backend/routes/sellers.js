'use strict';
// Marketplace: lets registered customers apply to become sellers and, once an admin approves them,
// publish their own digital products. New listings go through admin moderation (unless the admin
// enables "auto-approve" in settings). The store keeps a configurable commission on confirmed sales.
const db = require('../db');
const { ok, created, badRequest, notFound, forbidden, sendJson, readBody, validateProductImage } = require('../utils/http');
const { requireAuth, requireAdmin, requireSeller } = require('../middleware/auth');
const walletService = require('../services/walletService');

const SELLER_STATUSES = ['pending', 'approved', 'rejected', 'suspended'];
const MAX_PRODUCTS_PER_SELLER = 100;
const FREE_PRODUCT_LIMIT = 4;
const EXTRA_SLOT_FEE_DZD = 500;
const DEFAULT_COMMISSION = 10;

function cleanStr(v, max) { return String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max); }
function cleanText(v, max) { return String(v === undefined || v === null ? '' : v).replace(/\r/g, '').trim().slice(0, max); }

function commissionPercent() {
  const s = db.get('settings') || {};
  const n = Number(s.sellerCommissionPercent);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : DEFAULT_COMMISSION;
}

function sellerPublic(u) {
  return { id: u.id, name: u.name, email: u.email, phone: u.phone || '', avatar: u.avatar || '', role: u.role, seller: u.seller || null };
}

// ---------------- Seller application ----------------
async function apply(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  if (user.role === 'admin') return badRequest(res, 'حساب المدير لا يمكنه التسجيل كبائع / admins cannot become sellers');
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const storeName = cleanStr(body.storeName, 60);
  const phone = cleanStr(body.phone, 30);
  const description = cleanText(body.description, 500);
  if (storeName.length < 3) return badRequest(res, 'اسم المتجر مطلوب (3 أحرف على الأقل) / store name is required (min 3 characters)');
  if (!phone) return badRequest(res, 'رقم الهاتف مطلوب / phone is required');

  const users = db.get('users');
  const idx = users.findIndex(u => u.id === user.id);
  if (idx === -1) return notFound(res);
  const current = users[idx].seller;
  if (current && (current.status === 'approved' || current.status === 'pending')) {
    return badRequest(res, current.status === 'approved' ? 'أنت بائع معتمد بالفعل / you are already an approved seller' : 'طلبك قيد المراجعة / your application is already under review');
  }
  if (current && current.status === 'suspended') return forbidden(res, 'تم إيقاف حساب البائع، تواصل مع الإدارة / seller account suspended, contact support');
  if (users.some((u, i) => i !== idx && u.seller && u.seller.storeName && u.seller.storeName.toLowerCase() === storeName.toLowerCase())) {
    return badRequest(res, 'اسم المتجر مستخدم مسبقاً / store name already taken');
  }

  users[idx].seller = { storeName, phone, description, status: 'pending', appliedAt: new Date().toISOString(), reviewedAt: null, note: '' };
  if (phone && !users[idx].phone) users[idx].phone = phone;
  db.set('users', users);
  created(res, { user: sellerPublic(users[idx]), message: 'تم استلام طلبك وسنراجعه قريباً / application received, we will review it shortly' });
}

function me(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  ok(res, { user: sellerPublic(user), commissionPercent: commissionPercent() });
}

// ---------------- Seller products ----------------
// Builds a clean product payload from untrusted seller input. Sellers can never set best/offer/rating/reviews
// or status — those are controlled by the store.
function buildProductFields(body, partial) {
  const out = {};
  const categories = db.get('categories') || [];

  if (!partial || body.cat !== undefined) {
    if (!categories.some(c => c.id === body.cat)) return { error: 'الفئة غير صالحة / invalid category' };
    out.cat = body.cat;
  }
  if (!partial || body.nameAr !== undefined) {
    const n = cleanStr(body.nameAr, 120);
    if (n.length < 3) return { error: 'اسم المنتج مطلوب (3 أحرف على الأقل) / product name is required (min 3 characters)' };
    out.nameAr = n;
  }
  if (body.nameFr !== undefined) out.nameFr = cleanStr(body.nameFr, 120);
  if (body.nameEn !== undefined) out.nameEn = cleanStr(body.nameEn, 120);

  if (!partial || body.price !== undefined) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price < 1 || price > 10000000) return { error: 'السعر غير صالح / invalid price' };
    out.price = Math.round(price);
  }
  if (body.oldPrice !== undefined) {
    const op = body.oldPrice === null || body.oldPrice === '' ? null : Math.round(Number(body.oldPrice));
    if (op !== null && (!Number.isFinite(op) || op < 1)) return { error: 'السعر القديم غير صالح / invalid old price' };
    out.oldPrice = op;
  }
  if (!partial || body.stock !== undefined) {
    const stock = Number(body.stock);
    if (!Number.isFinite(stock) || stock < 0 || stock > 100000) return { error: 'المخزون غير صالح / invalid stock' };
    out.stock = Math.floor(stock);
  }
  if (!partial || body.descAr !== undefined) {
    const desc = cleanText(body.descAr, 2000);
    if (!desc || desc.length < 10) {
      return { error: 'وصف المنتج مطلوب (10 أحرف على الأقل) / Product description is required (at least 10 characters)' };
    }
    out.descAr = desc;
  }
  if (body.descFr !== undefined) out.descFr = cleanText(body.descFr, 2000);
  if (body.descEn !== undefined) out.descEn = cleanText(body.descEn, 2000);
  if (body.variants !== undefined) {
    if (!Array.isArray(body.variants)) return { error: 'الخيارات يجب أن تكون قائمة / variants must be a list' };
    out.variants = body.variants.map(v => cleanStr(v, 60)).filter(Boolean).slice(0, 12);
  }
  if (body.img !== undefined) {
    const img = validateProductImage(body.img);
    if (!img.ok) return { error: img.error };
    out.img = img.value;
  }
  if (body.catalogGroup !== undefined) {
    out.catalogGroup = cleanStr(body.catalogGroup, 80).toLowerCase();
  }
  return { fields: out };
}

function listProducts(req, res) {
  const user = requireSeller(req, res);
  if (!user) return;
  const vault = db.get('sellerVault') || [];
  const items = db.get('products').filter(p => p.sellerId === user.id).map(p => {
    const mine = vault.filter(v => v.productId === p.id);
    return {
      ...p,
      vaultAvailableCount: mine.filter(v => !v.used).length,
      vaultUsedCount: mine.filter(v => v.used).length,
    };
  });
  ok(res, { items });
}

async function createProduct(req, res) {
  const user = requireSeller(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const products = db.get('products');
  const myCount = products.filter(p => p.sellerId === user.id).length;
  if (myCount >= MAX_PRODUCTS_PER_SELLER) {
    return badRequest(res, `الحد الأقصى ${MAX_PRODUCTS_PER_SELLER} منتج لكل بائع / max ${MAX_PRODUCTS_PER_SELLER} products per seller`);
  }

  const tier = walletService.getEffectiveSellerTier(user);
  const paidSlots = Math.max(0, Math.round(Number(user.seller && user.seller.extraPaidSlots) || 0));
  const allowedSlots = tier === 'free' ? (FREE_PRODUCT_LIMIT + paidSlots) : MAX_PRODUCTS_PER_SELLER;
  let chargedSlotFee = false;

  if (tier === 'free' && myCount >= allowedSlots) {
    if (body.payForExtraSlot === true) {
      const users = db.get('users') || [];
      const uIdx = users.findIndex(u => u.id === user.id);
      const avail = uIdx !== -1 ? Math.max(0, Math.round(Number(users[uIdx].walletAvailable) || 0)) : 0;
      if (avail < EXTRA_SLOT_FEE_DZD) {
        return sendJson(res, 400, {
          error: `رصيد المحفظة غير كافٍ (${EXTRA_SLOT_FEE_DZD} دج مطلوبة لفتح خانة منتج إضافية) / Insufficient wallet balance (${EXTRA_SLOT_FEE_DZD} DZD required)`,
          code: 'INSUFFICIENT_FUNDS',
          feeDzd: EXTRA_SLOT_FEE_DZD,
          freeLimit: FREE_PRODUCT_LIMIT,
          currentCount: myCount,
        });
      }
      users[uIdx].walletAvailable = avail - EXTRA_SLOT_FEE_DZD;
      if (users[uIdx].seller) {
        users[uIdx].seller.extraPaidSlots = paidSlots + 1;
      }
      db.set('users', users);
      const txs = db.get('walletTransactions') || [];
      txs.push({
        id: db.nextId('walletTransactions', 'TX-'),
        userId: user.id,
        type: 'slot_fee',
        amount: -EXTRA_SLOT_FEE_DZD,
        note: 'فتح خانة منتج إضافية بعد الحد المجاني (4 منتجات)',
        createdAt: new Date().toISOString(),
      });
      db.set('walletTransactions', txs);
      chargedSlotFee = true;
    } else {
      return sendJson(res, 400, {
        error: `وصلت إلى الحد المجاني (${FREE_PRODUCT_LIMIT} منتجات). افتح خانة إضافية مقابل ${EXTRA_SLOT_FEE_DZD} دج من محفظتك أو قم بترقية باقتك / Free limit of ${FREE_PRODUCT_LIMIT} products reached. Unlock an extra slot for ${EXTRA_SLOT_FEE_DZD} DZD or upgrade your plan.`,
        code: 'FREE_LIMIT_REACHED',
        feeDzd: EXTRA_SLOT_FEE_DZD,
        freeLimit: FREE_PRODUCT_LIMIT,
        currentCount: myCount,
      });
    }
  }
  const built = buildProductFields(body, false);
  if (built.error) return badRequest(res, built.error);
  const f = built.fields;

  const settings = db.get('settings') || {};
  const product = {
    id: db.nextId('products', 'p'),
    cat: f.cat,
    nameAr: f.nameAr, nameFr: f.nameFr || f.nameAr, nameEn: f.nameEn || f.nameAr,
    price: f.price, oldPrice: f.oldPrice && f.oldPrice > f.price ? f.oldPrice : null,
    rating: 0, reviews: 0, stock: f.stock,
    img: f.img || 'https://placehold.co/500x500/E4E2DC/6B756F?text=Product',
    best: false, offer: !!(f.oldPrice && f.oldPrice > f.price),
    descAr: f.descAr || '', descFr: f.descFr || f.descAr || '', descEn: f.descEn || f.descAr || '',
    variants: f.variants || [],
    sellerId: user.id, sellerName: user.seller.storeName,
    catalogGroup: f.catalogGroup || '',
    instantDelivery: false,
    status: settings.sellerAutoApprove ? 'approved' : 'pending',
    rejectReason: '',
    createdAt: new Date().toISOString(),
  };
  products.push(product);
  db.set('products', products);
  created(res, {
    product,
    message: product.status === 'approved'
      ? 'تم نشر المنتج / product published'
      : 'تم إرسال المنتج للمراجعة وسيظهر في المتجر بعد موافقة الإدارة / product submitted for review, it will go live once approved',
  });
}

async function updateProduct(req, res, params) {
  const user = requireSeller(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const products = db.get('products');
  const idx = products.findIndex(p => p.id === params.id);
  if (idx === -1 || products[idx].sellerId !== user.id) return notFound(res, 'المنتج غير موجود / product not found');

  const built = buildProductFields(body, true);
  if (built.error) return badRequest(res, built.error);
  const f = built.fields;
  const old = products[idx];

  const next = { ...old, ...f };
  if (f.nameAr !== undefined && f.nameFr === undefined && old.nameFr === old.nameAr) next.nameFr = f.nameAr;
  if (f.nameAr !== undefined && f.nameEn === undefined && old.nameEn === old.nameAr) next.nameEn = f.nameAr;
  if (f.img === '') next.img = old.img;
  if (next.oldPrice && next.oldPrice <= next.price) next.oldPrice = null;
  next.offer = !!next.oldPrice;
  next.best = old.best;

  // Price / stock tweaks go live immediately; changes to what the buyer actually reads or sees
  // (name, description, image, category, options) send an approved listing back to review.
  const contentFields = ['cat', 'nameAr', 'nameFr', 'nameEn', 'descAr', 'descFr', 'descEn', 'img', 'variants'];
  const contentChanged = contentFields.some(k => JSON.stringify(next[k]) !== JSON.stringify(old[k]));
  const settings = db.get('settings') || {};
  if (contentChanged && !settings.sellerAutoApprove && old.status !== 'pending') {
    next.status = 'pending';
    next.rejectReason = '';
  }
  next.id = old.id; next.sellerId = old.sellerId; next.sellerName = old.sellerName;
  products[idx] = next;
  db.set('products', products);
  ok(res, { product: next, message: next.status === 'pending' && old.status !== 'pending' ? 'تم حفظ التعديل وإرسال المنتج للمراجعة مجدداً / saved, product sent back for review' : undefined });
}

function removeProduct(req, res, params) {
  const user = requireSeller(req, res);
  if (!user) return;
  const products = db.get('products');
  const idx = products.findIndex(p => p.id === params.id);
  if (idx === -1 || products[idx].sellerId !== user.id) return notFound(res, 'المنتج غير موجود / product not found');
  products.splice(idx, 1);
  db.set('products', products);
  ok(res, { message: 'deleted' });
}

// ---------------- Seller orders & stats ----------------
// A seller only ever sees the order lines that belong to them, plus the buyer's contact details
// (needed to deliver the digital product). Delivery should only happen once status === 'completed'.
function sellerOrders(userId) {
  return db.get('orders')
    .filter(o => (o.items || []).some(li => li.sellerId === userId))
    .map(o => {
      const items = o.items.filter(li => li.sellerId === userId);
      return {
        id: o.id, createdAt: o.createdAt, status: o.status,
        dispute: o.dispute || null,
        customer: o.customer ? { name: o.customer.name, email: o.customer.email, phone: o.customer.phone, whatsapp: o.customer.whatsapp || '', notes: o.customer.notes || '' } : null,
        items,
        subtotal: items.reduce((s, li) => s + li.lineTotal, 0),
      };
    })
    .reverse();
}

function listOrders(req, res) {
  const user = requireSeller(req, res);
  if (!user) return;
  ok(res, { items: sellerOrders(user.id) });
}

function computeStats(userId) {
  walletService.releaseDueEscrows();
  const cfg = walletService.getMarketplaceConfig();
  const orders = sellerOrders(userId);
  const products = db.get('products').filter(p => p.sellerId === userId);
  const users = db.get('users') || [];
  const sellerUser = users.find(u => u.id === userId) || {};
  const tier = walletService.getEffectiveSellerTier(sellerUser);
  const percent = walletService.getSellerCommissionPercent(sellerUser, cfg);
  const confirmed = orders.filter(o => o.status === 'completed');
  const pendingOrders = orders.filter(o => o.status === 'processing' || o.status === 'awaiting_verification');
  const gross = confirmed.reduce((s, o) => s + o.subtotal, 0);
  const commission = Math.round(gross * percent / 100);
  return {
    commissionPercent: percent,
    tier,
    tierExpiresAt: (sellerUser.seller && sellerUser.seller.tierExpiresAt) || null,
    proPlanPriceDzd: cfg.proPlanPriceDzd,
    proCommissionPercent: cfg.proCommissionPercent,
    vipPlanPriceDzd: cfg.vipPlanPriceDzd,
    vipCommissionPercent: cfg.vipCommissionPercent,
    boostPricePerDayDzd: cfg.boostPricePerDayDzd,
    products: products.length,
    approvedProducts: products.filter(p => (p.status || 'approved') === 'approved').length,
    pendingProducts: products.filter(p => p.status === 'pending').length,
    rejectedProducts: products.filter(p => p.status === 'rejected').length,
    orders: orders.length,
    awaitingOrders: pendingOrders.length,
    unitsSold: confirmed.reduce((s, o) => s + o.items.reduce((q, li) => q + li.qty, 0), 0),
    grossSales: gross,
    commission,
    netEarnings: gross - commission,
    walletAvailable: Math.max(0, Math.round(Number(sellerUser.walletAvailable) || 0)),
    walletEscrow: Math.max(0, Math.round(Number(sellerUser.walletEscrow) || 0)),
    escrowHoldHours: cfg.escrowHoldHours,
    withdrawalFeePercent: cfg.withdrawalFeePercent,
    freeLimit: FREE_PRODUCT_LIMIT,
    extraSlotFeeDzd: EXTRA_SLOT_FEE_DZD,
    extraPaidSlots: Math.max(0, Math.round(Number(sellerUser.seller && sellerUser.seller.extraPaidSlots) || 0)),
    allowedSlots: tier === 'free'
      ? FREE_PRODUCT_LIMIT + Math.max(0, Math.round(Number(sellerUser.seller && sellerUser.seller.extraPaidSlots) || 0))
      : MAX_PRODUCTS_PER_SELLER,
  };
}

function unlockSlot(req, res) {
  const user = requireSeller(req, res);
  if (!user) return;
  const users = db.get('users') || [];
  const uIdx = users.findIndex(u => u.id === user.id);
  if (uIdx === -1 || !users[uIdx].seller) return notFound(res, 'البائع غير موجود / seller not found');
  const avail = Math.max(0, Math.round(Number(users[uIdx].walletAvailable) || 0));
  if (avail < EXTRA_SLOT_FEE_DZD) {
    return sendJson(res, 400, {
      error: `رصيد المحفظة غير كافٍ (${EXTRA_SLOT_FEE_DZD} دج مطلوبة) / Insufficient balance (${EXTRA_SLOT_FEE_DZD} DZD required)`,
      code: 'INSUFFICIENT_FUNDS',
      feeDzd: EXTRA_SLOT_FEE_DZD,
    });
  }
  const paidSlots = Math.max(0, Math.round(Number(users[uIdx].seller.extraPaidSlots) || 0)) + 1;
  users[uIdx].walletAvailable = avail - EXTRA_SLOT_FEE_DZD;
  users[uIdx].seller.extraPaidSlots = paidSlots;
  db.set('users', users);
  const txs = db.get('walletTransactions') || [];
  txs.push({
    id: db.nextId('walletTransactions', 'TX-'),
    userId: user.id,
    type: 'slot_fee',
    amount: -EXTRA_SLOT_FEE_DZD,
    note: 'فتح خانة منتج إضافية (500 دج)',
    createdAt: new Date().toISOString(),
  });
  db.set('walletTransactions', txs);
  ok(res, {
    extraPaidSlots: paidSlots,
    allowedSlots: FREE_PRODUCT_LIMIT + paidSlots,
    walletAvailable: users[uIdx].walletAvailable,
    message: 'تم فتح خانة منتج إضافية بنجاح / Extra product slot unlocked',
  });
}

function stats(req, res) {
  const user = requireSeller(req, res);
  if (!user) return;
  ok(res, { stats: computeStats(user.id) });
}

// ---------------- Admin: manage sellers ----------------
function adminList(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const products = db.get('products');
  const items = db.get('users').filter(u => u.seller).map(u => {
    const mine = products.filter(p => p.sellerId === u.id);
    const st = computeStats(u.id);
    return {
      id: u.id, name: u.name, email: u.email, phone: u.phone || '', seller: u.seller,
      verified: !!u.seller.verified,
      productsCount: mine.length, pendingProducts: mine.filter(p => p.status === 'pending').length,
      grossSales: st.grossSales, commission: st.commission, netEarnings: st.netEarnings,
    };
  });
  ok(res, { items, commissionPercent: commissionPercent() });
}

async function adminSetStatus(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  if (!SELLER_STATUSES.includes(body.status)) return badRequest(res, `status must be one of: ${SELLER_STATUSES.join(', ')}`);

  const users = db.get('users');
  const idx = users.findIndex(u => u.id === params.id);
  if (idx === -1 || !users[idx].seller) return notFound(res, 'البائع غير موجود / seller not found');
  const u = users[idx];
  u.seller.status = body.status;
  u.seller.reviewedAt = new Date().toISOString();
  u.seller.note = cleanText(body.note, 300);
  u.role = body.status === 'approved' ? 'seller' : 'customer';
  db.set('users', users);
  ok(res, { seller: sellerPublic(u) });
}

module.exports = {
  apply, me, listProducts, createProduct, updateProduct, removeProduct, listOrders, stats,
  unlockSlot, adminList, adminSetStatus, SELLER_STATUSES, FREE_PRODUCT_LIMIT, EXTRA_SLOT_FEE_DZD,
};
