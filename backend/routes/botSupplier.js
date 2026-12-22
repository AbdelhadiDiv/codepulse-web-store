'use strict';
const { ok, badRequest, serverError } = require('../utils/http');
const { requireAdmin } = require('../middleware/auth');
const {
  getBotSupplierStatus,
  syncBotProductsToStore,
  fulfillWebsiteOrderFromBot,
} = require('../services/botSupplier');

async function status(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  try {
    const info = await getBotSupplierStatus();
    ok(res, info);
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) return badRequest(res, err.message);
    serverError(res, err.message);
  }
}

async function sync(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  try {
    const result = await syncBotProductsToStore();
    ok(res, result);
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) return badRequest(res, err.message);
    serverError(res, err.message);
  }
}

async function fulfillOrder(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  try {
    const result = await fulfillWebsiteOrderFromBot(params.id);
    if (!result.fulfilled && result.error) {
      return badRequest(res, result.error);
    }
    ok(res, result);
  } catch (err) {
    serverError(res, err.message);
  }
}

module.exports = { status, sync, fulfillOrder };
