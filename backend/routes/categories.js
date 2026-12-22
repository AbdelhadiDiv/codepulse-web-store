'use strict';
const db = require('../db');
const { ok, created, badRequest, notFound, readBody } = require('../utils/http');
const { requireAdmin } = require('../middleware/auth');

function list(req, res) {
  ok(res, { items: db.get('categories') });
}

async function create(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  if (!body.id || !body.ar || !body.fr || !body.en) return badRequest(res, 'id, ar, fr, en مطلوبة / required');

  const categories = db.get('categories');
  if (categories.some(c => c.id === body.id)) return badRequest(res, 'المعرف مستخدم مسبقاً / id already exists');
  const category = { id: body.id, ar: body.ar, fr: body.fr, en: body.en, icon: body.icon || 'tag', img: body.img || '' };
  categories.push(category);
  db.set('categories', categories);
  created(res, { category });
}

async function update(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const categories = db.get('categories');
  const idx = categories.findIndex(c => c.id === params.id);
  if (idx === -1) return notFound(res);
  categories[idx] = { ...categories[idx], ...body, id: categories[idx].id };
  db.set('categories', categories);
  ok(res, { category: categories[idx] });
}

function remove(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const categories = db.get('categories');
  const idx = categories.findIndex(c => c.id === params.id);
  if (idx === -1) return notFound(res);
  categories.splice(idx, 1);
  db.set('categories', categories);
  ok(res, { message: 'deleted' });
}

module.exports = { list, create, update, remove };
