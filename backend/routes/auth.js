'use strict';
const crypto = require('crypto');
const db = require('../db');
const { hashPassword, verifyPassword, createToken, getBearerToken, destroyToken } = require('../utils/auth');
const { ok, created, badRequest, unauthorized, notFound, tooManyRequests, readBody } = require('../utils/http');
const { currentUser, requireAuth } = require('../middleware/auth');
const { checkRateLimit, recordFailure, recordSuccess, clientIp } = require('../utils/rateLimiter');

function sanitizeAvatar(val) {
  if (typeof val !== 'string') return '';
  const s = val.trim();
  if (!s) return '';
  if (/^https?:\/\/\S{4,1000}$/i.test(s)) return s;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]{16,450000}$/i.test(s)) return s;
  return '';
}

function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone || '',
    avatar: u.avatar || '',
    authProvider: u.authProvider || 'email',
    telegramId: u.telegramId || null,
    telegramUsername: u.telegramUsername || '',
    role: u.role,
    createdAt: u.createdAt,
    seller: u.seller || null,
    walletAvailable: Math.max(0, Math.round(Number(u.walletAvailable) || 0)),
    walletEscrow: Math.max(0, Math.round(Number(u.walletEscrow) || 0)),
    apiKeyPrefix: u.apiKeyPrefix || null,
  };
}

function tooManyMessage(retryAfterMs) {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60000));
  return `محاولات كثيرة، حاول مرة أخرى بعد ${minutes} دقيقة / too many attempts, try again in ${minutes} minute(s)`;
}

async function register(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const { name, email, password } = body;
  if (!name || !email || !password) return badRequest(res, 'الاسم والبريد وكلمة المرور مطلوبة / name, email, password are required');
  if (password.length < 6) return badRequest(res, 'كلمة المرور يجب أن تكون 6 أحرف على الأقل / password must be at least 6 characters');

  const rlKey = `register:${clientIp(req)}`;
  const rl = checkRateLimit(rlKey);
  if (!rl.allowed) return tooManyRequests(res, tooManyMessage(rl.retryAfterMs));

  const users = db.get('users');
  if (users.some(u => u.email.toLowerCase() === email.toLowerCase())) {
    recordFailure(rlKey);
    return badRequest(res, 'هذا البريد الإلكتروني مسجل مسبقاً / email already registered');
  }
  const user = {
    id: db.nextId('users', 'u'),
    name, email, phone: body.phone || '',
    password: hashPassword(password),
    role: 'customer',
    createdAt: new Date().toISOString(),
  };
  users.push(user);
  db.set('users', users);
  recordSuccess(rlKey);

  const token = createToken(user.id);
  created(res, { token, user: publicUser(user) });
}

async function login(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const { email, password } = body;
  if (!email || !password) return badRequest(res, 'البريد وكلمة المرور مطلوبان / email and password are required');

  const rlKey = `login:${clientIp(req)}:${email.toLowerCase()}`;
  const rl = checkRateLimit(rlKey);
  if (!rl.allowed) return tooManyRequests(res, tooManyMessage(rl.retryAfterMs));

  const users = db.get('users');
  const user = users.find(u => u.email.toLowerCase() === (email || '').toLowerCase());
  if (!user || !verifyPassword(password, user.password)) {
    recordFailure(rlKey);
    return unauthorized(res, 'بيانات الدخول غير صحيحة / invalid email or password');
  }
  recordSuccess(rlKey);
  const token = createToken(user.id);
  ok(res, { token, user: publicUser(user) });
}

async function forgotPassword(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  if (!body.email) return badRequest(res, 'البريد الإلكتروني مطلوب / email is required');
  // Demo only: in production, generate a signed reset token and email it via a real mail provider.
  ok(res, { message: 'إذا كان البريد الإلكتروني مسجلاً، سيصلك رابط استعادة كلمة المرور / if the email exists, a reset link has been sent' });
}

function me(req, res) {
  const user = currentUser(req);
  if (!user) return unauthorized(res);
  ok(res, { user: publicUser(user) });
}

// Lets a logged-in customer update their own name/phone from the account page.
async function updateProfile(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const users = db.get('users');
  const idx = users.findIndex(u => u.id === user.id);
  if (idx === -1) return notFound(res);
  if (body.name !== undefined && body.name.trim()) users[idx].name = body.name.trim();
  if (body.phone !== undefined) users[idx].phone = body.phone;
  if (body.avatar !== undefined) users[idx].avatar = sanitizeAvatar(body.avatar);
  db.set('users', users);
  ok(res, { user: publicUser(users[idx]) });
}

function authProviders(req, res) {
  ok(res, {
    googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
    telegramBotUsername: (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '').trim(),
    telegramBotEnabled: Boolean((process.env.TELEGRAM_BOT_TOKEN || '').trim()),
  });
}

async function googleLogin(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  let email = (body.email || '').trim().toLowerCase();
  let name = (body.name || '').trim();
  let avatar = sanitizeAvatar(body.avatar || '');
  const idToken = (body.idToken || body.credential || '').trim();
  const configuredClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();

  if (configuredClientId && !idToken) {
    return badRequest(res, 'رمز التحقق من Google (idToken) مطلوب / Google credential is required');
  }

  if (idToken) {
    try {
      const resp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
      if (!resp.ok) return unauthorized(res, 'تعذر التحقق من رمز Google / Invalid Google token');
      const info = await resp.json();
      if (configuredClientId && info.aud !== configuredClientId) {
        return unauthorized(res, 'معرف تطبيق Google غير مطابق / Google client mismatch');
      }
      if (info.email_verified !== true && info.email_verified !== 'true') {
        return unauthorized(res, 'بريد Google غير موثق / Google email not verified');
      }
      email = String(info.email || '').trim().toLowerCase();
      name = String(info.name || info.given_name || email.split('@')[0] || 'Google User').trim();
      avatar = sanitizeAvatar(info.picture || avatar);
    } catch (e) {
      return badRequest(res, 'فشل التحقق من Google / Google verification failed');
    }
  }

  if (!email || !email.includes('@')) {
    return badRequest(res, 'البريد الإلكتروني لحساب Google مطلوب / Google email is required');
  }
  if (!name) name = email.split('@')[0];

  const users = db.get('users');
  let idx = users.findIndex(u => (u.email || '').toLowerCase() === email);
  if (idx === -1) {
    const newUser = {
      id: db.nextId('users', 'u'),
      name,
      email,
      phone: '',
      avatar,
      authProvider: 'google',
      password: hashPassword(crypto.randomBytes(24).toString('hex')),
      role: 'customer',
      walletAvailable: 0,
      walletEscrow: 0,
      createdAt: new Date().toISOString(),
    };
    users.push(newUser);
    db.set('users', users);
    idx = users.length - 1;
  } else {
    if (avatar && !users[idx].avatar) users[idx].avatar = avatar;
    if (!users[idx].authProvider) users[idx].authProvider = 'google';
    db.set('users', users);
  }
  const token = createToken(users[idx].id);
  ok(res, { token, user: publicUser(users[idx]) });
}

function verifyTelegramHash(data, botToken) {
  const { hash, ...rest } = data;
  if (!hash) return false;
  const checkArr = Object.keys(rest)
    .filter(k => rest[k] !== undefined && rest[k] !== null && rest[k] !== '')
    .sort()
    .map(k => `${k}=${rest[k]}`);
  const secret = crypto.createHash('sha256').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secret).update(checkArr.join('\n')).digest('hex');
  return computed === String(hash).toLowerCase();
}

function upsertTelegramUserAndLogin(res, { tgId, username, firstName, lastName, avatar }) {
  const normalizedId = tgId || `u_${username.toLowerCase()}`;
  const displayName = [firstName, lastName].filter(Boolean).join(' ').trim() || (username ? `@${username}` : `Telegram ${normalizedId}`);
  const fallbackEmail = `tg_${normalizedId}@telegram.codepulse.local`;

  const users = db.get('users');
  let idx = users.findIndex(u =>
    (u.telegramId && String(u.telegramId) === normalizedId) ||
    (u.email || '').toLowerCase() === fallbackEmail.toLowerCase()
  );

  if (idx === -1) {
    const newUser = {
      id: db.nextId('users', 'u'),
      name: displayName,
      email: fallbackEmail,
      phone: '',
      avatar: avatar || '',
      authProvider: 'telegram',
      telegramId: normalizedId,
      telegramUsername: username || '',
      password: hashPassword(crypto.randomBytes(24).toString('hex')),
      role: 'customer',
      walletAvailable: 0,
      walletEscrow: 0,
      createdAt: new Date().toISOString(),
    };
    users.push(newUser);
    db.set('users', users);
    idx = users.length - 1;
  } else {
    if (avatar && !users[idx].avatar) users[idx].avatar = avatar;
    if (username && !users[idx].telegramUsername) users[idx].telegramUsername = username;
    users[idx].telegramId = normalizedId;
    db.set('users', users);
  }
  const token = createToken(users[idx].id);
  return ok(res, { token, user: publicUser(users[idx]) });
}

async function telegramLogin(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (botToken) {
    if (!body.hash || !verifyTelegramHash(body, botToken)) {
      return unauthorized(res, 'توقيع Telegram غير صالح / Invalid Telegram signature');
    }
    const authDate = Number(body.auth_date || 0);
    if (!authDate || Math.abs(Math.floor(Date.now() / 1000) - authDate) > 86400) {
      return unauthorized(res, 'انتهت صلاحية جلسة Telegram، حاول مرة أخرى / Telegram auth expired');
    }
  }

  const tgId = String(body.id || body.telegramId || '').trim();
  const username = String(body.username || '').replace(/^@/, '').trim();
  const firstName = String(body.first_name || body.firstName || body.name || '').trim();
  const lastName = String(body.last_name || body.lastName || '').trim();
  const avatar = sanitizeAvatar(body.photo_url || body.avatar || '');

  if (!tgId && !username) {
    return badRequest(res, 'معرف أو اسم مستخدم Telegram مطلوب / Telegram ID or username is required');
  }
  return upsertTelegramUserAndLogin(res, { tgId, username, firstName, lastName, avatar });
}

async function changePassword(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const { currentPassword, newPassword } = body;
  if (!currentPassword || !newPassword) return badRequest(res, 'كلمة المرور الحالية والجديدة مطلوبتان / current and new password are required');
  if (newPassword.length < 6) return badRequest(res, 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل / new password must be at least 6 characters');

  const users = db.get('users');
  const idx = users.findIndex(u => u.id === user.id);
  if (idx === -1) return notFound(res);
  if (!verifyPassword(currentPassword, users[idx].password)) {
    return badRequest(res, 'كلمة المرور الحالية غير صحيحة / current password is incorrect');
  }
  users[idx].password = hashPassword(newPassword);
  db.set('users', users);
  ok(res, { message: 'تم تغيير كلمة المرور بنجاح / password changed successfully' });
}

function logout(req, res) {
  const token = getBearerToken(req);
  if (token) destroyToken(token);
  ok(res, { message: 'logged out' });
}

const botOtpStore = new Map();

async function telegramBotCode(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const chatId = String(body.telegramId || body.chatId || '').trim();
  if (!/^\d{5,15}$/.test(chatId)) {
    return badRequest(res, 'أدخل معرف تيليغرام الرقمي (Telegram ID) الصحيح / Valid numeric Telegram ID is required');
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  botOtpStore.set(chatId, { code, expiresAt: Date.now() + 5 * 60 * 1000 });

  const botToken = process.env.TELEGRAM_BOT_TOKEN || '';
  if (botToken) {
    try {
      const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: `🔐 رمز الدخول الخاص بك في CodePulse:\n\n*${code}*\n\nصالح لمدة 5 دقائق.`,
          parse_mode: 'Markdown',
        }),
      });
      const json = await resp.json();
      if (!resp.ok || !json.ok) {
        return badRequest(res, `تعذر إرسال الكود عبر البوت (تأكد أنك ضغطت /start في البوت أولاً): ${json.description || ''}`);
      }
      return ok(res, { sentViaBot: true, message: 'تم إرسال رمز التحقق إلى حسابك في تيليغرام عبر البوت / Code sent via Telegram Bot' });
    } catch (e) {
      return badRequest(res, 'تعذر الاتصال بخادم تيليغرام / Failed to contact Telegram Bot API');
    }
  }
  ok(res, { sentViaBot: false, demoCode: code, message: 'البوت غير مضبوط بـ Token؛ استخدم الرمز التجريبي أو الدخول السريع بـ @username' });
}

async function telegramBotVerify(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  const chatId = String(body.telegramId || body.chatId || '').trim();
  const code = String(body.code || '').trim();
  const rec = botOtpStore.get(chatId);
  if (!rec || rec.expiresAt < Date.now() || rec.code !== code) {
    return unauthorized(res, 'رمز التحقق غير صحيح أو منتهي الصلاحية / Invalid or expired code');
  }
  botOtpStore.delete(chatId);
  return upsertTelegramUserAndLogin(res, {
    tgId: chatId,
    username: String(body.username || '').replace(/^@/, '').trim(),
    firstName: String(body.firstName || '').trim() || `User ${chatId}`,
    lastName: '',
    avatar: '',
  });
}

module.exports = {
  register,
  login,
  googleLogin,
  telegramLogin,
  telegramBotCode,
  telegramBotVerify,
  authProviders,
  forgotPassword,
  me,
  updateProfile,
  changePassword,
  logout,
};
