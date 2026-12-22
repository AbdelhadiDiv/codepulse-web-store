'use strict';
const db = require('../db');
const { ok } = require('../utils/http');
const { requireAdmin } = require('../middleware/auth');
const { ORDER_STATUSES } = require('./orders');
const walletService = require('../services/walletService');

// A single "everything" endpoint for the admin dashboard: KPIs, a revenue trend,
// order/payment-method breakdowns, top products, low-stock alerts, and recent activity.
function dashboard(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;

  const orders = db.get('orders');
  const products = db.get('products');
  const users = db.get('users').filter(u => u.role !== 'admin');

  const activeOrders = orders.filter(o => o.status !== 'cancelled' && o.status !== 'refunded');
  const revenue = activeOrders.reduce((sum, o) => sum + o.total, 0);

  // Revenue for the last 14 days, one bucket per day (for a simple trend chart).
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    days.push(d.toISOString().slice(0, 10));
  }
  const revenueTrend = days.map(date => ({
    date,
    total: activeOrders
      .filter(o => (o.createdAt || '').slice(0, 10) === date)
      .reduce((s, o) => s + o.total, 0),
  }));

  const ordersByStatus = ORDER_STATUSES.reduce((acc, s) => {
    acc[s] = orders.filter(o => o.status === s).length;
    return acc;
  }, {});

  const paymentMethodBreakdown = {};
  orders.forEach(o => {
    const key = o.paymentMethod || 'none';
    paymentMethodBreakdown[key] = (paymentMethodBreakdown[key] || 0) + 1;
  });

  // Best sellers by revenue, computed from actual order line items (not just product.reviews).
  const productStats = {};
  orders.forEach(o => {
    (o.items || []).forEach(li => {
      if (!productStats[li.productId]) productStats[li.productId] = { productId: li.productId, name: li.name, qty: 0, revenue: 0 };
      productStats[li.productId].qty += li.qty;
      productStats[li.productId].revenue += li.lineTotal;
    });
  });
  const topProducts = Object.values(productStats).sort((a, b) => b.revenue - a.revenue).slice(0, 5);

  const pendingProducts = products.filter(p => p.status === 'pending').length;
  const pendingSellers = db.get('users').filter(u => u.seller && u.seller.status === 'pending').length;

  const LOW_STOCK_THRESHOLD = 5;
  const lowStockProducts = products
    .filter(p => p.stock <= LOW_STOCK_THRESHOLD)
    .sort((a, b) => a.stock - b.stock)
    .slice(0, 10)
    .map(p => ({ id: p.id, name: p.nameAr, stock: p.stock }));

  const recentCustomers = users.slice(-5).reverse().map(u => ({
    id: u.id, name: u.name, email: u.email, createdAt: u.createdAt,
  }));

  const finance = walletService.getAdminFinanceSummary().stats;

  ok(res, {
    kpis: {
      orders: orders.length,
      products: products.length,
      customers: users.length,
      revenue,
      awaitingVerification: ordersByStatus.awaiting_verification || 0,
      lowStockCount: products.filter(p => p.stock <= LOW_STOCK_THRESHOLD).length,
      pendingProducts,
      pendingSellers,
      platformRevenue: finance.platformRevenue,
      heldEscrowTotal: finance.heldEscrowTotal,
      pendingWithdrawalsCount: finance.pendingWithdrawalsCount,
      pendingTopUpsCount: finance.pendingTopUpsCount,
    },
    revenueTrend,
    ordersByStatus,
    paymentMethodBreakdown,
    topProducts,
    lowStockProducts,
    recentCustomers,
    recentOrders: orders.slice(-10).reverse(),
  });
}

function customers(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;

  const orders = db.get('orders');
  const users = db.get('users').filter(u => u.role !== 'admin');
  const items = users.map(u => {
    const userOrders = orders.filter(o => o.userId === u.id);
    // Flatten every line item this customer has ever ordered (product name + variant + qty),
    // most recent order first, so admins can see what a customer bought at a glance.
    const purchases = userOrders
      .slice()
      .reverse()
      .flatMap(o => (o.items || []).map(li => ({
        orderId: o.id, productId: li.productId, name: li.name, variant: li.variant, qty: li.qty,
      })));
    return {
      id: u.id, name: u.name, email: u.email, phone: u.phone || '', createdAt: u.createdAt,
      ordersCount: userOrders.length,
      totalSpent: userOrders.reduce((s, o) => s + o.total, 0),
      purchases,
    };
  });
  ok(res, { items });
}

function exportBackup(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const users = (db.get('users') || []).map(u => {
    const clone = { ...u };
    delete clone.password;
    delete clone.apiKeyHash;
    return clone;
  });
  const settings = { ...(db.get('settings') || {}) };
  delete settings.chargilySecretKey;
  delete settings.botApiKey;

  ok(res, {
    exportedAt: new Date().toISOString(),
    settings,
    categories: db.get('categories') || [],
    products: db.get('products') || [],
    users,
    orders: db.get('orders') || [],
    walletTransactions: db.get('walletTransactions') || [],
    escrowEntries: db.get('escrowEntries') || [],
    withdrawals: db.get('withdrawals') || [],
    reviews: db.get('reviews') || [],
    jobs: db.get('jobs') || [],
  });
}

module.exports = { dashboard, customers, exportBackup };
