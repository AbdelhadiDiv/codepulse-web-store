'use strict';
const db = require('../db');
const { ok, created, badRequest, notFound, readBody } = require('../utils/http');
const { requireAdmin } = require('../middleware/auth');

function list(req, res) {
  ok(res, { items: db.get('paymentMethods') });
}

async function create(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  if (!body.id || !body.name) return badRequest(res, 'id و name مطلوبان / required');

  const methods = db.get('paymentMethods');
  if (methods.some(m => m.id === body.id)) return badRequest(res, 'المعرف مستخدم مسبقاً / id already exists');
  const method = { id: body.id, name: body.name, active: !!body.active };
  methods.push(method);
  db.set('paymentMethods', methods);
  created(res, { method });
}

async function update(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const methods = db.get('paymentMethods');
  const idx = methods.findIndex(m => m.id === params.id);
  if (idx === -1) return notFound(res);
  methods[idx] = { ...methods[idx], ...body, id: methods[idx].id };
  db.set('paymentMethods', methods);
  ok(res, { method: methods[idx] });
}

function remove(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const methods = db.get('paymentMethods');
  const idx = methods.findIndex(m => m.id === params.id);
  if (idx === -1) return notFound(res);
  methods.splice(idx, 1);
  db.set('paymentMethods', methods);
  ok(res, { message: 'deleted' });
}

module.exports = { list, create, update, remove };
