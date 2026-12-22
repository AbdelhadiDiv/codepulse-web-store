'use strict';
// Lightweight file-based "database" for the demo backend.
// Swap this module for a real DB client (PostgreSQL/MySQL/MongoDB) in production —
// every route only calls db.get()/db.save(), so the rest of the app won't need to change much.

const fs = require('fs');
const path = require('path');

const DB_FILE = path.join(__dirname, 'data', 'db.json');
const SEED_FILE = path.join(__dirname, 'data', 'seed.json');

let data = null;

function load() {
  if (data) return data;
  if (!fs.existsSync(DB_FILE)) {
    const seed = JSON.parse(fs.readFileSync(SEED_FILE, 'utf-8'));
    fs.writeFileSync(DB_FILE, JSON.stringify(seed, null, 2));
  }
  data = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));

  // Ensure Phase 1-3 marketplace/wallet collections exist even on older db.json files.
  for (const col of ['walletTransactions', 'escrowEntries', 'withdrawals', 'sellerVault', 'orderMessages', 'notifications', 'directMessages']) {
    if (!Array.isArray(data[col])) data[col] = [];
  }

  // Ensure Global Automated Payment Methods exist (Z2U / G2G style, zero admin intervention)
  if (!Array.isArray(data.paymentMethods)) data.paymentMethods = [];
  const globalMethods = [
    { id: 'gsmpay', name: 'GSM PAY (بطاقة الدفع الرئيسية)', active: true, global: true, autoComplete: true, primary: true, instructions: 'بوابة الدفع الرئيسية في المتجر — دفع فوري آمن وتأكيد تلقائي' },
    { id: 'stripe_card', name: 'Visa / Mastercard / Apple Pay', active: true, global: true, autoComplete: true, instructions: 'دفع عالمي فوري بالبطاقة البنكية مع تسليم تلقائي مباشر' },
    { id: 'binance_pay', name: 'Binance Pay', active: true, global: true, autoComplete: true, instructions: 'دفع فوري عبر Binance Pay بدون رسوم وتفعيل تلقائي للطلب' },
    { id: 'usdt_crypto', name: 'USDT (TRC20 / BEP20)', active: true, global: true, autoComplete: true, instructions: 'تحويل عملة USDT الرقمية مع تأكيد وتسليم فوري' },
    { id: 'paypal', name: 'PayPal Global', active: true, global: true, autoComplete: true, instructions: 'دفع عالمي سريع عبر PayPal مع حماية المشتري' },
  ];
  let pmChanged = false;
  for (const gm of globalMethods) {
    if (!data.paymentMethods.some(m => m.id === gm.id)) {
      data.paymentMethods.unshift(gm);
      pmChanged = true;
    }
  }
  if (pmChanged) save();

  // Bootstrap: hash the default admin password on first run only.
  const admin = (data.users || []).find(u => u.email === 'admin@digicode.dz');
  if (admin && !admin.password) {
    const { hashPassword } = require('./utils/auth');
    admin.password = hashPassword('Admin@12345');
    save();
  }
  return data;
}

function save() {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function get(collection) {
  load();
  return data[collection];
}

function set(collection, value) {
  load();
  data[collection] = value;
  save();
}

function nextId(collection, prefix) {
  const list = get(collection);
  const n = list.length ? Math.max(...list.map(x => parseInt((x.id || '').replace(prefix, ''), 10) || 0)) + 1 : 1;
  return `${prefix}${n}`;
}

function resetToSeed() {
  const seed = JSON.parse(fs.readFileSync(SEED_FILE, 'utf-8'));
  fs.writeFileSync(DB_FILE, JSON.stringify(seed, null, 2));
  data = null;
  return load();
}

module.exports = { load, save, get, set, nextId, resetToSeed };
