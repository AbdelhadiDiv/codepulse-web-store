'use strict';
const db = require('../db');

function numOrDefault(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function getMarketplaceConfig() {
  const s = db.get('settings') || {};
  const usdToDzdRate = numOrDefault(s.botUsdToDzdRate, numOrDefault(s.usdToDzdRate, 250)) > 0
    ? numOrDefault(s.botUsdToDzdRate, numOrDefault(s.usdToDzdRate, 250))
    : 250;
  const buyerFeePercent = Math.min(25, Math.max(0, numOrDefault(s.buyerFeePercent, 3)));
  const sellerCommissionPercent = Math.min(50, Math.max(0, numOrDefault(s.sellerCommissionPercent, 10)));
  const escrowHoldHours = Math.min(720, Math.max(0, numOrDefault(s.escrowHoldHours, 24)));
  const withdrawalFeePercent = Math.min(25, Math.max(0, numOrDefault(s.withdrawalFeePercent, 2)));
  const minWithdrawalDzd = Math.max(100, Math.round(numOrDefault(s.minWithdrawalDzd, 1000)));
  const proPlanPriceDzd = Math.max(0, Math.round(numOrDefault(s.proPlanPriceDzd, 3000)));
  const proCommissionPercent = Math.min(50, Math.max(0, numOrDefault(s.proCommissionPercent, 6)));
  const vipPlanPriceDzd = Math.max(0, Math.round(numOrDefault(s.vipPlanPriceDzd, 7000)));
  const vipCommissionPercent = Math.min(50, Math.max(0, numOrDefault(s.vipCommissionPercent, 4)));
  const boostPricePerDayDzd = Math.max(0, Math.round(numOrDefault(s.boostPricePerDayDzd, 200)));
  return {
    usdToDzdRate,
    buyerFeePercent,
    sellerCommissionPercent,
    escrowHoldHours,
    withdrawalFeePercent,
    minWithdrawalDzd,
    proPlanPriceDzd,
    proCommissionPercent,
    vipPlanPriceDzd,
    vipCommissionPercent,
    boostPricePerDayDzd,
  };
}

function getEffectiveSellerTier(user) {
  const sl = user && user.seller;
  if (!sl || sl.status !== 'approved') return 'free';
  const tier = sl.tier || 'free';
  if (tier === 'free') return 'free';
  if (sl.tierExpiresAt && new Date(sl.tierExpiresAt).getTime() <= Date.now()) return 'free';
  return tier === 'vip' ? 'vip' : (tier === 'pro' ? 'pro' : 'free');
}

function getSellerCommissionPercent(user, cfgOverride) {
  const cfg = cfgOverride || getMarketplaceConfig();
  const tier = getEffectiveSellerTier(user);
  if (tier === 'vip') return cfg.vipCommissionPercent;
  if (tier === 'pro') return cfg.proCommissionPercent;
  return cfg.sellerCommissionPercent;
}

function pushNotification(userId, title, message, link) {
  if (!userId) return null;
  const list = db.get('notifications') || [];
  const item = {
    id: db.nextId('notifications', 'NTF-'),
    userId,
    title: String(title || '').slice(0, 120),
    message: String(message || '').slice(0, 300),
    link: link || '#/account',
    read: false,
    createdAt: new Date().toISOString(),
  };
  list.push(item);
  db.set('notifications', list.slice(-1000));
  return item;
}

function computeBuyerFee(subtotal, settingsOverride) {
  const cfg = settingsOverride
    ? { buyerFeePercent: Math.min(25, Math.max(0, numOrDefault(settingsOverride.buyerFeePercent, 3))) }
    : getMarketplaceConfig();
  const base = Math.max(0, Math.round(Number(subtotal) || 0));
  const buyerFee = Math.round((base * cfg.buyerFeePercent) / 100);
  return {
    subtotal: base,
    buyerFeePercent: cfg.buyerFeePercent,
    buyerFee,
    total: base + buyerFee,
  };
}

function ensureUserWalletFields(user) {
  if (!Number.isFinite(Number(user.walletAvailable))) user.walletAvailable = 0;
  if (!Number.isFinite(Number(user.walletEscrow))) user.walletEscrow = 0;
  user.walletAvailable = Math.max(0, Math.round(Number(user.walletAvailable)));
  user.walletEscrow = Math.max(0, Math.round(Number(user.walletEscrow)));
  return user;
}

function recordWalletTx(tx) {
  const list = db.get('walletTransactions') || [];
  const entry = {
    id: db.nextId('walletTransactions', 'WTX-'),
    currency: 'DZD',
    status: 'completed',
    fee: 0,
    netAmount: tx.amount,
    orderId: null,
    reference: '',
    receiptImage: null,
    note: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...tx,
  };
  list.push(entry);
  db.set('walletTransactions', list);
  return entry;
}

function releaseEscrowEntryInternal(entry, escrows, users, reasonNote) {
  if (!entry || entry.status !== 'held') return false;
  const userIdx = users.findIndex(u => u.id === entry.sellerId);
  if (userIdx === -1) return false;

  ensureUserWalletFields(users[userIdx]);
  const releaseAmt = Math.max(0, Math.round(Number(entry.netAmount) || 0));
  users[userIdx].walletEscrow = Math.max(0, users[userIdx].walletEscrow - releaseAmt);
  users[userIdx].walletAvailable += releaseAmt;

  const now = new Date().toISOString();
  entry.status = 'released';
  entry.releasedAt = now;
  entry.releaseNote = reasonNote || '';

  recordWalletTx({
    userId: entry.sellerId,
    type: 'escrow_release',
    amount: releaseAmt,
    fee: 0,
    netAmount: releaseAmt,
    status: 'completed',
    orderId: entry.orderId,
    note: reasonNote || 'Escrow released to available balance',
  });
  pushNotification(
    entry.sellerId,
    'تم تحرير أرباح الضمان / Escrow Released',
    `+${releaseAmt} DZD (${entry.orderId})`,
    '#/account'
  );
  return true;
}

function releaseDueEscrows() {
  const escrows = db.get('escrowEntries') || [];
  const users = db.get('users') || [];
  const nowMs = Date.now();
  let releasedCount = 0;

  for (const entry of escrows) {
    if (entry.status === 'held' && !entry.frozen && new Date(entry.releaseAt).getTime() <= nowMs) {
      if (releaseEscrowEntryInternal(entry, escrows, users, 'Automatic escrow release')) {
        releasedCount++;
      }
    }
  }
  if (releasedCount > 0) {
    db.set('escrowEntries', escrows);
    db.set('users', users);
  }
  return releasedCount;
}

function creditOrderEscrow(orderId) {
  const orders = db.get('orders') || [];
  const orderIdx = orders.findIndex(o => o.id === orderId);
  if (orderIdx === -1) return { credited: false, reason: 'order_not_found' };
  const order = orders[orderIdx];
  if (order.status !== 'completed') return { credited: false, reason: 'not_completed' };
  if (order.escrowCreditedAt) return { credited: true, alreadyCredited: true };

  const cfg = getMarketplaceConfig();
  const escrows = db.get('escrowEntries') || [];
  const users = db.get('users') || [];

  const sellerTotals = {};
  for (const item of (order.items || [])) {
    if (!item.sellerId) continue;
    sellerTotals[item.sellerId] = (sellerTotals[item.sellerId] || 0) + (Number(item.lineTotal) || 0);
  }

  const now = new Date();
  const releaseAt = new Date(now.getTime() + cfg.escrowHoldHours * 3600 * 1000).toISOString();
  let createdEntries = 0;

  for (const [sellerId, grossAmount] of Object.entries(sellerTotals)) {
    if (escrows.some(e => e.orderId === order.id && e.sellerId === sellerId)) continue;
    const uIdx = users.findIndex(u => u.id === sellerId);
    if (uIdx === -1) continue;
    ensureUserWalletFields(users[uIdx]);

    const sellerCommPercent = getSellerCommissionPercent(users[uIdx], cfg);
    const commissionAmount = Math.round((grossAmount * sellerCommPercent) / 100);
    const netAmount = Math.max(0, grossAmount - commissionAmount);
    const immediate = cfg.escrowHoldHours <= 0;

    const entry = {
      id: db.nextId('escrowEntries', 'ESC-'),
      orderId: order.id,
      sellerId,
      buyerId: order.userId || null,
      grossAmount,
      commissionPercent: sellerCommPercent,
      commissionAmount,
      netAmount,
      status: immediate ? 'released' : 'held',
      releaseAt,
      releasedAt: immediate ? now.toISOString() : null,
      createdAt: now.toISOString(),
    };
    escrows.push(entry);

    if (immediate) {
      users[uIdx].walletAvailable += netAmount;
      recordWalletTx({
        userId: sellerId,
        type: 'escrow_release',
        amount: netAmount,
        fee: commissionAmount,
        netAmount,
        status: 'completed',
        orderId: order.id,
        note: 'Instant seller payout (0h escrow)',
      });
    } else {
      users[uIdx].walletEscrow += netAmount;
      recordWalletTx({
        userId: sellerId,
        type: 'escrow_hold',
        amount: netAmount,
        fee: commissionAmount,
        netAmount,
        status: 'pending',
        orderId: order.id,
        note: `Held in escrow until ${releaseAt}`,
      });
    }
    createdEntries++;
  }

  orders[orderIdx].escrowCreditedAt = now.toISOString();
  if (createdEntries > 0) {
    db.set('escrowEntries', escrows);
    db.set('users', users);
  }
  db.set('orders', orders);
  return { credited: true, createdEntries };
}

function refundOrderEscrow(orderId) {
  const orders = db.get('orders') || [];
  const orderIdx = orders.findIndex(o => o.id === orderId);
  if (orderIdx === -1) return { refunded: false };
  const order = orders[orderIdx];
  const users = db.get('users') || [];
  const escrows = db.get('escrowEntries') || [];
  let changedUsers = false;
  let changedEscrows = false;

  for (const entry of escrows) {
    if (entry.orderId === order.id && entry.status === 'held') {
      const sIdx = users.findIndex(u => u.id === entry.sellerId);
      if (sIdx !== -1) {
        ensureUserWalletFields(users[sIdx]);
        users[sIdx].walletEscrow = Math.max(0, users[sIdx].walletEscrow - entry.netAmount);
        changedUsers = true;
      }
      entry.status = 'refunded';
      entry.releasedAt = new Date().toISOString();
      changedEscrows = true;
    }
  }

  if (order.paymentMethod === 'wallet' && order.userId && !order.walletRefundedAt) {
    const bIdx = users.findIndex(u => u.id === order.userId);
    if (bIdx !== -1) {
      ensureUserWalletFields(users[bIdx]);
      const refundAmt = Math.max(0, Math.round(Number(order.total) || 0));
      users[bIdx].walletAvailable += refundAmt;
      orders[orderIdx].walletRefundedAt = new Date().toISOString();
      changedUsers = true;
      recordWalletTx({
        userId: order.userId,
        type: 'refund',
        amount: refundAmt,
        netAmount: refundAmt,
        status: 'completed',
        orderId: order.id,
        note: 'Order refunded to wallet',
      });
    }
  }

  if (changedEscrows) db.set('escrowEntries', escrows);
  if (changedUsers) db.set('users', users);
  db.set('orders', orders);
  return { refunded: true };
}

function releaseEscrowEntry(entryId, reasonNote) {
  const escrows = db.get('escrowEntries') || [];
  const users = db.get('users') || [];
  const entry = escrows.find(e => e.id === entryId);
  if (!entry) return { ok: false, error: 'سجل الضمان غير موجود / escrow entry not found' };
  if (entry.status !== 'held') return { ok: false, error: 'الضمان محرر مسبقاً أو مسترد / escrow is not held' };

  releaseEscrowEntryInternal(entry, escrows, users, reasonNote || 'Manual release');
  db.set('escrowEntries', escrows);
  db.set('users', users);
  return { ok: true, entry };
}

function releaseEscrowsForOrder(orderId, reasonNote, allowFrozen = false) {
  const escrows = db.get('escrowEntries') || [];
  const users = db.get('users') || [];
  let count = 0;
  for (const entry of escrows) {
    if (entry.orderId === orderId && entry.status === 'held' && (!entry.frozen || allowFrozen)) {
      entry.frozen = false;
      if (releaseEscrowEntryInternal(entry, escrows, users, reasonNote)) count++;
    }
  }
  if (count > 0) {
    db.set('escrowEntries', escrows);
    db.set('users', users);
  }
  return count;
}

function payOrderWithWallet(userId, amount, orderId) {
  releaseDueEscrows();
  const users = db.get('users') || [];
  const idx = users.findIndex(u => u.id === userId);
  if (idx === -1) return { ok: false, error: 'المستخدم غير موجود / user not found' };
  ensureUserWalletFields(users[idx]);
  const needed = Math.max(0, Math.round(Number(amount) || 0));
  if (users[idx].walletAvailable < needed) {
    return {
      ok: false,
      error: `رصيد المحفظة غير كافٍ (المتوفر ${users[idx].walletAvailable} د.ج، المطلوب ${needed} د.ج) / insufficient wallet balance`,
    };
  }
  users[idx].walletAvailable -= needed;
  db.set('users', users);
  recordWalletTx({
    userId,
    type: 'purchase',
    amount: needed,
    netAmount: needed,
    status: 'completed',
    orderId,
    note: `Paid order ${orderId} from internal wallet`,
  });
  return { ok: true, walletAvailable: users[idx].walletAvailable };
}

function requestTopUp(userId, body) {
  const amount = Math.round(Number(body.amount));
  if (!Number.isFinite(amount) || amount < 100 || amount > 10000000) {
    return { ok: false, error: 'مبلغ الشحن يجب أن يكون 100 د.ج على الأقل / top-up amount must be at least 100 DZD' };
  }
  const allowedMethods = ['baridimob', 'ccp', 'binance_usdt', 'flexy', 'bank'];
  const method = String(body.method || 'baridimob').trim();
  if (!allowedMethods.includes(method)) {
    return { ok: false, error: 'وسيلة شحن غير صالحة / invalid top-up method' };
  }
  const reference = String(body.reference || '').trim().slice(0, 120);
  if (!reference) {
    return { ok: false, error: 'مرجع العملية أو رقم التحويل مطلوب / transaction reference is required' };
  }

  const tx = recordWalletTx({
    userId,
    type: 'topup',
    amount,
    netAmount: amount,
    status: 'pending',
    reference,
    note: `${method}: ${String(body.note || '').trim().slice(0, 200)}`,
    method,
    receiptImage: body.receiptImage || null,
  });
  return { ok: true, transaction: tx };
}

function reviewTopUp(txId, status, note) {
  if (!['completed', 'rejected'].includes(status)) {
    return { ok: false, error: 'status must be completed or rejected' };
  }
  const list = db.get('walletTransactions') || [];
  const idx = list.findIndex(t => t.id === txId && t.type === 'topup');
  if (idx === -1) return { ok: false, error: 'طلب الشحن غير موجود / top-up request not found' };
  if (list[idx].status !== 'pending') {
    return { ok: false, error: 'تمت مراجعة هذا الطلب مسبقاً / top-up already reviewed' };
  }

  list[idx].status = status;
  list[idx].updatedAt = new Date().toISOString();
  if (note) list[idx].adminNote = String(note).slice(0, 300);

  if (status === 'completed') {
    const users = db.get('users') || [];
    const uIdx = users.findIndex(u => u.id === list[idx].userId);
    if (uIdx !== -1) {
      ensureUserWalletFields(users[uIdx]);
      users[uIdx].walletAvailable += list[idx].amount;
      db.set('users', users);
    }
    pushNotification(list[idx].userId, 'تم اعتماد شحن المحفظة / Top-Up Approved', `+${list[idx].amount} DZD`, '#/account');
  } else {
    pushNotification(list[idx].userId, 'تم رفض طلب الشحن / Top-Up Rejected', `${list[idx].amount} DZD`, '#/account');
  }
  db.set('walletTransactions', list);
  return { ok: true, transaction: list[idx] };
}

function requestWithdrawal(user, body) {
  releaseDueEscrows();
  const cfg = getMarketplaceConfig();
  const amount = Math.round(Number(body.amount));
  if (!Number.isFinite(amount) || amount < cfg.minWithdrawalDzd) {
    return {
      ok: false,
      error: `الحد الأدنى للسحب هو ${cfg.minWithdrawalDzd} د.ج / minimum withdrawal is ${cfg.minWithdrawalDzd} DZD`,
    };
  }
  const allowedMethods = ['baridimob', 'ccp', 'binance_usdt'];
  const method = String(body.method || '').trim();
  if (!allowedMethods.includes(method)) {
    return { ok: false, error: 'طريقة السحب غير صالحة / invalid withdrawal method' };
  }
  const accountDetails = String(body.accountDetails || '').trim().slice(0, 180);
  if (accountDetails.length < 4) {
    return { ok: false, error: 'أدخل بيانات الحساب المستلم (RIP / CCP / Binance ID) / account details are required' };
  }

  const users = db.get('users') || [];
  const uIdx = users.findIndex(u => u.id === user.id);
  if (uIdx === -1) return { ok: false, error: 'المستخدم غير موجود' };
  ensureUserWalletFields(users[uIdx]);
  if (users[uIdx].walletAvailable < amount) {
    return { ok: false, error: 'المبلغ المطلوب يتجاوز رصيدك المتاح / insufficient available balance' };
  }

  const feeAmount = Math.round((amount * cfg.withdrawalFeePercent) / 100);
  const netPayout = Math.max(0, amount - feeAmount);
  const usdEquivalent = Number((netPayout / cfg.usdToDzdRate).toFixed(2));

  users[uIdx].walletAvailable -= amount;
  db.set('users', users);

  const tx = recordWalletTx({
    userId: user.id,
    type: 'withdrawal',
    amount,
    fee: feeAmount,
    netAmount: netPayout,
    status: 'pending',
    reference: accountDetails,
    note: `${method} payout`,
  });

  const withdrawals = db.get('withdrawals') || [];
  const w = {
    id: db.nextId('withdrawals', 'WDR-'),
    userId: user.id,
    userName: user.name,
    storeName: (user.seller && user.seller.storeName) || user.name,
    method,
    accountDetails,
    amount,
    feePercent: cfg.withdrawalFeePercent,
    feeAmount,
    netPayout,
    usdEquivalent,
    status: 'pending',
    walletTxId: tx.id,
    adminNote: '',
    createdAt: new Date().toISOString(),
    reviewedAt: null,
  };
  withdrawals.push(w);
  db.set('withdrawals', withdrawals);

  return { ok: true, withdrawal: w, walletAvailable: users[uIdx].walletAvailable };
}

function reviewWithdrawal(withdrawalId, status, note) {
  if (!['approved', 'rejected'].includes(status)) {
    return { ok: false, error: 'status must be approved or rejected' };
  }
  const withdrawals = db.get('withdrawals') || [];
  const idx = withdrawals.findIndex(w => w.id === withdrawalId);
  if (idx === -1) return { ok: false, error: 'طلب السحب غير موجود / withdrawal not found' };
  if (withdrawals[idx].status !== 'pending') {
    return { ok: false, error: 'تمت مراجعة طلب السحب مسبقاً / withdrawal already reviewed' };
  }

  const w = withdrawals[idx];
  w.status = status;
  w.reviewedAt = new Date().toISOString();
  w.adminNote = String(note || '').slice(0, 300);

  const txs = db.get('walletTransactions') || [];
  const txIdx = txs.findIndex(t => t.id === w.walletTxId);
  if (txIdx !== -1) {
    txs[txIdx].status = status === 'approved' ? 'completed' : 'rejected';
    txs[txIdx].updatedAt = w.reviewedAt;
    if (w.adminNote) txs[txIdx].adminNote = w.adminNote;
    db.set('walletTransactions', txs);
  }

  if (status === 'rejected') {
    const users = db.get('users') || [];
    const uIdx = users.findIndex(u => u.id === w.userId);
    if (uIdx !== -1) {
      ensureUserWalletFields(users[uIdx]);
      users[uIdx].walletAvailable += w.amount;
      db.set('users', users);
    }
    pushNotification(w.userId, 'تم رفض طلب السحب وإرجاع الرصيد / Withdrawal Rejected', `+${w.amount} DZD refunded`, '#/account');
  } else {
    pushNotification(w.userId, 'تم تحويل أرباح السحب / Withdrawal Approved', `${w.netPayout} DZD ($${w.usdEquivalent})`, '#/account');
  }

  db.set('withdrawals', withdrawals);
  return { ok: true, withdrawal: w };
}

function getUserWalletSummary(userId) {
  releaseDueEscrows();
  const cfg = getMarketplaceConfig();
  const users = db.get('users') || [];
  const user = users.find(u => u.id === userId);
  if (!user) return null;
  ensureUserWalletFields(user);

  const transactions = (db.get('walletTransactions') || [])
    .filter(t => t.userId === userId)
    .slice()
    .reverse();
  const escrowEntries = (db.get('escrowEntries') || [])
    .filter(e => e.sellerId === userId || e.buyerId === userId)
    .slice()
    .reverse();
  const withdrawals = (db.get('withdrawals') || [])
    .filter(w => w.userId === userId)
    .slice()
    .reverse();

  return {
    walletAvailable: user.walletAvailable,
    walletEscrow: user.walletEscrow,
    config: cfg,
    transactions,
    escrowEntries,
    withdrawals,
  };
}

function getAdminFinanceSummary() {
  releaseDueEscrows();
  const cfg = getMarketplaceConfig();
  const users = db.get('users') || [];
  const orders = db.get('orders') || [];
  const escrows = (db.get('escrowEntries') || []).slice().reverse();
  const withdrawals = (db.get('withdrawals') || []).slice().reverse();
  const topups = (db.get('walletTransactions') || [])
    .filter(t => t.type === 'topup')
    .map(t => {
      const u = users.find(usr => usr.id === t.userId);
      return { ...t, userName: u ? u.name : t.userId, userEmail: u ? u.email : '' };
    })
    .reverse();

  const validOrders = orders.filter(o => o.status !== 'cancelled' && o.status !== 'refunded');
  const totalBuyerFees = validOrders.reduce((s, o) => s + (Number(o.buyerFee) || 0), 0);
  const totalSellerCommissions = escrows
    .filter(e => e.status !== 'refunded')
    .reduce((s, e) => s + (Number(e.commissionAmount) || 0), 0);
  const totalWithdrawalFees = withdrawals
    .filter(w => w.status === 'approved')
    .reduce((s, w) => s + (Number(w.feeAmount) || 0), 0);
  const totalPlanAndBoostRevenue = (db.get('walletTransactions') || [])
    .filter(t => (t.type === 'plan_upgrade' || t.type === 'product_boost') && t.status === 'completed')
    .reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const heldEscrowTotal = escrows
    .filter(e => e.status === 'held')
    .reduce((s, e) => s + (Number(e.netAmount) || 0), 0);

  const disputes = orders.filter(o => o.dispute && o.dispute.status === 'open').map(o => ({
    orderId: o.id,
    total: o.total,
    customerName: o.customer ? o.customer.name : '',
    reason: o.dispute.reason,
    openedAt: o.dispute.openedAt,
  })).reverse();

  return {
    config: cfg,
    topups,
    withdrawals,
    escrows,
    disputes,
    stats: {
      totalBuyerFees,
      totalSellerCommissions,
      totalWithdrawalFees,
      totalPlanAndBoostRevenue,
      platformRevenue: totalBuyerFees + totalSellerCommissions + totalWithdrawalFees + totalPlanAndBoostRevenue,
      heldEscrowTotal,
      pendingTopUpsCount: topups.filter(t => t.status === 'pending').length,
      pendingWithdrawalsCount: withdrawals.filter(w => w.status === 'pending').length,
      openDisputesCount: disputes.length,
    },
  };
}

function upgradeSellerPlan(user, tier) {
  if (!['pro', 'vip'].includes(tier)) {
    return { ok: false, error: 'الباقة يجب أن تكون pro أو vip / tier must be pro or vip' };
  }
  const cfg = getMarketplaceConfig();
  const cost = tier === 'vip' ? cfg.vipPlanPriceDzd : cfg.proPlanPriceDzd;
  const users = db.get('users') || [];
  const idx = users.findIndex(u => u.id === user.id);
  if (idx === -1 || !users[idx].seller || users[idx].seller.status !== 'approved') {
    return { ok: false, error: 'يتطلب حساب بائع معتمد / approved seller required' };
  }
  ensureUserWalletFields(users[idx]);
  if (users[idx].walletAvailable < cost) {
    return { ok: false, error: `رصيد المحفظة غير كافٍ (المطلوب ${cost} د.ج) / insufficient wallet balance (${cost} DZD)` };
  }
  users[idx].walletAvailable -= cost;
  const now = Date.now();
  const baseMs = users[idx].seller.tier === tier && users[idx].seller.tierExpiresAt
    ? Math.max(now, new Date(users[idx].seller.tierExpiresAt).getTime())
    : now;
  const expiresAt = new Date(baseMs + 30 * 24 * 3600 * 1000).toISOString();
  users[idx].seller.tier = tier;
  users[idx].seller.tierExpiresAt = expiresAt;
  db.set('users', users);

  recordWalletTx({
    userId: user.id,
    type: 'plan_upgrade',
    amount: cost,
    netAmount: cost,
    status: 'completed',
    note: `Seller ${tier.toUpperCase()} plan (30 days)`,
  });
  pushNotification(user.id, `تم تفعيل باقة ${tier.toUpperCase()} / Plan Activated`, `عمولتك المخفضة سارية حتى ${expiresAt.slice(0, 10)}`, '#/account');
  return { ok: true, tier, tierExpiresAt: expiresAt, walletAvailable: users[idx].walletAvailable, seller: users[idx].seller };
}

function boostSellerProduct(user, productId, rawDays) {
  const days = Math.floor(Number(rawDays));
  if (!Number.isFinite(days) || days < 1 || days > 60) {
    return { ok: false, error: 'مدة الترويج بين 1 و 60 يوماً / boost days must be 1-60' };
  }
  const cfg = getMarketplaceConfig();
  const cost = days * cfg.boostPricePerDayDzd;
  const products = db.get('products') || [];
  const pIdx = products.findIndex(p => p.id === productId && p.sellerId === user.id);
  if (pIdx === -1) return { ok: false, error: 'المنتج غير موجود / product not found' };
  if ((products[pIdx].status || 'approved') !== 'approved') {
    return { ok: false, error: 'يجب اعتماد المنتج أولاً قبل الترويج / product must be approved first' };
  }

  const users = db.get('users') || [];
  const uIdx = users.findIndex(u => u.id === user.id);
  if (uIdx === -1) return { ok: false, error: 'المستخدم غير موجود' };
  ensureUserWalletFields(users[uIdx]);
  if (users[uIdx].walletAvailable < cost) {
    return { ok: false, error: `رصيد المحفظة غير كافٍ (المطلوب ${cost} د.ج) / insufficient wallet balance (${cost} DZD)` };
  }

  users[uIdx].walletAvailable -= cost;
  db.set('users', users);

  const now = Date.now();
  const baseMs = products[pIdx].boostedUntil ? Math.max(now, new Date(products[pIdx].boostedUntil).getTime()) : now;
  const boostedUntil = new Date(baseMs + days * 24 * 3600 * 1000).toISOString();
  products[pIdx].boostedUntil = boostedUntil;
  db.set('products', products);

  recordWalletTx({
    userId: user.id,
    type: 'product_boost',
    amount: cost,
    netAmount: cost,
    status: 'completed',
    note: `Boosted ${products[pIdx].nameAr} for ${days} day(s)`,
  });
  pushNotification(user.id, 'تم ترويج منتجك / Product Boosted', `${products[pIdx].nameAr} (${days}d)`, '#/account');
  return { ok: true, product: products[pIdx], boostedUntil, cost, walletAvailable: users[uIdx].walletAvailable };
}

module.exports = {
  getMarketplaceConfig,
  getEffectiveSellerTier,
  getSellerCommissionPercent,
  pushNotification,
  computeBuyerFee,
  releaseDueEscrows,
  creditOrderEscrow,
  refundOrderEscrow,
  releaseEscrowEntry,
  releaseEscrowsForOrder,
  payOrderWithWallet,
  requestTopUp,
  reviewTopUp,
  requestWithdrawal,
  reviewWithdrawal,
  getUserWalletSummary,
  getAdminFinanceSummary,
  upgradeSellerPlan,
  boostSellerProduct,
};
