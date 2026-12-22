# DigiCode DZ — Backend API

خادم Node.js بسيط (بدون أي مكتبات خارجية — `http` المدمجة فقط) يوفّر واجهة REST API كاملة
لمتجر المنتجات الرقمية: المنتجات، الفئات، الطلبات، الحسابات، الإعدادات، طرق الدفع، التقييمات، والأسئلة الشائعة.
البيانات محفوظة في ملف JSON (`data/db.json`) — طريقة بسيطة وسريعة للتشغيل والتجربة، وقابلة للاستبدال بقاعدة بيانات حقيقية لاحقاً (راجع "الترقية للإنتاج" في الأسفل).

## التشغيل

```bash
cd backend
npm start          # أو: node server.js
```

الخادم يعمل افتراضياً على `http://localhost:4000`. لتغيير المنفذ:

```bash
PORT=5000 npm start
```

عند أول تشغيل، ينشئ الخادم تلقائياً `data/db.json` من `data/seed.json` (بيانات تجريبية جاهزة: 8 منتجات، 7 فئات، إعدادات، طرق دفع، تقييمات، أسئلة شائعة)، وينشئ حساب مدير افتراضي:

```
البريد: admin@digicode.dz
كلمة المرور: Admin@12345
```

⚠️ **غيّر كلمة مرور المدير فوراً في بيئة الإنتاج** (عبر تسجيل الدخول ثم تحديث المستخدم في قاعدة البيانات، أو أضف نقطة API لتغيير كلمة المرور).

## ربط الواجهة الأمامية (index.html)

ملف `index.html` (الموقع نفسه) يحاول الاتصال تلقائياً بـ:
```js
const API_BASE = 'http://localhost:4000/api';
```
غيّر هذا السطر في أعلى الـ `<script>` إلى رابط الخادم الفعلي عند النشر (مثلاً `https://api.yourstore.dz/api`).
إذا تعذّر الوصول إلى الخادم، يعمل الموقع تلقائياً بالبيانات التجريبية المحلية بدون أي كسر — لكن تسجيل الدخول، الطلبات، ولوحة الإدارة تحتاج فعلياً إلى الخادم يعمل.

## هيكل المشروع

```
backend/
  server.js              نقطة الدخول + جدول التوجيه (routing)
  db.js                   طبقة تخزين بسيطة (قراءة/كتابة db.json)
  data/seed.json           البيانات الأولية
  data/db.json             ينشأ تلقائياً (البيانات الفعلية أثناء التشغيل)
  routes/                  معالجات كل مورد (products, orders, auth...)
  middleware/auth.js        صلاحيات تسجيل الدخول/المدير
  utils/                    أدوات مساعدة (router خفيف، تشفير كلمات المرور، ردود HTTP)
```

## المصادقة (Authentication)

- تشفير كلمات المرور عبر `crypto.scrypt` المدمجة في Node (بدون bcrypt).
- عند تسجيل الدخول/إنشاء الحساب، يرجع الخادم `token` عشوائي (Bearer token) يُستخدم في الطلبات اللاحقة:
  ```
  Authorization: Bearer <token>
  ```
- الجلسات محفوظة في الذاكرة فقط — إعادة تشغيل الخادم تُلغي كل الجلسات (مقبول للتجربة، يُستبدل بـ JWT موقّع أو جدول جلسات دائم في الإنتاج).

## مرجع نقاط النهاية (API Endpoints)

جميع الاستجابات JSON. الأخطاء بالشكل: `{ "error": "message" }`.

### Auth
| Method | Path | وصف | صلاحية |
|---|---|---|---|
| POST | `/api/auth/register` | `{name,email,password,phone?}` → `{token,user}` | عام |
| POST | `/api/auth/login` | `{email,password}` → `{token,user}` | عام |
| POST | `/api/auth/logout` | إبطال التوكن الحالي | مسجّل دخول |
| POST | `/api/auth/forgot-password` | `{email}` (نموذجي — لا يرسل بريداً فعلياً) | عام |
| GET | `/api/auth/me` | بيانات المستخدم الحالي | مسجّل دخول |
| PUT | `/api/auth/me` | تعديل الملف الشخصي: `{name?, phone?}` | مسجّل دخول |
| POST | `/api/auth/change-password` | `{currentPassword, newPassword}` | مسجّل دخول |

**تحسينات أمان تسجيل الدخول:**
- **حماية من محاولات التخمين (Brute-force):** بعد 5 محاولات دخول خاطئة بنفس البريد من نفس الـ IP خلال 15 دقيقة، يُحظر تسجيل الدخول لهذا الحساب لمدة 15 دقيقة (خطأ 429). نفس الحماية مطبّقة بشكل أخف على التسجيل لمنع إنشاء حسابات وهمية بالجملة.
- **صلاحية التوكن:** التوكنات (Bearer tokens) صالحة الآن لمدة 30 يوماً فقط، وتُبطل تلقائياً بعد ذلك (كانت بلا صلاحية زمنية سابقاً).
- **تعديل الملف الشخصي وكلمة المرور:** أصبح بإمكان العميل تعديل اسمه ورقم هاتفه، وتغيير كلمة مروره (بعد التحقق من كلمة المرور الحالية) من صفحة "حسابي".

### المنتجات
| Method | Path | وصف | صلاحية |
|---|---|---|---|
| GET | `/api/products` | فلاتر: `category, search, minPrice, maxPrice, inStock, offers, best, sort(low/high/new/pop)` | عام |
| GET | `/api/products/:id` | منتج واحد | عام |
| POST | `/api/products` | إنشاء منتج | مدير |
| PUT | `/api/products/:id` | تعديل منتج | مدير |
| DELETE | `/api/products/:id` | حذف منتج | مدير |

### الفئات، الإعدادات، طرق الدفع، التقييمات، الأسئلة الشائعة
نفس النمط: `GET` عام، `POST/PUT/DELETE` للمدير فقط.
- `/api/categories`
- `/api/settings` (اسم المتجر، البريد، الهاتف، واتساب، روابط التواصل)
- `/api/payment-methods` (تفعيل/تعطيل BaridiMob, CCP, تحويل بنكي...)
- `/api/reviews` (`?all=1` للمدير لرؤية التقييمات غير المعتمدة أيضاً)
- `/api/faq`

### الطلبات
| Method | Path | وصف | صلاحية |
|---|---|---|---|
| POST | `/api/orders` | إنشاء طلب: `{items:[{productId,variantIndex,qty}], customer:{name,email,phone,whatsapp,notes}, paymentMethod}` | عام (يدعم Guest Checkout) |
| GET | `/api/orders?mine=1` | طلبات المستخدم الحالي فقط | مسجّل دخول |
| GET | `/api/orders` | كل الطلبات | مدير |
| GET | `/api/orders/:id` | طلب واحد (صاحبه أو المدير) | مسجّل دخول |
| PUT | `/api/orders/:id/status` | `{status: processing/awaiting_verification/completed/cancelled/refunded}` | مدير |
| POST | `/api/orders/:id/confirm-payment` | تأكيد دفع يدوي (Flexy، تحويل بنكي...): `{operationDate, operationTime, receiptImage?, customerEmail}` | عام (بريد الطلب أو تسجيل دخول) |
| POST | `/api/orders/:id/chargily-checkout` | إنشاء جلسة دفع Chargily: `{customerEmail, successUrl, failureUrl}` → `{checkoutUrl}` | عام (بريد الطلب أو تسجيل دخول) |
| POST | `/api/webhooks/chargily` | نقطة استقبال أحداث الدفع من Chargily (موقّعة، غير مخصصة للاستدعاء اليدوي) | Chargily فقط (توقيع HMAC) |

**ملاحظات مهمة حول الطلبات:**
- السعر يُحسب من الخادم دائماً (من كتالوج المنتجات)، ولا يُؤخذ من الواجهة الأمامية — لمنع التلاعب بالأسعار.
- لا يمكن اختيار طريقة دفع غير مُفعّلة من لوحة الإدارة (يرجع الخادم خطأ 400).
- يُخصم المخزون (stock) تلقائياً بعد كل طلب.
- `confirm-payment` لا يتطلب تسجيل دخول (لأن الشراء بدون حساب متاح)، لكنه يتحقق أن `customerEmail` المُرسل يطابق بريد الطلب الأصلي، لمنع أي شخص من تأكيد دفع لطلب ليس له عبر تخمين رقم الطلب.
- الإيصال (`receiptImage`) يُرسل كـ Data URL (`data:image/png;base64,...`)، اختياري، بحد أقصى 5 ميغابايت وصيغ JPG/PNG/WEBP/PDF فقط — يتحقق الخادم من ذلك قبل الحفظ.

### Flexy (تحويل رصيد الهاتف كطريقة دفع)
ميزة Flexy هي طريقة دفع يدوية إضافية (بنفس مبدأ BaridiMob/CCP): يرسل العميل رصيد Flexy إلى رقم هاتف المتجر، ثم يؤكد ذلك عبر الموقع (تاريخ ووقت العملية + إيصال اختياري)، وتنتقل حالة الطلب تلقائياً إلى `awaiting_verification` بانتظار مراجعة يدوية من المدير عبر `/api/orders/:id/status`.

- إعدادات Flexy جزء من `/api/settings`: `flexyNumber` (رقم الاستقبال) و `flexyFeePercent` (نسبة رسوم التحويل، افتراضياً 12.5%). المبلغ المطلوب إرساله يُحسب ويُعرض للعميل بشفافية كاملة: `المبلغ = إجمالي الطلب ÷ (1 - النسبة/100)` — بخلاف بعض المنصات التي تُخفي طريقة الحساب، هنا النسبة معروضة دائماً للعميل.
- فعّل طريقة الدفع من لوحة الإدارة → طرق الدفع → Flexy، واضبط الرقم والنسبة من لوحة الإدارة → الإعدادات العامة.
- لوحة الإدارة → الطلبات تعرض حالة "بانتظار التحقق" وزر لعرض الإيصال المرفق (إن وُجد)، ومنها يؤكد المدير الطلب يدوياً بعد التحقق من استلام التحويل فعلياً.

### BaridiMob (تحويل بريد موب كطريقة دفع)
نفس آلية Flexy تماماً (نفس نقطة `/api/orders/:id/confirm-payment`)، لكن **بدون أي رسوم تحويل** — المبلغ المطلوب إرساله هو إجمالي الطلب كما هو.

- الإعداد الوحيد الإضافي في `/api/settings`: `baridimobNumber` (رقم/حساب الاستقبال).
- فعّله من لوحة الإدارة → طرق الدفع → BaridiMob، واضبط الرقم من الإعدادات العامة.
- تدفق العميل مطابق لـ Flexy: يرسل التحويل → يدخل تاريخ ووقت العملية → يرفق إيصالاً (اختياري) → يؤكد → الطلب ينتقل لـ `awaiting_verification`.

### Chargily Pay (بوابة دفع إلكترونية حقيقية — بطاقات CIB / Edahabia)
على عكس Flexy وBaridiMob وCCP (تأكيد يدوي من العميل ثم مراجعة يدوية من المدير)، **Chargily بوابة دفع حقيقية**: يُحوَّل العميل لصفحة دفع مستضافة لدى Chargily، يدفع ببطاقته، ثم يؤكد Chargily الدفع لخادمنا تلقائياً عبر Webhook موقّع (بدون أي تدخل بشري). التوثيق الرسمي المُعتمد في هذا التكامل: https://dev.chargily.com/pay-v2/the-full-guide

**الإعداد (من لوحة الإدارة → الإعدادات العامة → قسم Chargily Pay):**
1. أنشئ حساباً على https://pay.chargily.com وفعّل حساب Developer.
2. من "Developers Corner" في لوحة تحكم Chargily، انسخ الـ **Secret Key** (يبدأ بـ `test_sk_` في وضع التجربة أو `live_sk_` في الوضع الفعلي).
3. الصقه في حقل "مفتاح Chargily السري" في إعدادات متجرك، واختر الوضع (Test/Live).
4. فعّل طريقة الدفع من لوحة الإدارة → طرق الدفع → Chargily.

⚠️ **المفتاح السري لا يُعرض مطلقاً بعد حفظه** — حتى في لوحة الإدارة نفسها. حقل الإدخال يبقى فارغاً دائماً؛ اتركه فارغاً عند الحفظ إذا كنت لا تريد تغييره، أو اكتب مفتاحاً جديداً لاستبداله.

**كيف يعمل التدفق:**
1. العميل يختار Chargily عند الدفع ويؤكد الطلب → يُنشأ الطلب بحالة `processing` كالمعتاد.
2. الواجهة تستدعي `POST /api/orders/:id/chargily-checkout` (تتحقق من ملكية الطلب عبر تطابق البريد الإلكتروني، تماماً كآلية `/confirm-payment`)، والذي يستدعي Chargily API لإنشاء Checkout ثم يُعيد `checkoutUrl`.
3. المتصفح يُحوَّل بالكامل لصفحة الدفع لدى Chargily.
4. بعد الدفع، يُعاد توجيه العميل لـ `success_url` أو `failure_url` (روابط داخل موقعك تحدّدها الواجهة تلقائياً).
5. بالتوازي، يرسل Chargily طلب Webhook مُوقّع إلى `POST /api/webhooks/chargily`، والذي يتحقق من التوقيع (HMAC-SHA256 بالمفتاح السري) قبل تحديث حالة الطلب إلى `completed` (عند `checkout.paid`) أو `cancelled` (عند `checkout.failed`/`checkout.canceled`).
6. صفحة النجاح في الواجهة تستطلع حالة الطلب (`GET /api/orders/:id?email=...`) لبضع ثوانٍ بانتظار وصول الـ Webhook، ثم تعرض النتيجة النهائية للعميل.

**نقاط أمان مهمة تم تطبيقها:**
- التحقق من التوقيع يستخدم `crypto.timingSafeEqual` (مقارنة بزمن ثابت) لمنع هجمات القياس الزمني (timing attacks).
- التوقيع يُحسب على **البايتات الخام** للطلب (`readRawBody`) وليس على JSON مُعاد تكوينه، لأن أي اختلاف طفيف في التنسيق يُبطل التوقيع الصحيح خطأً.
- إذا لم يُطابق التوقيع، يُرفض الطلب فوراً (403) قبل أي معالجة.
- `GET /api/orders/:id` أصبح يقبل `?email=...` للتحقق من الملكية بدون تسجيل دخول (ضروري لأن الشراء كضيف متاح)، بنفس منطق `/confirm-payment`.

**تسجيل رابط الـ Webhook لدى Chargily:** أضف `https://your-backend-domain.com/api/webhooks/chargily` من "Developers Corner" في لوحة تحكم Chargily. لتجربته محلياً قبل النشر، استخدم أداة مثل [ngrok](https://ngrok.com) لأن Chargily لا يستطيع الوصول لـ `localhost`.

### لوحة الإدارة (تجميعية)
`GET /api/admin/dashboard` يرجع كل ما تحتاجه صفحة الداشبورد في طلب واحد:
```json
{
  "kpis": { "orders": 0, "products": 0, "customers": 0, "revenue": 0, "awaitingVerification": 0, "lowStockCount": 0 },

  "revenueTrend": [ { "date": "2026-08-13", "total": 0 }, "... آخر 14 يوماً" ],
  "ordersByStatus": { "processing": 0, "awaiting_verification": 0, "completed": 0, "cancelled": 0, "refunded": 0 },
  "paymentMethodBreakdown": { "flexy": 0, "baridimob": 0, "ccp": 0, "bank": 0, "none": 0 },
  "topProducts": [ { "productId": "p1", "name": "...", "qty": 0, "revenue": 0 } ],
  "lowStockProducts": [ { "id": "p1", "name": "...", "stock": 3 } ],
  "recentCustomers": [ { "id": "u2", "name": "...", "email": "...", "createdAt": "..." } ],
  "recentOrders": [ "... آخر 10 طلبات" ]
}
```
- `lowStockProducts`: المنتجات التي مخزونها 5 قطع أو أقل (حد قابل للتعديل من `LOW_STOCK_THRESHOLD` في `routes/admin.js`).
- `topProducts`: محسوبة من بنود الطلبات الفعلية (وليس فقط عداد `reviews` الوهمي على المنتج)، مرتبة حسب الإيرادات.
- `GET /api/admin/customers` → قائمة العملاء مع عدد طلباتهم ومجموع إنفاقهم (تفصيلية، منفصلة عن `recentCustomers` المختصرة في الداشبورد).

### أخرى
- `GET /api/health` → فحص تشغيل الخادم.
- `POST /api/dev/reset` → **للتجربة فقط**: يعيد قاعدة البيانات لحالتها الأولية (احذف هذه النقطة قبل النشر للإنتاج).

## مثال cURL سريع

```bash
# تسجيل دخول كمدير
curl -X POST http://localhost:4000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@digicode.dz","password":"Admin@12345"}'

# إنشاء طلب (بدون تسجيل دخول)
curl -X POST http://localhost:4000/api/orders \
  -H "Content-Type: application/json" \
  -d '{
    "items":[{"productId":"p1","variantIndex":0,"qty":1}],
    "customer":{"name":"Ahmed","email":"ahmed@test.com","phone":"0555112233"},
    "paymentMethod":"baridimob"
  }'
```

## الترقية للإنتاج (Production checklist)

هذا الخادم بُني بدون أي مكتبات خارجية ليعمل فوراً في أي بيئة، لكن قبل النشر الفعلي يُنصح بـ:

1. **قاعدة بيانات حقيقية**: استبدل `db.js` بعميل PostgreSQL/MySQL/MongoDB. كل الـ routes تستدعي فقط `db.get()`/`db.set()`، فالتغيير محصور غالباً في ملف واحد.
2. **جلسات دائمة / JWT موقّع**: بدل التوكنات العشوائية المخزّنة في الذاكرة.
3. **رفع الصور**: أضف نقطة `POST /api/upload` (multipart) مع تخزين سحابي (S3، Cloudinary، Bunny...) بدل روابط الصور النصية.
4. **بوابة دفع حقيقية**: اربط BaridiMob / CCP فعلياً (أو استخدم مزود دفع إلكتروني) بدل مجرد "تفعيل/تعطيل" الاسم.
5. **إشعارات فعلية**: أرسل بريد/واتساب فعلي عند إنشاء الطلب (حالياً فقط يُحفظ في القاعدة).
6. **CORS**: قيّد `Access-Control-Allow-Origin` لدومين متجرك الفعلي بدل `*`.
7. **HTTPS + متغيرات بيئة** (`.env`) للأسرار، وإزالة نقطة `/api/dev/reset`.
8. **Rate limiting** على `/api/auth/*` لمنع محاولات تخمين كلمات المرور.

---

## Marketplace (sellers) — added

Registered customers can apply to become sellers; an admin approves them; sellers list their own digital
products, which are moderated before going live.

**Flow:** customer `POST /api/seller/apply` → admin `PUT /api/admin/sellers/:id/status {status:"approved"}`
(user role becomes `seller`) → seller `POST /api/seller/products` (status `pending`) → admin
`PUT /api/products/:id {status:"approved"}` → product is public.

| Endpoint | Who | Purpose |
|---|---|---|
| `POST /api/seller/apply` | logged-in user | `{storeName, phone, description}` |
| `GET /api/seller/me` | logged-in user | seller profile + commission % |
| `GET/POST /api/seller/products` | approved seller | list / create own products |
| `PUT/DELETE /api/seller/products/:id` | owner | edit (name/description/image/category changes re-queue review; price/stock don't) / delete |
| `GET /api/seller/orders` | approved seller | only the order lines containing their products + buyer contact |
| `GET /api/seller/stats` | approved seller | sales, commission, net earnings (confirmed orders only) |
| `GET /api/admin/sellers` | admin | all sellers with sales numbers |
| `PUT /api/admin/sellers/:id/status` | admin | `approved \| rejected \| suspended \| pending` (suspending hides all their products) |
| `GET /api/products?all=1[&status=pending]` | admin | moderation view |

Settings (editable from admin → "البائعون"): `sellerCommissionPercent` (default 10), `sellerAutoApprove` (default false).
Products gained: `sellerId`, `sellerName`, `status` (`approved|pending|rejected`), `rejectReason`.
Existing products without a `status` are treated as approved.

### Bug fixes in this version
- `POST /api/dev/reset` was open to anyone (could wipe the DB) → now admin-only and disabled when `NODE_ENV=production`.
- `GET /api/orders/:id` hung forever for a logged-in user who didn't own the order → now returns 403.
- Orders never checked stock (could oversell) and under-decremented stock if a product appeared on two lines → fixed.
- Request bodies were decoded chunk-by-chunk, which could corrupt Arabic text → decoded once.
- Sessions were lost on every server restart → persisted (token hashes only) in `data/sessions.json`.
- Product `PUT` accepted `NaN`/negative numbers and arbitrary image strings → validated.
