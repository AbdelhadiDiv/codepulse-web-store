'use strict';
const db = require('../db');
const { ok, created, badRequest, notFound, readBody } = require('../utils/http');
const { requireAdmin } = require('../middleware/auth');

function list(req, res) {
  ok(res, { items: db.get('faq') });
}

async function create(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const { q, a } = body;
  if (!q || !a || !q.ar || !a.ar) return badRequest(res, 'q و a (بالعربية على الأقل) مطلوبة / required');

  const faq = db.get('faq');
  const item = {
    id: db.nextId('faq', 'f'),
    q: { ar: q.ar, fr: q.fr || q.ar, en: q.en || q.ar },
    a: { ar: a.ar, fr: a.fr || a.ar, en: a.en || a.ar },
  };
  faq.push(item);
  db.set('faq', faq);
  created(res, { item });
}

async function update(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const faq = db.get('faq');
  const idx = faq.findIndex(f => f.id === params.id);
  if (idx === -1) return notFound(res);
  faq[idx] = { ...faq[idx], ...body, id: faq[idx].id };
  db.set('faq', faq);
  ok(res, { item: faq[idx] });
}

function remove(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const faq = db.get('faq');
  const idx = faq.findIndex(f => f.id === params.id);
  if (idx === -1) return notFound(res);
  faq.splice(idx, 1);
  db.set('faq', faq);
  ok(res, { message: 'deleted' });
}

module.exports = { list, create, update, remove };
