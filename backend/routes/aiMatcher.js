'use strict';
// AI Career & Business Matcher — Phase 1.
//
// This is a REAL, deterministic matching engine — no external AI API is called yet
// (no ANTHROPIC_API_KEY / OPENAI_API_KEY is configured). Everything here searches the
// site's actual jobs/products data; nothing about a job or product is invented.
//
// The "sellable product/service ideas" and "skill gap" suggestions are curated static
// reference content (drawn directly from the feature's own spec examples) — advisory
// business ideas, not fabricated store listings.
//
// When a real AI key is added later, this module is the seam to extend: swap
// `profileSummaryText()` for a real generated summary, and use `recommendedJobs` /
// `recommendedProducts` (already computed here) as the AI's grounding context instead of
// letting it invent anything.
const db = require('../db');
const { ok, badRequest, readBody } = require('../utils/http');
const { clientIp } = require('../utils/rateLimiter');

// Minimal abuse guard for this endpoint (separate from the auth lockout limiter): 20 requests
// per 10 minutes per IP. Generous since Phase 1 has no PRO/Free quota system yet.
const matchAttempts = new Map(); // ip -> { count, windowStart }
const MATCH_WINDOW_MS = 10 * 60 * 1000;
const MATCH_MAX = 20;
function checkMatchRateLimit(ip) {
  const now = Date.now();
  let rec = matchAttempts.get(ip);
  if (!rec || now - rec.windowStart > MATCH_WINDOW_MS) rec = { count: 0, windowStart: now };
  rec.count += 1;
  matchAttempts.set(ip, rec);
  return rec.count <= MATCH_MAX;
}

function norm(s) { return (s || '').toString().trim().toLowerCase(); }

function tagOverlap(userTags, text) {
  const hay = norm(text);
  const matched = [];
  (userTags || []).forEach(tag => {
    const t = norm(tag);
    if (t && hay.includes(t)) matched.push(tag);
  });
  return matched;
}

// ---- Job matching (searches db.get('jobs') — real, live postings only) ----
function scoreJob(job, profile) {
  const userSkills = [...(profile.skills || []), ...(profile.tools || [])];
  const jobSkillsField = Array.isArray(job.skills) && job.skills.length ? job.skills : null;
  let skillsMatched;
  if (jobSkillsField) {
    const jobSkillsNorm = jobSkillsField.map(norm);
    skillsMatched = userSkills.filter(s => jobSkillsNorm.includes(norm(s)));
  } else {
    // Older postings with no structured skills tag: fall back to keyword search in the
    // real title/description text the employer wrote — still zero invented data.
    skillsMatched = tagOverlap(userSkills, job.title + ' ' + job.description);
  }
  const skillsTotal = userSkills.length || 1;
  const skillsScore = Math.round((skillsMatched.length / skillsTotal) * 40);

  let categoryScore = 0;
  if (profile.interestField && job.category && norm(profile.interestField) === norm(job.category)) categoryScore = 15;

  let modeScore = 0;
  const isRemoteJob = /عن بعد|remote/i.test(job.contractType || '') || /عن بعد|remote/i.test(job.location || '');
  if (isRemoteJob && profile.remoteOk) modeScore += 10;
  else if (!isRemoteJob && profile.onsiteOk && norm(profile.wilaya) === norm(job.location)) modeScore += 10;
  else if (!isRemoteJob && profile.onsiteOk) modeScore += 3;

  let salaryScore = 0;
  if (profile.targetIncome && (job.salaryMin || job.salaryMax)) {
    const min = job.salaryMin || job.salaryMax;
    const max = job.salaryMax || job.salaryMin;
    if (profile.targetIncome >= min * 0.7 && profile.targetIncome <= max * 1.3) salaryScore = 10;
    else if (profile.targetIncome < min * 0.7) salaryScore = 4;
  }

  const languagesMatched = tagOverlap(profile.languages, job.title + ' ' + job.description);
  const langScore = languagesMatched.length ? Math.min(10, languagesMatched.length * 5) : 0;

  const total = Math.min(100, skillsScore + categoryScore + modeScore + salaryScore + langScore);

  const reasons = [];
  if (skillsMatched.length) reasons.push({ ok: true, text: `لديك ${skillsMatched.slice(0, 4).join('، ')} ✅` });
  else reasons.push({ ok: false, text: 'مهاراتك المذكورة لا تتطابق مباشرة مع هذا الإعلان' });
  if (categoryScore) reasons.push({ ok: true, text: `مجال اهتمامك (${profile.interestField}) مطابق ✅` });
  if (isRemoteJob && profile.remoteOk) reasons.push({ ok: true, text: 'العمل عن بعد متاح ويناسب رغبتك ✅' });
  if (!isRemoteJob && profile.onsiteOk && norm(profile.wilaya) === norm(job.location)) reasons.push({ ok: true, text: `الوظيفة في ولايتك (${job.location}) ✅` });
  if (languagesMatched.length) reasons.push({ ok: true, text: `اللغة (${languagesMatched.join('، ')}) مذكورة في الإعلان ✅` });
  if (salaryScore >= 10) reasons.push({ ok: true, text: 'الراتب المعروض قريب من دخلك المستهدف ✅' });

  return { score: total, reasons };
}

function matchJobs(profile, limit) {
  const jobs = db.get('jobs').filter(j => j.status === 'active' && (!j.expiresAt || new Date(j.expiresAt).getTime() > Date.now()));
  return jobs.map(j => {
    const { score, reasons } = scoreJob(j, profile);
    return {
      id: j.id, title: j.title, company: j.company, location: j.location, contractType: j.contractType,
      category: j.category, salaryMin: j.salaryMin, salaryMax: j.salaryMax, matchScore: score, reasons,
    };
  }).filter(x => x.matchScore > 0)
    .sort((a, b) => b.matchScore - a.matchScore)
    .slice(0, limit);
}

// ---- Product matching (searches db.get('products') — real catalog only) ----
function matchProducts(profile, limit) {
  const products = db.get('products');
  const userTerms = [...(profile.skills || []), ...(profile.tools || []), profile.interestField].filter(Boolean).map(norm);
  if (!userTerms.length) return [];
  return products.map(p => {
    const haystack = norm([p.nameAr, p.nameFr, p.nameEn, p.descAr, p.descFr, p.descEn, p.cat].join(' '));
    const matchedCount = userTerms.filter(t => haystack.includes(t)).length;
    return { product: p, matchedCount };
  }).filter(x => x.matchedCount > 0)
    .sort((a, b) => b.matchedCount - a.matchedCount)
    .slice(0, limit)
    .map(x => ({
      id: x.product.id, nameAr: x.product.nameAr, nameFr: x.product.nameFr, nameEn: x.product.nameEn,
      price: x.product.price, rating: x.product.rating, img: x.product.img, cat: x.product.cat,
    }));
}

// ---- Curated sellable-idea dictionary (static advisory content, not invented store data) ----
const SELLABLE_PRODUCT_IDEAS = {
  excel: [
    { nameAr: 'قالب إدارة المصاريف', audienceAr: 'أصحاب المشاريع الصغيرة والأفراد', priceDzd: 1500, difficultyAr: 'سهل', timeEstimateAr: 'يومان' },
    { nameAr: 'قالب حساب الأرباح والخسائر', audienceAr: 'أصحاب المتاجر الصغيرة', priceDzd: 2000, difficultyAr: 'متوسط', timeEstimateAr: '3 أيام' },
    { nameAr: 'قالب إدارة المخزون', audienceAr: 'أصحاب المحلات', priceDzd: 2500, difficultyAr: 'متوسط', timeEstimateAr: '4 أيام' },
    { nameAr: 'قالب الفواتير الاحترافي', audienceAr: 'المستقلون والشركات الصغيرة', priceDzd: 1000, difficultyAr: 'سهل', timeEstimateAr: 'يوم واحد' },
  ],
  accounting: [
    { nameAr: 'قالب محاسبة للمحلات', audienceAr: 'أصحاب المحلات الصغيرة', priceDzd: 3000, difficultyAr: 'متوسط', timeEstimateAr: 'أسبوع' },
  ],
  محاسبة: [
    { nameAr: 'قالب محاسبة للمحلات', audienceAr: 'أصحاب المحلات الصغيرة', priceDzd: 3000, difficultyAr: 'متوسط', timeEstimateAr: 'أسبوع' },
  ],
  canva: [
    { nameAr: 'قوالب منشورات سوشيال ميديا', audienceAr: 'أصحاب المتاجر والمؤثرين', priceDzd: 1500, difficultyAr: 'سهل', timeEstimateAr: 'يومان' },
    { nameAr: 'قوالب سيرة ذاتية (CV)', audienceAr: 'الباحثون عن عمل', priceDzd: 800, difficultyAr: 'سهل', timeEstimateAr: 'يوم واحد' },
  ],
  photoshop: [
    { nameAr: 'موارد تصميم جاهزة (Design Assets)', audienceAr: 'المصممون', priceDzd: 2000, difficultyAr: 'متوسط', timeEstimateAr: 'أسبوع' },
  ],
  wordpress: [
    { nameAr: 'قالب موقع ووردبريس جاهز', audienceAr: 'أصحاب المشاريع الصغيرة', priceDzd: 5000, difficultyAr: 'متقدم', timeEstimateAr: 'أسبوعان' },
  ],
  python: [
    { nameAr: 'سكريبت أتمتة مهام مكتبية', audienceAr: 'الشركات الصغيرة', priceDzd: 4000, difficultyAr: 'متقدم', timeEstimateAr: 'أسبوع' },
  ],
};
const SELLABLE_SERVICE_IDEAS = {
  canva: [
    { nameAr: 'تصميم منشورات فيسبوك', priceRangeAr: '800 - 2000 دج/منشور', competitionAr: 'متوسطة', demandAr: 'مرتفع' },
    { nameAr: 'تصميم منشورات إنستغرام', priceRangeAr: '800 - 2000 دج/منشور', competitionAr: 'متوسطة', demandAr: 'مرتفع' },
  ],
  photoshop: [
    { nameAr: 'تصميم شعار (Logo)', priceRangeAr: '3000 - 15000 دج', competitionAr: 'مرتفعة', demandAr: 'مرتفع' },
    { nameAr: 'تصميم فلايرز إعلانية', priceRangeAr: '1500 - 4000 دج', competitionAr: 'متوسطة', demandAr: 'متوسط' },
    { nameAr: 'تصميم منيو مطاعم', priceRangeAr: '2000 - 6000 دج', competitionAr: 'منخفضة', demandAr: 'متوسط' },
  ],
  marketing: [
    { nameAr: 'إدارة صفحات التواصل الاجتماعي', priceRangeAr: '8000 - 25000 دج/شهر', competitionAr: 'مرتفعة', demandAr: 'مرتفع' },
  ],
  تسويق: [
    { nameAr: 'إدارة صفحات التواصل الاجتماعي', priceRangeAr: '8000 - 25000 دج/شهر', competitionAr: 'مرتفعة', demandAr: 'مرتفع' },
  ],
  translation: [
    { nameAr: 'ترجمة مستندات', priceRangeAr: '300 - 1000 دج/صفحة', competitionAr: 'متوسطة', demandAr: 'متوسط' },
  ],
  ترجمة: [
    { nameAr: 'ترجمة مستندات', priceRangeAr: '300 - 1000 دج/صفحة', competitionAr: 'متوسطة', demandAr: 'متوسط' },
  ],
  'video editing': [
    { nameAr: 'مونتاج فيديوهات قصيرة (Reels/TikTok)', priceRangeAr: '1000 - 3000 دج/فيديو', competitionAr: 'مرتفعة', demandAr: 'مرتفع جداً' },
  ],
  'data entry': [
    { nameAr: 'إدخال وتنظيم بيانات', priceRangeAr: '500 - 1500 دج/مهمة', competitionAr: 'مرتفعة', demandAr: 'متوسط' },
  ],
  wordpress: [
    { nameAr: 'إنشاء مواقع ووردبريس للعملاء', priceRangeAr: '10000 - 40000 دج/موقع', competitionAr: 'متوسطة', demandAr: 'مرتفع' },
  ],
  react: [
    { nameAr: 'تطوير واجهات مواقع بسيطة', priceRangeAr: '15000 - 60000 دج/مشروع', competitionAr: 'متوسطة', demandAr: 'مرتفع' },
  ],
};
function keyify(tag) { return norm(tag).replace(/\s+/g, ' ').trim(); }
function collectIdeas(dictionary, userTags) {
  const seen = new Set();
  const out = [];
  (userTags || []).forEach(tag => {
    const key = keyify(tag);
    if (!key) return;
    Object.keys(dictionary).forEach(dictKey => {
      if ((key.includes(dictKey) || dictKey.includes(key)) && !seen.has(dictKey)) {
        seen.add(dictKey);
        out.push(...dictionary[dictKey]);
      }
    });
  });
  return out.slice(0, 8);
}

// ---- Skill gap suggestions (static, curated by interest field) ----
const SKILL_SUGGESTIONS = {
  'تقنية': ['Git', 'SQL', 'APIs', 'Cloud basics (AWS/Azure)'],
  'تصميم': ['Figma', 'UI/UX Basics', 'Adobe Illustrator', 'Branding'],
  'تسويق': ['Meta Ads', 'SEO', 'Copywriting', 'Google Analytics'],
  'مبيعات': ['CRM tools', 'Negotiation', 'Cold outreach'],
  'محاسبة ومالية': ['Excel متقدم', 'QuickBooks', 'التحليل المالي'],
  'إدارة وموارد بشرية': ['إدارة المشاريع', 'Excel', 'أدوات التوظيف'],
};
function suggestSkillGaps(profile) {
  const base = SKILL_SUGGESTIONS[profile.interestField] || ['التواصل الفعّال', 'إدارة الوقت', 'English للأعمال'];
  const userSkillsNorm = [...(profile.skills || []), ...(profile.tools || [])].map(norm);
  return base.filter(s => !userSkillsNorm.includes(norm(s))).slice(0, 5);
}

function estimateCareerLevel(profile) {
  const years = Number(profile.yearsExperience) || 0;
  if (years >= 5) return { ar: 'متقدم', fr: 'Avancé', en: 'Advanced' };
  if (years >= 2) return { ar: 'متوسط', fr: 'Intermédiaire', en: 'Intermediate' };
  return { ar: 'مبتدئ', fr: 'Débutant', en: 'Beginner' };
}
// Illustrative estimate: uses real matched job salaries when available, otherwise a
// simple experience-based heuristic. Clearly not a guarantee — surfaced as such in the UI.
function estimateIncomePotential(profile, jobMatches) {
  const withSalary = jobMatches.filter(j => j.salaryMin || j.salaryMax);
  if (withSalary.length) {
    return {
      min: Math.min(...withSalary.map(j => j.salaryMin || j.salaryMax)),
      max: Math.max(...withSalary.map(j => j.salaryMax || j.salaryMin)),
      currency: 'DZD', source: 'live_jobs',
    };
  }
  const years = Number(profile.yearsExperience) || 0;
  const base = 25000 + years * 5000;
  return { min: base, max: Math.round(base * 1.8), currency: 'DZD', source: 'heuristic' };
}

function buildActionPlan(profile, gaps) {
  return [
    { week: 1, ar: 'تحسين ملفك الشخصي وسيرتك الذاتية' + (gaps.length ? ` والتركيز على تعلّم: ${gaps[0]}` : '') },
    { week: 2, ar: (profile.workType === 'sell_services' || profile.workType === 'any') ? 'إنشاء أول خدمة تعرضها وتسعيرها بناءً على الاقتراحات أعلاه' : 'التقديم على أفضل 3 وظائف من نتائجك' },
    { week: 3, ar: profile.hasCapital ? 'إنشاء أول منتج رقمي وتجربة بيعه' : 'تطوير مهارة جديدة من المهارات المقترحة' },
    { week: 4, ar: 'التقديم على 10 وظائف/فرص إضافية ومتابعة النتائج' },
  ];
}

function profileSummaryText(profile, overallPercent) {
  const years = Number(profile.yearsExperience) || 0;
  const skillsList = [...(profile.skills || []), ...(profile.tools || [])].slice(0, 5).join('، ');
  return `أنت صاحب خبرة ${years} سنة تقريباً${skillsList ? ` في: ${skillsList}` : ''}. بناءً على ملفك، أنت مناسب لـ${overallPercent}% من الفرص المتاحة حالياً على المنصة${profile.interestField ? ` في مجال "${profile.interestField}"` : ''}.`;
}

async function match(req, res) {
  const ip = clientIp(req);
  if (!checkMatchRateLimit(ip)) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'طلبات كثيرة جداً، حاول لاحقاً / too many requests, try again later' }));
  }

  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const profile = {
    name: body.name || '', wilaya: body.wilaya || '', age: body.age || null,
    educationLevel: body.educationLevel || '',
    skills: Array.isArray(body.skills) ? body.skills.filter(Boolean).map(String) : [],
    tools: Array.isArray(body.tools) ? body.tools.filter(Boolean).map(String) : [],
    yearsExperience: body.yearsExperience || 0,
    languages: Array.isArray(body.languages) ? body.languages.filter(Boolean).map(String) : [],
    remoteOk: !!body.remoteOk, onsiteOk: !!body.onsiteOk,
    hoursPerWeek: body.hoursPerWeek || null,
    targetIncome: body.targetIncome ? Number(body.targetIncome) : null,
    hasCapital: !!body.hasCapital, interestField: body.interestField || '', workType: body.workType || 'any',
  };
  if (!profile.skills.length && !profile.tools.length) {
    return badRequest(res, 'أضف مهارة واحدة على الأقل / add at least one skill or tool');
  }

  const jobMatches = matchJobs(profile, 8);
  const productMatches = matchProducts(profile, 6);
  const allUserTags = [...profile.skills, ...profile.tools];
  const sellableProducts = collectIdeas(SELLABLE_PRODUCT_IDEAS, allUserTags);
  const sellableServices = collectIdeas(SELLABLE_SERVICE_IDEAS, allUserTags);
  const skillGaps = suggestSkillGaps(profile);
  const careerLevel = estimateCareerLevel(profile);
  const incomePotential = estimateIncomePotential(profile, jobMatches);
  const overallMatchPercent = jobMatches.length ? Math.round(jobMatches.reduce((s, j) => s + j.matchScore, 0) / jobMatches.length) : 0;
  const actionPlan = buildActionPlan(profile, skillGaps);
  const profileSummary = profileSummaryText(profile, overallMatchPercent);

  ok(res, {
    profileSummary,
    careerLevel,
    overallMatchPercent,
    incomePotential,
    recommendedJobs: jobMatches,
    recommendedProducts: productMatches,
    sellableProducts,
    sellableServices,
    skillGaps,
    actionPlan,
    aiEnabled: false, // Phase 1: deterministic rule-based engine only — no AI API key configured
  });
}

module.exports = { match };
