'use strict';
const db = require('../db');
const { ok, badRequest, readBody } = require('../utils/http');
const { requireAdmin } = require('../middleware/auth');

// Fields that must never be sent back to any client (even the admin panel) once saved.
// The settings form treats these as write-only: leaving the field blank on save keeps
// the existing value, and the public GET only exposes a "...Configured" boolean instead.
const SECRET_FIELDS = ['chargilySecretKey', 'botApiKey'];

function publicSettings(settings) {
  const out = { ...settings };
  for (const field of SECRET_FIELDS) delete out[field];
  out.chargilyConfigured = !!settings.chargilySecretKey;
  out.botApiConfigured = !!(settings.botApiUrl && settings.botApiKey);
  if (out.botUsdToDzdRate === undefined) out.botUsdToDzdRate = 250;
  if (out.buyerFeePercent === undefined) out.buyerFeePercent = 3;
  if (out.sellerCommissionPercent === undefined) out.sellerCommissionPercent = 10;
  if (out.escrowHoldHours === undefined) out.escrowHoldHours = 24;
  if (out.withdrawalFeePercent === undefined) out.withdrawalFeePercent = 2;
  if (out.minWithdrawalDzd === undefined) out.minWithdrawalDzd = 1000;
  if (out.proPlanPriceDzd === undefined) out.proPlanPriceDzd = 3000;
  if (out.proCommissionPercent === undefined) out.proCommissionPercent = 6;
  if (out.vipPlanPriceDzd === undefined) out.vipPlanPriceDzd = 7000;
  if (out.vipCommissionPercent === undefined) out.vipCommissionPercent = 4;
  if (out.boostPricePerDayDzd === undefined) out.boostPricePerDayDzd = 200;
  return out;
}

function get(req, res) {
  ok(res, { settings: publicSettings(db.get('settings')) });
}

async function update(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const current = db.get('settings');
  const next = {
    ...current,
    ...body,
    storeName: { ...current.storeName, ...(body.storeName || {}) },
  };
  if (typeof next.botApiUrl === 'string') {
    next.botApiUrl = next.botApiUrl.trim().replace(/\/+$/, '');
    if (next.botApiUrl && /^https?:\/\/(t\.me|telegram\.me)\//i.test(next.botApiUrl)) {
      return badRequest(res, 'رابط t.me غير صالح هنا — أدخل رابط خادم البوت (Inbound URL في FadeHost) / Bot API URL must be your bot HTTP/HTTPS server URL, not a t.me link');
    }
  }
  if (next.botUsdToDzdRate !== undefined) {
    const rate = Number(next.botUsdToDzdRate);
    if (!Number.isFinite(rate) || rate <= 0) {
      return badRequest(res, 'سعر الصرف غير صالح / invalid botUsdToDzdRate');
    }
    next.botUsdToDzdRate = rate;
  }
  if (next.botMarginPercent !== undefined) {
    const margin = Number(next.botMarginPercent);
    if (!Number.isFinite(margin) || margin < 0 || margin > 500) {
      return badRequest(res, 'نسبة الهامش غير صالحة / invalid botMarginPercent');
    }
    next.botMarginPercent = margin;
  }
  if (next.buyerFeePercent !== undefined) {
    const fee = Number(next.buyerFeePercent);
    if (!Number.isFinite(fee) || fee < 0 || fee > 25) {
      return badRequest(res, 'نسبة رسم الحماية غير صالحة / invalid buyerFeePercent (0-25)');
    }
    next.buyerFeePercent = fee;
  }
  if (next.sellerCommissionPercent !== undefined) {
    const comm = Number(next.sellerCommissionPercent);
    if (!Number.isFinite(comm) || comm < 0 || comm > 50) {
      return badRequest(res, 'نسبة عمولة البائع غير صالحة / invalid sellerCommissionPercent (0-50)');
    }
    next.sellerCommissionPercent = comm;
  }
  if (next.escrowHoldHours !== undefined) {
    const hrs = Number(next.escrowHoldHours);
    if (!Number.isFinite(hrs) || hrs < 0 || hrs > 720) {
      return badRequest(res, 'ساعات الضمان غير صالحة / invalid escrowHoldHours (0-720)');
    }
    next.escrowHoldHours = Math.round(hrs);
  }
  if (next.withdrawalFeePercent !== undefined) {
    const wfee = Number(next.withdrawalFeePercent);
    if (!Number.isFinite(wfee) || wfee < 0 || wfee > 25) {
      return badRequest(res, 'نسبة رسم السحب غير صالحة / invalid withdrawalFeePercent (0-25)');
    }
    next.withdrawalFeePercent = wfee;
  }
  if (next.minWithdrawalDzd !== undefined) {
    const minW = Number(next.minWithdrawalDzd);
    if (!Number.isFinite(minW) || minW < 100) {
      return badRequest(res, 'الحد الأدنى للسحب غير صالح / invalid minWithdrawalDzd (>= 100)');
    }
    next.minWithdrawalDzd = Math.round(minW);
  }
  for (const field of ['proPlanPriceDzd', 'vipPlanPriceDzd', 'boostPricePerDayDzd']) {
    if (next[field] !== undefined) {
      const val = Number(next[field]);
      if (!Number.isFinite(val) || val < 0) return badRequest(res, `invalid ${field}`);
      next[field] = Math.round(val);
    }
  }
  for (const field of ['proCommissionPercent', 'vipCommissionPercent']) {
    if (next[field] !== undefined) {
      const val = Number(next[field]);
      if (!Number.isFinite(val) || val < 0 || val > 50) return badRequest(res, `invalid ${field} (0-50)`);
      next[field] = val;
    }
  }
  // Don't let a blank/omitted secret field wipe out an already-saved key.
  for (const field of SECRET_FIELDS) {
    if (body[field] === undefined || body[field] === '') next[field] = current[field];
  }
  db.set('settings', next);
  ok(res, { settings: publicSettings(next) });
}

module.exports = { get, update };
