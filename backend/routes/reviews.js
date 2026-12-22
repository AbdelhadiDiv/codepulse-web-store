'use strict';
const db = require('../db');
const { ok, created, badRequest, notFound, readBody } = require('../utils/http');
const { requireAdmin, currentUser } = require('../middleware/auth');

function list(req, res, params, query) {
  const all = db.get('reviews');
  if (query.all === '1') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    return ok(res, { items: all });
  }
  ok(res, { items: all.filter(r => r.approved) });
}

// Public customers can submit a review; it stays unapproved until an admin approves it.
async function create(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const { name, stars, text } = body;
  if (!name || !stars || !text) return badRequest(res, 'name, stars, text مطلوبة / required');
  if (stars < 1 || stars > 5) return badRequest(res, 'stars يجب أن تكون بين 1 و 5 / must be between 1 and 5');

  const reviews = db.get('reviews');
  const user = currentUser(req);
  const review = {
    id: db.nextId('reviews', 'r'),
    name: { ar: name, fr: name, en: name },
    stars: Number(stars),
    text: { ar: text, fr: text, en: text },
    approved: false,
    userId: user ? user.id : null,
    createdAt: new Date().toISOString(),
  };
  reviews.push(review);
  db.set('reviews', reviews);
  created(res, { review, message: 'تم استلام تقييمك وسيظهر بعد المراجعة / review received, pending approval' });
}

async function update(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const reviews = db.get('reviews');
  const idx = reviews.findIndex(r => r.id === params.id);
  if (idx === -1) return notFound(res);
  reviews[idx] = { ...reviews[idx], ...body, id: reviews[idx].id };
  db.set('reviews', reviews);
  ok(res, { review: reviews[idx] });
}

function remove(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const reviews = db.get('reviews');
  const idx = reviews.findIndex(r => r.id === params.id);
  if (idx === -1) return notFound(res);
  reviews.splice(idx, 1);
  db.set('reviews', reviews);
  ok(res, { message: 'deleted' });
}

module.exports = { list, create, update, remove };
