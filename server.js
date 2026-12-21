// ChainRampart site + admin API. No dependencies: Node 20+.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = +process.env.PORT || 80;
const DATA_DIR = process.env.DATA_DIR || '/data';
const DB_FILE = path.join(DATA_DIR, 'db.json');
const REPORT_DIR = path.join(DATA_DIR, 'reports');
const MAX_PDF = 25 * 1024 * 1024;
const PUB = path.join(__dirname, 'public');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || '';
const SESSION_HOURS = 12;

// ---------- storage ----------
const DEFAULT_SETTINGS = {
  contactEmail: 'hello@chainrampart.com',
  telegram: 'chainrampart',
  accepting: true,
  foundingBanner: true,
  foundingSlots: 25,
  packages: [
    { name: 'Token', for: 'For token launches and presales', price: 590, loc: 300, days: '3–4 days', featured: false,
      features: ['Manual line-by-line review', 'Mint, tax, blacklist and owner-risk summary', 'One free fix review', 'Public report and verification ID'] },
    { name: 'Standard', for: 'For staking, vesting, presale, NFT and small DeFi', price: 1190, loc: 800, days: '5–7 days', featured: true,
      features: ['Two-researcher manual review', 'Fuzzing and invariant tests', 'Walkthrough call on findings', 'Two fix reviews and public report'] },
    { name: 'Protocol', for: 'For DEXs, lending, vaults and multi-contract systems', price: 2990, loc: 2000, days: '10–14 days', featured: false,
      features: ['Senior research team', 'Architecture and economic attack review', 'Admin key, upgrade and oracle review', 'Unlimited fix reviews for 30 days'] },
    { name: 'Enterprise', for: 'For bridges, L1/L2 and large codebases', price: null, loc: null, days: 'Scoped per project', featured: false,
      features: ['Dedicated team and timeline', 'Threat modelling workshop', 'Formal test suite hand-off', 'Post-launch support'] }
  ],
  addons: { extraLine: 2.5, rush: 40, nonEvm: 25, reaudit: 250, kyc: 290, kycEnabled: true }
};

let db;
function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { db = {}; }
  db.requests ||= []; db.reports ||= []; db.settings = { ...DEFAULT_SETTINGS, ...(db.settings || {}) };
  db.secret ||= crypto.randomBytes(32).toString('hex');
  saveDb();
}
let saveTimer = null;
function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, DB_FILE);
}
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(saveDb, 50); }

// ---------- helpers ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.js': 'text/javascript', '.css': 'text/css', '.ico': 'image/x-icon', '.json': 'application/json', '.pdf': 'application/pdf' };
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};
function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((ok, bad) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { bad(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { bad(new Error('bad json')); } });
    req.on('error', bad);
  });
}
function readRaw(req, limit) {
  return new Promise((ok, bad) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { bad(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', bad);
  });
}
const str = (v, max) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim().slice(0, max);
const clientIp = req => req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
const newId = p => p + '-' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

// simple per-key rate limiter
const buckets = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(); const b = buckets.get(key) || [];
  const recent = b.filter(t => now - t < windowMs);
  recent.push(now); buckets.set(key, recent);
  return recent.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of buckets) if (!v.some(t => now - t < 3600e3)) buckets.delete(k); }, 600e3).unref();

// ---------- auth ----------
function sign(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', db.secret + ADMIN_PASSWORD).update(data).digest('base64url');
  return data + '.' + mac;
}
function verifyToken(tok) {
  if (!tok || !ADMIN_PASSWORD) return false;
  const [data, mac] = tok.split('.');
  if (!data || !mac) return false;
  const want = crypto.createHmac('sha256', db.secret + ADMIN_PASSWORD).update(data).digest('base64url');
  if (want.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return false;
  try { return JSON.parse(Buffer.from(data, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
function cookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
}
const isAdmin = req => verifyToken(cookie(req, 'cr_admin'));
function passwordOk(p) {
  const a = crypto.createHash('sha256').update(String(p || '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return ADMIN_PASSWORD.length > 0 && crypto.timingSafeEqual(a, b);
}

// ---------- notifications ----------
function notifyTelegram(r) {
  if (!TG_TOKEN || !TG_CHAT) return;
  const text = `New audit request\n${r.name} <${r.email}>\nProject: ${r.project || '-'}\n${r.service} · ${r.chain} · ${r.loc || '?'} lines\n${r.repo || ''}`;
  const body = JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true });
  const rq = require('node:https').request({ hostname: 'api.telegram.org', path: `/bot${TG_TOKEN}/sendMessage`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } });
  rq.on('error', () => {}); rq.end(body);
}

// ---------- validation ----------
const STATUSES = ['new', 'contacted', 'quoted', 'in_progress', 'completed', 'rejected'];
function cleanRequest(b) {
  return {
    name: str(b.name, 120), email: str(b.email, 200), project: str(b.project, 160), chain: str(b.chain, 60),
    service: str(b.service, 80), loc: Math.max(0, Math.min(1e7, parseInt(b.loc, 10) || 0)) || null,
    repo: str(b.repo, 500), message: str(b.message, 4000)
  };
}
function cleanReport(b, old = {}) {
  const n = k => Math.max(0, parseInt(b[k] ?? old[k], 10) || 0);
  return {
    reportId: str(b.reportId ?? old.reportId, 40).toUpperCase(), project: str(b.project ?? old.project, 160),
    chain: str(b.chain ?? old.chain, 60), commit: str(b.commit ?? old.commit, 80), address: str(b.address ?? old.address, 120).toLowerCase(),
    date: str(b.date ?? old.date, 10), pdfUrl: /^(https?:\/\/|\/reports\/[\w-]+\.pdf$)/.test(str(b.pdfUrl ?? old.pdfUrl, 500)) ? str(b.pdfUrl ?? old.pdfUrl, 500) : '',
    hash: str(b.hash ?? old.hash, 100), critical: n('critical'), high: n('high'), medium: n('medium'), low: n('low'),
    published: Boolean(b.published ?? old.published)
  };
}
function cleanSettings(b) {
  const s = db.settings, out = { ...s };
  if ('contactEmail' in b) out.contactEmail = str(b.contactEmail, 200);
  if ('telegram' in b) out.telegram = str(b.telegram, 80).replace(/^@/, '');
  if ('accepting' in b) out.accepting = Boolean(b.accepting);
  if ('foundingBanner' in b) out.foundingBanner = Boolean(b.foundingBanner);
  if ('foundingSlots' in b) out.foundingSlots = Math.max(0, parseInt(b.foundingSlots, 10) || 0);
  if (Array.isArray(b.packages)) out.packages = b.packages.slice(0, 6).map(p => ({
    name: str(p.name, 40), for: str(p.for, 120), price: p.price === null || p.price === '' ? null : Math.max(0, +p.price || 0),
    loc: p.loc === null || p.loc === '' ? null : Math.max(1, parseInt(p.loc, 10) || 1), days: str(p.days, 40), featured: Boolean(p.featured),
    features: (Array.isArray(p.features) ? p.features : []).slice(0, 8).map(f => str(f, 120)).filter(Boolean)
  }));
  if (b.addons && typeof b.addons === 'object') {
    const a = b.addons, num = (v, d) => (v === undefined ? d : Math.max(0, +v || 0));
    out.addons = { extraLine: num(a.extraLine, s.addons.extraLine), rush: num(a.rush, s.addons.rush), nonEvm: num(a.nonEvm, s.addons.nonEvm),
      reaudit: num(a.reaudit, s.addons.reaudit), kyc: num(a.kyc, s.addons.kyc), kycEnabled: a.kycEnabled === undefined ? s.addons.kycEnabled : Boolean(a.kycEnabled) };
  }
  return out;
}
const csvCell = v => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };

// ---------- routes ----------
async function api(req, res, url) {
  const p = url.pathname, m = req.method;

  if (p === '/api/settings' && m === 'GET') return send(res, 200, db.settings);

  if (p === '/api/requests' && m === 'POST') {
    if (limited('req:' + clientIp(req), 5, 600e3)) return send(res, 429, { error: 'Too many requests. Please try again later or email us.' });
    const b = await readBody(req);
    if (b.website) return send(res, 200, { ok: true }); // honeypot
    if (!db.settings.accepting) return send(res, 503, { error: 'We are not taking new requests right now.' });
    const r = cleanRequest(b);
    if (!r.name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) return send(res, 400, { error: 'Please add your name and a valid email.' });
    const rec = { id: newId('rq'), createdAt: new Date().toISOString(), ...r, status: 'new', notes: '', quote: null, updatedAt: null };
    db.requests.unshift(rec); save(); notifyTelegram(rec);
    return send(res, 201, { ok: true, id: rec.id });
  }

  if (p === '/api/verify' && m === 'GET') {
    if (limited('vf:' + clientIp(req), 60, 60e3)) return send(res, 429, { error: 'Slow down' });
    const q = str(url.searchParams.get('q'), 120).toLowerCase();
    if (!q) return send(res, 400, { error: 'Missing query' });
    const r = db.reports.find(x => x.published && (x.reportId.toLowerCase() === q || (x.address && x.address === q)));
    if (!r) return send(res, 404, { found: false });
    const { reportId, project, chain, commit, address, date, pdfUrl, hash, critical, high, medium, low } = r;
    return send(res, 200, { found: true, report: { reportId, project, chain, commit, address, date, pdfUrl, hash, critical, high, medium, low } });
  }

  // ----- admin -----
  if (p === '/api/admin/login' && m === 'POST') {
    if (!ADMIN_PASSWORD) return send(res, 503, { error: 'Admin password is not set on the server yet (ADMIN_PASSWORD).' });
    if (limited('login:' + clientIp(req), 8, 900e3)) return send(res, 429, { error: 'Too many attempts. Wait 15 minutes.' });
    const b = await readBody(req, 4096);
    if (!passwordOk(b.password)) return send(res, 401, { error: 'Wrong password.' });
    const tok = sign({ exp: Date.now() + SESSION_HOURS * 3600e3 });
    return send(res, 200, { ok: true }, { 'Set-Cookie': `cr_admin=${tok}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}` });
  }
  if (p === '/api/admin/logout' && m === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': 'cr_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });
  if (!p.startsWith('/api/admin/')) return send(res, 404, { error: 'Not found' });
  if (!isAdmin(req)) return send(res, 401, { error: 'Login required', configured: Boolean(ADMIN_PASSWORD) });
  if (p === '/api/admin/upload' && m === 'POST') {
    if (!(req.headers['content-type'] || '').startsWith('application/pdf')) return send(res, 415, { error: 'PDF files only' });
    const id = str(url.searchParams.get('id'), 40).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]{2,39}$/.test(id)) return send(res, 400, { error: 'Fill in a valid Report ID first (for example CR-2026-0002).' });
    const buf = await readRaw(req, MAX_PDF);
    if (buf.length < 100 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') return send(res, 400, { error: 'That file is not a PDF.' });
    const tmp = path.join(REPORT_DIR, id + '.pdf.tmp');
    fs.writeFileSync(tmp, buf); fs.renameSync(tmp, path.join(REPORT_DIR, id + '.pdf'));
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    return send(res, 201, { url: `/reports/${id}.pdf`, hash, bytes: buf.length });
  }
  if (m !== 'GET' && !(req.headers['content-type'] || '').includes('application/json') && m !== 'DELETE') return send(res, 415, { error: 'JSON only' });

  if (p === '/api/admin/me') return send(res, 200, { ok: true, telegram: Boolean(TG_TOKEN && TG_CHAT) });
  if (p === '/api/admin/requests' && m === 'GET') return send(res, 200, db.requests);
  let mm = p.match(/^\/api\/admin\/requests\/([\w-]+)$/);
  if (mm) {
    const i = db.requests.findIndex(x => x.id === mm[1]);
    if (i < 0) return send(res, 404, { error: 'Not found' });
    if (m === 'DELETE') { db.requests.splice(i, 1); save(); return send(res, 200, { ok: true }); }
    if (m === 'PATCH') {
      const b = await readBody(req), r = db.requests[i];
      if ('status' in b && STATUSES.includes(b.status)) r.status = b.status;
      if ('notes' in b) r.notes = str(b.notes, 8000);
      if ('quote' in b) r.quote = b.quote === '' || b.quote === null ? null : Math.max(0, +b.quote || 0);
      r.updatedAt = new Date().toISOString(); save(); return send(res, 200, r);
    }
  }
  if (p === '/api/admin/export.csv' && m === 'GET') {
    const cols = ['createdAt', 'status', 'name', 'email', 'project', 'chain', 'service', 'loc', 'repo', 'quote', 'message', 'notes'];
    const csv = [cols.join(','), ...db.requests.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\n');
    return send(res, 200, csv, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="chainrampart-requests.csv"' });
  }
  if (p === '/api/admin/reports' && m === 'GET') return send(res, 200, db.reports);
  if (p === '/api/admin/reports' && m === 'POST') {
    const r = cleanReport(await readBody(req));
    if (!r.reportId || !r.project) return send(res, 400, { error: 'Report ID and project are required.' });
    if (db.reports.some(x => x.reportId === r.reportId)) return send(res, 409, { error: 'That report ID already exists.' });
    const rec = { id: newId('rp'), createdAt: new Date().toISOString(), ...r };
    db.reports.unshift(rec); save(); return send(res, 201, rec);
  }
  mm = p.match(/^\/api\/admin\/reports\/([\w-]+)$/);
  if (mm) {
    const i = db.reports.findIndex(x => x.id === mm[1]);
    if (i < 0) return send(res, 404, { error: 'Not found' });
    if (m === 'DELETE') { db.reports.splice(i, 1); save(); return send(res, 200, { ok: true }); }
    if (m === 'PATCH') {
      const r = cleanReport(await readBody(req), db.reports[i]);
      if (db.reports.some((x, j) => j !== i && x.reportId === r.reportId)) return send(res, 409, { error: 'That report ID already exists.' });
      db.reports[i] = { ...db.reports[i], ...r }; save(); return send(res, 200, db.reports[i]);
    }
  }
  if (p === '/api/admin/settings' && m === 'GET') return send(res, 200, db.settings);
  if (p === '/api/admin/settings' && m === 'PUT') { db.settings = cleanSettings(await readBody(req)); save(); return send(res, 200, db.settings); }
  return send(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' ) p = '/index.html';
  if (p === '/admin' || p === '/admin/') p = '/admin.html';
  const up = p.match(/^\/reports\/([A-Z0-9][A-Z0-9-]{2,39})\.pdf$/i);
  if (up) {
    const f = path.join(REPORT_DIR, up[1].toUpperCase() + '.pdf');
    if (fs.existsSync(f)) return fs.readFile(f, (err, buf) => {
      if (err) return send(res, 404, 'Not found');
      res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="ChainRampart-${up[1].toUpperCase()}.pdf"`, 'Cache-Control': 'no-cache' }); res.end(buf);
    });
  }
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB + path.sep)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found');
    const ext = path.extname(file);
    const h = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400' };
    if (p === '/admin.html') { h['X-Robots-Tag'] = 'noindex'; }
    res.writeHead(200, { ...SEC_HEADERS, ...h }); res.end(buf);
  });
}

loadDb();
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    serveStatic(req, res, url);
  } catch (e) {
    send(res, e.message === 'too large' ? 413 : 400, { error: e.message === 'bad json' ? 'Invalid request' : 'Request failed' });
  }
}).listen(PORT, () => console.log(`ChainRampart listening on ${PORT}${ADMIN_PASSWORD ? '' : ' (ADMIN_PASSWORD not set: admin login disabled)'}`));
process.on('SIGTERM', () => { clearTimeout(saveTimer); saveDb(); process.exit(0); });
