'use strict';

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function ok(res, data) { sendJson(res, 200, data); }
function created(res, data) { sendJson(res, 201, data); }
function badRequest(res, message) { sendJson(res, 400, { error: message || 'Bad request' }); }
function unauthorized(res, message) { sendJson(res, 401, { error: message || 'Unauthorized' }); }
function forbidden(res, message) { sendJson(res, 403, { error: message || 'Forbidden' }); }
function notFound(res, message) { sendJson(res, 404, { error: message || 'Not found' }); }
function tooManyRequests(res, message) { sendJson(res, 429, { error: message || 'Too many requests' }); }
function serverError(res, message) { sendJson(res, 500, { error: message || 'Server error' }); }

// 8MB cap: large enough for a base64-encoded 5MB receipt photo (~6.85MB once encoded) + JSON overhead.
// NOTE: storing receipt images as base64 inside the JSON "database" is fine for this demo, but a real
// deployment should upload receipts to object storage (S3/Cloudinary/etc.) and store only the URL.
const MAX_BODY_BYTES = 8 * 1024 * 1024;

// Collects the raw request body as Buffers and decodes ONCE at the end.
// (The previous version did `raw += chunk`, which decodes each chunk separately and can
// corrupt Arabic / multi-byte characters that happen to be split across two chunks.)
function collectBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', err => { if (!done) { done = true; reject(err); } });
  });
}

async function readBody(req) {
  const raw = await collectBody(req);
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch (e) { throw new Error('Invalid JSON body'); }
}

// Like readBody(), but returns the raw string instead of parsed JSON.
// Required for webhook signature verification, which must be computed over
// the exact bytes Chargily sent — re-serializing a parsed object could produce
// a different byte sequence and make a valid signature look invalid.
function readRawBody(req) {
  return collectBody(req);
}

// Validates a client-submitted data URL (e.g. "data:image/png;base64,...") for allowed receipt formats.
const ALLOWED_RECEIPT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
function validateReceiptDataUrl(dataUrl) {
  if (!dataUrl) return { ok: true }; // receipt is optional
  const m = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!m) return { ok: false, error: 'صيغة الإيصال غير صالحة / invalid receipt format' };
  const [, mime, b64] = m;
  if (!ALLOWED_RECEIPT_TYPES.includes(mime)) return { ok: false, error: 'صيغة غير مدعومة (JPG, PNG, WEBP, PDF فقط) / unsupported file type' };
  const approxBytes = Math.floor(b64.length * 0.75);
  if (approxBytes > MAX_RECEIPT_BYTES) return { ok: false, error: 'حجم الملف أكبر من 5MB / file exceeds 5MB' };
  return { ok: true };
}

// Product images submitted by sellers: either an http(s) URL or a small data: URL (the storefront
// downsizes uploads in the browser before sending). Anything else (javascript:, file:, huge blobs) is rejected.
const MAX_PRODUCT_IMAGE_BYTES = 700 * 1024;
function validateProductImage(img) {
  if (img === undefined || img === null || img === '') return { ok: true, value: '' };
  if (typeof img !== 'string') return { ok: false, error: 'صورة غير صالحة / invalid image' };
  if (/^https?:\/\/[^\s"'<>]{3,500}$/i.test(img)) return { ok: true, value: img };
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(img);
  if (!m) return { ok: false, error: 'الصورة يجب أن تكون رابطاً (http/https) أو ملف JPG/PNG/WEBP / image must be a URL or JPG/PNG/WEBP file' };
  if (Math.floor(m[2].length * 0.75) > MAX_PRODUCT_IMAGE_BYTES) return { ok: false, error: 'حجم الصورة أكبر من 700KB / image exceeds 700KB' };
  return { ok: true, value: img };
}

module.exports = {
  validateProductImage,
  sendJson, ok, created, badRequest, unauthorized, forbidden, notFound, tooManyRequests, serverError, readBody, readRawBody,
  validateReceiptDataUrl,
};

