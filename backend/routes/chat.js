'use strict';
const db = require('../db');
const { ok, created, badRequest, forbidden, readBody } = require('../utils/http');
const { requireAuth } = require('../middleware/auth');
const walletService = require('../services/walletService');

function cleanText(v, max) {
  return String(v === undefined || v === null ? '' : v).replace(/\r/g, '').trim().slice(0, max);
}

function threadKey(a, b) {
  return [String(a), String(b)].sort().join('::');
}

function listThreads(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  const msgs = db.get('directMessages') || [];
  const users = db.get('users') || [];
  const isAdmin = user.role === 'admin';

  const byThread = new Map();
  for (const m of msgs) {
    const involved =
      m.senderId === user.id ||
      m.recipientId === user.id ||
      (isAdmin && (m.recipientId === 'store_admin' || m.senderId === 'store_admin'));
    if (!involved) continue;
    const key = m.threadKey || threadKey(m.senderId, m.recipientId);
    const prev = byThread.get(key);
    if (!prev || new Date(m.createdAt) >= new Date(prev.lastMessageAt)) {
      const peerId = m.senderId === user.id || (isAdmin && m.senderId === 'store_admin')
        ? m.recipientId
        : m.senderId;
      const peerUser = peerId === 'store_admin'
        ? users.find(u => u.role === 'admin')
        : users.find(u => u.id === peerId);
      byThread.set(key, {
        threadKey: key,
        peerId,
        peerName: peerId === 'store_admin'
          ? 'CodePulse'
          : ((peerUser && peerUser.seller && peerUser.seller.storeName) || (peerUser && peerUser.name) || m.senderName || 'User'),
        peerAvatar: (peerUser && peerUser.avatar) || (peerId === 'store_admin' ? 'codepulse-logo.jpg' : ''),
        productId: m.productId || (prev && prev.productId) || null,
        productName: m.productName || (prev && prev.productName) || '',
        lastMessage: m.text,
        lastMessageAt: m.createdAt,
        unreadCount: 0,
      });
    }
  }

  for (const m of msgs) {
    const isForMe = m.recipientId === user.id || (isAdmin && m.recipientId === 'store_admin');
    if (isForMe && !m.read) {
      const key = m.threadKey || threadKey(m.senderId, m.recipientId);
      const t = byThread.get(key);
      if (t) t.unreadCount += 1;
    }
  }

  const items = Array.from(byThread.values()).sort(
    (a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime()
  );
  ok(res, { items });
}

function getMessages(req, res, query) {
  const user = requireAuth(req, res);
  if (!user) return;
  const peerId = String((query && query.peerId) || '').trim();
  if (!peerId) return badRequest(res, 'peerId is required');

  const isAdmin = user.role === 'admin';
  const myEffectiveId = isAdmin && peerId !== 'store_admin' ? user.id : user.id;
  const msgs = db.get('directMessages') || [];

  let changed = false;
  const items = msgs.filter(m => {
    const matchDirect =
      (m.senderId === myEffectiveId && m.recipientId === peerId) ||
      (m.senderId === peerId && m.recipientId === myEffectiveId);
    const matchAdminStore =
      isAdmin && (
        (m.senderId === peerId && m.recipientId === 'store_admin') ||
        (m.senderId === 'store_admin' && m.recipientId === peerId)
      );
    if (matchDirect || matchAdminStore) {
      if (!m.read && (m.recipientId === user.id || (isAdmin && m.recipientId === 'store_admin'))) {
        m.read = true;
        changed = true;
      }
      return true;
    }
    return false;
  });

  if (changed) db.set('directMessages', msgs);
  ok(res, { items });
}

async function sendMessage(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const peerId = String(body.peerId || 'store_admin').trim();
  const text = cleanText(body.text, 1000);
  if (!text) return badRequest(res, 'نص الرسالة مطلوب / Message text is required');
  if (peerId === user.id) return badRequest(res, 'لا يمكنك مراسلة نفسك / Cannot message yourself');

  const users = db.get('users') || [];
  let targetUser = null;
  if (peerId === 'store_admin') {
    targetUser = users.find(u => u.role === 'admin') || null;
  } else {
    targetUser = users.find(u => u.id === peerId) || null;
    if (!targetUser) return forbidden(res, 'المستلم غير موجود / Recipient not found');
  }

  const senderDisplay =
    (user.seller && user.seller.storeName) || user.name || 'User';
  const senderIdToStore = (user.role === 'admin' && peerId !== 'store_admin') ? 'store_admin' : user.id;

  const msgs = db.get('directMessages') || [];
  const item = {
    id: db.nextId('directMessages', 'DM-'),
    threadKey: threadKey(senderIdToStore, peerId),
    senderId: user.id,
    senderRole: user.role,
    senderName: senderDisplay,
    senderAvatar: user.avatar || '',
    recipientId: peerId,
    productId: body.productId ? String(body.productId) : null,
    productName: cleanText(body.productName || '', 120),
    text,
    read: false,
    createdAt: new Date().toISOString(),
  };
  msgs.push(item);
  db.set('directMessages', msgs);

  if (targetUser && targetUser.id !== user.id) {
    walletService.pushNotification(
      targetUser.id,
      `رسالة جديدة من ${senderDisplay}`,
      text.slice(0, 120),
      '#/account'
    );
  }

  created(res, { message: item });
}

module.exports = { listThreads, getMessages, sendMessage };
