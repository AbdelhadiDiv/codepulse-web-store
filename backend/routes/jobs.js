'use strict';
// Jobs section: employers post job ads (paid — verified the same way as manual order payments),
// job seekers create a free profile and apply. Both employers and job seekers are just regular
// "customer" accounts — there's no separate role, anyone logged in can post a job or apply to one.
const db = require('../db');
const { ok, created, badRequest, notFound, forbidden, readBody, validateReceiptDataUrl } = require('../utils/http');
const { currentUser, requireAuth, requireAdmin } = require('../middleware/auth');

// Server-trusted pricing — never trust a client-sent price for the ad plan.
const JOB_PLANS = { normal: 500, featured: 1000, homepage: 2000 };
const RENEW_PRICE = 500;
const JOB_DURATION_DAYS = 30;
const JOB_STATUSES = ['pending_payment', 'awaiting_verification', 'active', 'expired', 'rejected'];

function isJobExpired(job) {
  return !!job.expiresAt && new Date(job.expiresAt).getTime() < Date.now();
}

// Public listing: only live, unexpired ads. Homepage-plan ads first, then featured, then normal;
// newest first within each tier.
function list(req, res, params, query) {
  const jobs = db.get('jobs');
  let items = jobs.filter(j => j.status === 'active' && !isJobExpired(j));
  if (query.category) items = items.filter(j => j.category === query.category);
  if (query.location) items = items.filter(j => j.location === query.location);
  if (query.contractType) items = items.filter(j => j.contractType === query.contractType);
  if (query.q) {
    const q = query.q.trim().toLowerCase();
    items = items.filter(j => `${j.title} ${j.company} ${j.description}`.toLowerCase().includes(q));
  }
  const planRank = { homepage: 0, featured: 1, normal: 2 };
  items = items.slice().sort((a, b) => {
    const r = (planRank[a.plan] ?? 2) - (planRank[b.plan] ?? 2);
    if (r !== 0) return r;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });
  ok(res, { items, plans: JOB_PLANS, renewPrice: RENEW_PRICE });
}

// Small widget for the homepage: top "homepage"-plan ads only.
function featured(req, res) {
  const items = db.get('jobs')
    .filter(j => j.status === 'active' && j.plan === 'homepage' && !isJobExpired(j))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 6);
    //  the same user 

     
  ok(res, { items });
}

function getOne(req, res, params) {
  const user = currentUser(req);
  const job = db.get('jobs').find(j => j.id === params.id);
  if (!job) return notFound(res, 'الوظيفة غير موجودة / job not found');
  const isOwner = user && (user.role === 'admin' || job.postedBy === user.id);
  if (job.status !== 'active' && !isOwner) return notFound(res, 'الوظيفة غير موجودة / job not found');
  ok(res, { job });
}

// Employer's own postings (any status), with an applicant count per job.
function mine(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  const apps = db.get('jobApplications');
  const items = db.get('jobs')
    .filter(j => j.postedBy === user.id)
    .map(j => ({ ...j, applicantsCount: apps.filter(a => a.jobId === j.id).length }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  ok(res, { items, plans: JOB_PLANS, renewPrice: RENEW_PRICE });
}

async function create(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const { title, company, description, category, location, contractType, contactEmail, contactPhone, plan } = body;
  if (!title || !company || !description || !category || !location || !contractType) {
    return badRequest(res, 'جميع حقول الإعلان الأساسية مطلوبة / required job fields are missing');
  }
  if (!contactEmail || !contactPhone) return badRequest(res, 'بريد وهاتف التواصل مطلوبان / contact email and phone are required');
  if (!JOB_PLANS[plan]) return badRequest(res, 'خطة إعلان غير معروفة / unknown ad plan');

  const job = {
    id: db.nextId('jobs', 'JOB-'),
    title, company, description, category, location, contractType,
    skills: Array.isArray(body.skills) ? body.skills.filter(Boolean).map(String) : [], // optional tags — powers the AI Matcher's skill scoring
    salaryMin: body.salaryMin !== undefined && body.salaryMin !== '' ? Number(body.salaryMin) : null,
    salaryMax: body.salaryMax !== undefined && body.salaryMax !== '' ? Number(body.salaryMax) : null,
    contactEmail, contactPhone,
    plan, planPrice: JOB_PLANS[plan],
    postedBy: user.id, postedByName: user.name,
    status: 'pending_payment',
    paymentMethod: null,
    paymentProof: null,
    renewalRequested: false,
    renewalProof: null,
    createdAt: new Date().toISOString(),
    activatedAt: null,
    expiresAt: null,
  };
  const jobs = db.get('jobs');
  jobs.push(job);
  db.set('jobs', jobs);
  created(res, { job });
}

async function update(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  const jobs = db.get('jobs');
  const idx = jobs.findIndex(j => j.id === params.id);
  if (idx === -1) return notFound(res);
  const job = jobs[idx];
  const isOwner = user.role === 'admin' || job.postedBy === user.id;
  if (!isOwner) return forbidden(res, 'لا تملك صلاحية تعديل هذا الإعلان / not allowed to edit this job');

  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }
  ['title', 'company', 'description', 'category', 'location', 'contractType', 'contactEmail', 'contactPhone'].forEach(f => {
    if (body[f] !== undefined) job[f] = body[f];
  });
  if (body.skills !== undefined) job.skills = Array.isArray(body.skills) ? body.skills.filter(Boolean).map(String) : job.skills;
  if (body.salaryMin !== undefined) job.salaryMin = body.salaryMin === '' ? null : Number(body.salaryMin);
  if (body.salaryMax !== undefined) job.salaryMax = body.salaryMax === '' ? null : Number(body.salaryMax);
  db.set('jobs', jobs);
  ok(res, { job });
}

async function remove(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  const jobs = db.get('jobs');
  const idx = jobs.findIndex(j => j.id === params.id);
  if (idx === -1) return notFound(res);
  const isOwner = user.role === 'admin' || jobs[idx].postedBy === user.id;
  if (!isOwner) return forbidden(res, 'لا تملك صلاحية حذف هذا الإعلان / not allowed to delete this job');
  jobs.splice(idx, 1);
  db.set('jobs', jobs);
  ok(res, { message: 'deleted' });
}

// Employer reports they paid — either to activate a new ad (action: 'activate', the default) or to
// renew an already-active/expired one (action: 'renew', doesn't touch the live ad until approved).
// Job posting has no required login, ownership is proven the same way orders are: matching e-mail.
async function confirmPayment(req, res, params) {
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const jobs = db.get('jobs');
  const idx = jobs.findIndex(j => j.id === params.id);
  if (idx === -1) return notFound(res, 'الإعلان غير موجود / job not found');
  const job = jobs[idx];

  const user = currentUser(req);
  const isOwner = user && (user.role === 'admin' || job.postedBy === user.id);
  const emailMatches = body.contactEmail && job.contactEmail &&
    body.contactEmail.trim().toLowerCase() === job.contactEmail.trim().toLowerCase();
  if (!isOwner && !emailMatches) return forbidden(res, 'لا يمكن تأكيد الدفع لهذا الإعلان / cannot confirm payment for this job');

  const { operationDate, operationTime, receiptImage, paymentMethod } = body;
  if (!operationDate || !operationTime) return badRequest(res, 'تاريخ ووقت العملية مطلوبان / operation date and time are required');
  const receiptCheck = validateReceiptDataUrl(receiptImage);
  if (!receiptCheck.ok) return badRequest(res, receiptCheck.error);

  const proof = { operationDate, operationTime, receiptImage: receiptImage || null, reportedAt: new Date().toISOString() };
  const action = body.action === 'renew' ? 'renew' : 'activate';
  job.paymentMethod = paymentMethod || job.paymentMethod;

  if (action === 'renew') {
    // Renewal doesn't unpublish a currently-active ad — it just queues a request for an admin
    // to extend expiresAt once the transfer is verified.
    job.renewalRequested = true;
    job.renewalProof = proof;
  } else {
    job.paymentProof = proof;
    if (job.status === 'pending_payment') job.status = 'awaiting_verification';
  }
  db.set('jobs', jobs);
  ok(res, { job, message: 'تم استلام تأكيدك، سنراجع الدفع ونؤكده خلال وقت قصير / payment report received, we will verify it shortly' });
}

// Admin moderation: approve a new ad, reject it, approve a pending renewal, or force a status.
async function adminSetStatus(req, res, params) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const jobs = db.get('jobs');
  const idx = jobs.findIndex(j => j.id === params.id);
  if (idx === -1) return notFound(res);
  const job = jobs[idx];
  const action = body.action;

  if (action === 'approve') {
    job.status = 'active';
    job.activatedAt = new Date().toISOString();
    const d = new Date();
    d.setDate(d.getDate() + JOB_DURATION_DAYS);
    job.expiresAt = d.toISOString();
  } else if (action === 'reject') {
    job.status = 'rejected';
  } else if (action === 'approve_renewal') {
    job.renewalRequested = false;
    job.renewalProof = null;
    const base = (job.expiresAt && new Date(job.expiresAt).getTime() > Date.now()) ? new Date(job.expiresAt) : new Date();
    base.setDate(base.getDate() + JOB_DURATION_DAYS);
    job.expiresAt = base.toISOString();
    job.status = 'active';
  } else if (action === 'reject_renewal') {
    job.renewalRequested = false;
    job.renewalProof = null;
  } else if (JOB_STATUSES.includes(action)) {
    job.status = action;
  } else {
    return badRequest(res, 'إجراء غير معروف / unknown action');
  }
  db.set('jobs', jobs);
  ok(res, { job });
}

// Admin: every job ad, every status, with applicant counts — for the moderation table.
function adminList(req, res) {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const apps = db.get('jobApplications');
  const items = db.get('jobs')
    .map(j => ({ ...j, applicantsCount: apps.filter(a => a.jobId === j.id).length }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  ok(res, { items });
}

// ---- Job seeker: free profile (stored on the user record) + applications ----

function getJobProfile(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  ok(res, { jobProfile: user.jobProfile || { headline: '', skills: '', bio: '', cvText: '' } });
}

async function updateJobProfile(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const users = db.get('users');
  const idx = users.findIndex(u => u.id === user.id);
  if (idx === -1) return notFound(res);
  const current = users[idx].jobProfile || {};
  users[idx].jobProfile = {
    headline: body.headline !== undefined ? body.headline : (current.headline || ''),
    skills: body.skills !== undefined ? body.skills : (current.skills || ''),
    bio: body.bio !== undefined ? body.bio : (current.bio || ''),
    cvText: body.cvText !== undefined ? body.cvText : (current.cvText || ''),
  };
  db.set('users', users);
  ok(res, { jobProfile: users[idx].jobProfile });
}

async function apply(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  const job = db.get('jobs').find(j => j.id === params.id);
  if (!job) return notFound(res, 'الوظيفة غير موجودة / job not found');
  if (job.status !== 'active' || isJobExpired(job)) return badRequest(res, 'هذا الإعلان غير متاح للتقديم حالياً / this job is not open for applications');

  let body;
  try { body = await readBody(req); } catch (e) { return badRequest(res, e.message); }

  const apps = db.get('jobApplications');
  if (apps.some(a => a.jobId === job.id && a.applicantUserId === user.id)) {
    return badRequest(res, 'لقد تقدمت لهذه الوظيفة مسبقاً / you already applied to this job');
  }
  const profile = user.jobProfile || {};
  const application = {
    id: db.nextId('jobApplications', 'APP-'),
    jobId: job.id, jobTitle: job.title, employerId: job.postedBy,
    applicantUserId: user.id,
    applicantName: user.name, applicantEmail: user.email, applicantPhone: user.phone || '',
    headline: profile.headline || '', skills: profile.skills || '', cvText: profile.cvText || '',
    coverNote: body.coverNote || '',
    createdAt: new Date().toISOString(),
  };
  apps.push(application);
  db.set('jobApplications', apps);
  created(res, { application });
}

function myApplications(req, res) {
  const user = requireAuth(req, res);
  if (!user) return;
  const items = db.get('jobApplications')
    .filter(a => a.applicantUserId === user.id)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  ok(res, { items });
}

// Employer (job owner) or admin: everyone who applied to one job.
function jobApplicants(req, res, params) {
  const user = requireAuth(req, res);
  if (!user) return;
  const job = db.get('jobs').find(j => j.id === params.id);
  if (!job) return notFound(res);
  const isOwner = user.role === 'admin' || job.postedBy === user.id;
  if (!isOwner) return forbidden(res, 'لا تملك صلاحية عرض المتقدمين / not allowed to view applicants');
  const items = db.get('jobApplications')
    .filter(a => a.jobId === job.id)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  ok(res, { items });
}

module.exports = {
  JOB_PLANS, RENEW_PRICE, JOB_STATUSES,
  list, featured, getOne, mine, create, update, remove, confirmPayment,
  adminSetStatus, adminList,
  getJobProfile, updateJobProfile, apply, myApplications, jobApplicants,
};
