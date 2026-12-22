'use strict';
const db = require('../db');
const { getBearerToken, getUserIdFromToken } = require('../utils/auth');
const { unauthorized, forbidden } = require('../utils/http');

// Resolves the logged-in user (or null) from the Authorization header.
function currentUser(req) {
  const token = getBearerToken(req);
  if (!token) return null;
  const userId = getUserIdFromToken(token);
  if (!userId) return null;
  const users = db.get('users');
  return users.find(u => u.id === userId) || null;
}

// Use inside a route handler: `const user = requireAuth(req, res); if (!user) return;`
function requireAuth(req, res) {
  const user = currentUser(req);
  if (!user) { unauthorized(res, 'يجب تسجيل الدخول / Login required'); return null; }
  return user;
}

function requireAdmin(req, res) {
  const user = requireAuth(req, res);
  if (!user) return null;
  if (user.role !== 'admin') { forbidden(res, 'صلاحيات المدير مطلوبة / Admin access required'); return null; }
  return user;
}

// Approved sellers only (role is switched to 'seller' when an admin approves the application).
function requireSeller(req, res) {
  const user = requireAuth(req, res);
  if (!user) return null;
  if (user.role !== 'seller' || !user.seller || user.seller.status !== 'approved') {
    forbidden(res, 'حساب البائع غير مفعّل / seller account is not approved');
    return null;
  }
  return user;
}

module.exports = { currentUser, requireAuth, requireAdmin, requireSeller };
