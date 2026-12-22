'use strict';
const db = require('../db');
const { ok, created, badRequest, notFound, readBody, validateProductImage } = require('../utils/http');
const { requireAdmin, currentUser } = require('../middleware/auth');
const walletService = require('../services/walletService');

const PRODUCT_STATUSES = ['approved', 'pending', 'rejected'];

// A product is visible in the public storefront when it is approved AND (it belongs to the store itself
// OR its seller is still approved). Suspending a seller therefore hides all of their listings at once.
// Products created before the marketplace existed have no `status` and are treated as approved.
function isBoosted(p) {
  return !!(p && p.boostedUntil && new Date(p.boostedUntil).getTime() > Date.now());
}

function isPublic(product, users) {
  if ((product.status || 'approved') !== 'approved') return false;
  if (!product.sellerId) return true;
  const seller = (users || db.get('users')).find(u => u.id === product.sellerId);
  return !!(seller && seller.role === 'seller' && seller.seller && seller.seller.status === 'approved');
}

function list(req, res, query) {
  const wantAll = query.all === '1' || query.all === 'true';
  let items;
  if (wantAll) {
    // Admin moderation view: everything, including pending / rejected seller listings.
    if (!requireAdmin(req, res)) return;
    items = db.get('products').slice();
  } else {
    const users = db.get('users');
    items = db.get('products').filter(p => isPublic(p, users));
  }

  const { category, search, minPrice, maxPrice, inStock, offers, best, sort, seller, status } = query;
  if (wantAll && status) items = items.filter(p => (p.status || 'approved') === status);
  if (seller) items = items.filter(p => p.sellerId === seller);
  if (category) items = items.filter(p => p.cat === category);
  if (offers === '1' || offers === 'true') items = items.filter(p => p.offer);
  if (best === '1' || best === 'true') items = items.filter(p => p.best);
  if (search) {
    const s = String(search).toLowerCase();
    items = items.filter(p =>
      String(p.nameAr || '').toLowerCase().includes(s) || String(p.nameFr || '').toLowerCase().includes(s) || String(p.nameEn || '').toLowerCase().includes(s)
    );
  }
  if (minPrice) items = items.filter(p => p.price >= Number(minPrice));
  if (maxPrice) items = items.filter(p => p.price <= Number(maxPrice));
  if (inStock === '1' || inStock === 'true') items = items.filter(p => p.stock > 0);

  const nowMs = Date.now();
  const isBoosted = p => !!(p.boostedUntil && new Date(p.boostedUntil).getTime() > nowMs);

  if (sort === 'low') items.sort((a, b) => a.price - b.price);
  else if (sort === 'high') items.sort((a, b) => b.price - a.price);
  else if (sort === 'new') items.reverse();
  else items.sort((a, b) => {
    const ba = isBoosted(a) ? 1 : 0;
    const bb = isBoosted(b) ? 1 : 0;
    if (ba !== bb) return bb - ba;
    return (b.reviews || 0) - (a.reviews || 0);
  });

  const allUsers = db.get('users') || [];
  const allProducts = db.get('products') || [];
  const allOrders = db.get('orders') || [];
  const topSellerId = computeTopSellerId(allProducts, allUsers, allOrders);
  const viewerKey = getViewerKey(req);
  const enriched = items.map(p => enrichProduct(p, allUsers, topSellerId, viewerKey));

  ok(res, { count: enriched.length, items: enriched, topSellerId });
}

function getViewerKey(req) {
  const user = currentUser(req);
  if (user && user.id) return `u_${user.id}`;
  const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'anon').split(',')[0].trim();
  return `ip_${ip}`;
}

function computeTopSellerId(allProducts, allUsers, allOrders) {
  const scores = new Map();
  const approvedSet = new Set(
    (allUsers || [])
      .filter(u => u && u.role === 'seller' && u.seller && u.seller.status === 'approved')
      .map(u => u.id)
  );
  for (const p of (allProducts || [])) {
    if (!p.sellerId || !approvedSet.has(p.sellerId) || (p.status || 'approved') !== 'approved') continue;
    const likes = Array.isArray(p.likedBy) ? p.likedBy.length : (Number(p.likes) || 0);
    scores.set(p.sellerId, (scores.get(p.sellerId) || 0) + likes);
  }
  for (const o of (allOrders || [])) {
    if (o.status !== 'completed') continue;
    for (const li of (o.items || [])) {
      if (li.sellerId && approvedSet.has(li.sellerId)) {
        scores.set(li.sellerId, (scores.get(li.sellerId) || 0) + 2);
      }
    }
  }
  let bestId = null;
  let bestScore = 0;
  for (const [sid, sc] of scores.entries()) {
    if (sc > bestScore) {
      bestScore = sc;
      bestId = sid;
    }
  }
  return bestScore > 0 ? bestId : null;
}

function enrichProduct(p, allUsers, topSellerId, viewerKey) {
  const boosted = isBoosted(p);
  const likedBy = Array.isArray(p.likedBy) ? p.likedBy : [];
  const dislikedBy = Array.isArray(p.dislikedBy) ? p.dislikedBy : [];
  const likesCount = Math.max(likedBy.length, Number(p.likes) || 0);
  const dislikesCount = Math.max(dislikedBy.length, Number(p.dislikes) || 0);
  const likedByMe = viewerKey ? likedBy.includes(viewerKey) : false;
  const dislikedByMe = viewerKey ? dislikedBy.includes(viewerKey) : false;
  const totalVotes = likesCount + dislikesCount;
  const positivePercent = totalVotes > 0
    ? Math.round((likesCount / totalVotes) * 100)
    : (Number(p.rating) > 0 ? Math.round((Number(p.rating) / 5) * 100) : 100);
  if (!p.sellerId) {
    const adminUser = (allUsers || []).find(u => u && u.role === 'admin' && u.avatar);
    return {
      ...p,
      boosted,
      likesCount,
      dislikesCount,
      likedByMe,
      dislikedByMe,
      positivePercent,
      sellerAvatar: (adminUser && adminUser.avatar) || 'codepulse-logo.jpg',
      sellerName: p.sellerName || (adminUser && adminUser.name) || 'CodePulse',
      isTopSeller: false,
    };
  }
  const su = allUsers.find(u => u.id === p.sellerId);
  return {
    ...p,
    boosted,
    likesCount,
    dislikesCount,
    likedByMe,
    dislikedByMe,
    positivePercent,
    sellerAvatar: (su && su.avatar) || '',
    sellerName: p.sellerName || (su && su.seller && su.seller.storeName) || (su && su.name) || '',
    sellerVerified: !!(su && su.seller && su.seller.verified),
    sellerTier: su ? walletService.getEffectiveSellerTier(su) : 'free',
    isTopSeller: !!(topSellerId && p.sellerId === topSellerId),
  };
}

function getOne(req, res, params) {
  const allProducts = db.get('products') || [];
  const product = allProducts.find(p => p.id === params.id);
  if (!product) return notFound(res, 'المنتج غير موجود / product not found');
  if (!isPublic(product)) {
    // Hidden listings are only visible to admins and to the seller who owns them.
    const user = currentUser(req);
    const allowed = user && (user.role === 'admin' || (product.sellerId && product.sellerId === user.id));
    if (!allowed) return notFound(res, 'المنتج غير موجود / product not found');
  }
  const allUsers = db.get('users') || [];
  const allOrders = db.get('orders') || [];
  const topSellerId = computeTopSellerId(allProducts, allUsers, allOrders);
  const viewerKey = getViewerKey(req);
  ok(res, { product: enrichProduct(product, allUsers, topSellerId, viewerKey) });
}

async function toggleLike(req, res, params) {
  let body = {};
  try { body = await readBody(req); } catch { body = {}; }
  const voteType = body && body.type === 'dislike' ? 'dislike' : 'like';

  const products = db.get('products') || [];
  const idx = products.findIndex(p => p.id === params.id);
  if (idx === -1) return notFound(res, 'المنتج غير موجود / product not found');
  const viewerKey = getViewerKey(req);
  const likedBy = Array.isArray(products[idx].likedBy) ? products[idx].likedBy.slice() : [];
  const dislikedBy = Array.isArray(products[idx].dislikedBy) ? products[idx].dislikedBy.slice() : [];

  if (voteType === 'like') {
    const pos = likedBy.indexOf(viewerKey);
    if (pos === -1) {
      likedBy.push(viewerKey);
      const dPos = dislikedBy.indexOf(viewerKey);
      if (dPos !== -1) dislikedBy.splice(dPos, 1);
    } else {
      likedBy.splice(pos, 1);
    }
  } else {
    const dPos = dislikedBy.indexOf(viewerKey);
    if (dPos === -1) {
      dislikedBy.push(viewerKey);
      const pos = likedBy.indexOf(viewerKey);
      if (pos !== -1) likedBy.splice(pos, 1);
    } else {
      dislikedBy.splice(dPos, 1);
    }
  }

  products[idx].likedBy = likedBy;
  products[idx].dislikedBy = dislikedBy;
  products[idx].likes = likedBy.length;
  products[idx].dislikes = dislikedBy.length;
  db.set('products', products);

  const totalVotes = likedBy.length + dislikedBy.length;
  const positivePercent = totalVotes > 0
    ? Math.round((likedBy.length / totalVotes) * 100)
    : (Number(products[idx].rating) > 0 ? Math.round((Number(products[idx].rating) / 5) * 100) : 100);

  const allUsers = db.get('users') || [];
  const allOrders = db.get('orders') || [];
  const topSellerId = computeTopSellerId(products, allUsers, allOrders);
  ok(res, {
    id: products[idx].id,
    likesCount: likedBy.length,
    dislikesCount: dislikedBy.length,
    likedByMe: likedBy.includes(viewerKey),
    dislikedByMe: dislikedBy.includes(viewerKey),
    positivePercent,
    topSellerId,
  });
}

const REQUIRED_FIELDS = ['cat', 'nameAr', 'nameFr', 'nameEn', 'price'];

async function create(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  for (const f of REQUIRED_FIELDS) {
    if (body[f] === undefined || body[f] === null || body[f] === '') return badRequest(res, `الحقل مطلوب / missing field: ${f}`);
  }
  if (!(Number(body.price) > 0)) return badRequest(res, 'السعر غير صالح / invalid price');
  const img = validateProductImage(body.img);
  if (!img.ok) return badRequest(res, img.error);

  const products = db.get('products');
  const product = {
    id: db.nextId('products', 'p'),
    cat: body.cat, nameAr: body.nameAr, nameFr: body.nameFr, nameEn: body.nameEn,
    price: Number(body.price), oldPrice: body.oldPrice ? Number(body.oldPrice) : null,
    rating: body.rating ? Number(body.rating) : 0, reviews: body.reviews ? Number(body.reviews) : 0,
    stock: body.stock !== undefined ? Math.max(0, Number(body.stock) || 0) : 0,
    img: img.value || 'https://placehold.co/500x500/E4E2DC/6B756F?text=Product',
    best: !!body.best, offer: !!body.offer,
    descAr: body.descAr || '', descFr: body.descFr || '', descEn: body.descEn || '',
    variants: Array.isArray(body.variants) ? body.variants : [],
    sellerId: null, sellerName: '', status: 'approved',
    catalogGroup: body.catalogGroup ? String(body.catalogGroup).trim().toLowerCase().slice(0, 80) : '',
    botProductId: body.botProductId ? Number(body.botProductId) : null,
  };
  products.push(product);
  db.set('products', products);
  created(res, { product });
}

async function update(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const products = db.get('products');
  const idx = products.findIndex(p => p.id === params.id);
  if (idx === -1) return notFound(res, 'المنتج غير موجود / product not found');

  if (body.status !== undefined && !PRODUCT_STATUSES.includes(body.status)) {
    return badRequest(res, `status must be one of: ${PRODUCT_STATUSES.join(', ')}`);
  }
  if (body.img !== undefined) {
    const img = validateProductImage(body.img);
    if (!img.ok) return badRequest(res, img.error);
    if (img.value) body.img = img.value; else delete body.img;
  }
  // Ownership/identity fields are never editable through this endpoint.
  delete body.id; delete body.sellerId; delete body.sellerName;

  const numeric = ['price', 'oldPrice', 'rating', 'reviews', 'stock'];
  const merged = { ...products[idx], ...body };
  if (body.botProductId !== undefined) {
    merged.botProductId = body.botProductId === '' || body.botProductId === null
      ? null
      : Number(body.botProductId);
  }
  for (const f of numeric) {
    if (merged[f] === null || merged[f] === undefined || merged[f] === '') continue;
    const n = Number(merged[f]);
    if (!Number.isFinite(n) || n < 0) return badRequest(res, `قيمة غير صالحة / invalid value for ${f}`);
    merged[f] = n;
  }
  if (body.catalogGroup !== undefined) {
    merged.catalogGroup = String(body.catalogGroup || '').trim().toLowerCase().slice(0, 80);
  }
  merged.id = products[idx].id;
  if (merged.status === 'approved') merged.rejectReason = '';
  products[idx] = merged;
  db.set('products', products);
  ok(res, { product: merged });
}

function remove(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const products = db.get('products');
  const idx = products.findIndex(p => p.id === params.id);
  if (idx === -1) return notFound(res, 'المنتج غير موجود / product not found');
  products.splice(idx, 1);
  db.set('products', products);
  ok(res, { message: 'deleted' });
}

module.exports = { list, getOne, toggleLike, create, update, remove, isPublic, PRODUCT_STATUSES };
