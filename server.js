import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './lib/db.js';
import { createStorage } from './lib/storage.js';
import { prepareTemplate, makePreview, cutClip, frameAt, MIN_TEMPLATE_SECONDS, MAX_TEMPLATE_SECONDS } from './lib/media.js';
import { analyzeTemplate, fallbackBrief, usability } from './lib/brief.js';
import { findCharacters } from './lib/characters.js';
import { buildPersona } from './lib/persona.js';
import { downloadClip, hasYtdlp, parseTime } from './lib/fetchvideo.js';
import { buildHybrid, HYBRID_PRICE, KEYFRAMES } from './lib/hybrid.js';
import { startRender, resumeRender, estimateCost, settings, planFor, ENGINES, events } from './lib/pipeline.js';
import {
  COLORS, FREE_TRIAL_CENTS, DEFAULT_DAILY_LIMIT, newId, newToken, slugFor, priceCents,
  balanceCents, rendersToday, addLedger, faceUsable,
} from './lib/rooms.js';
import { googleClientId, googleAuthEnabled, verifyGoogleCredential, phoneAuthEnabled, maskPhone, sendCode, checkCode } from './lib/auth.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
for (const d of ['uploads', 'templates', 'renders', 'personas', 'hybrids', 'sources']) fs.mkdirSync(path.join(DATA, d), { recursive: true });

const db = await openDb(DATA);
const storage = await createStorage(db, DATA);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  const bye = setTimeout(() => process.exit(0), 8000); // don't hang a redeploy if the database is unreachable
  db.close().catch((e) => console.error('db close:', e.message)).finally(() => { clearTimeout(bye); process.exit(0); });
});

// Stored template paths are absolute; if the folder moved (or another Mac runs it), re-root them under ./data.
const reroot = (p) => (p && !fs.existsSync(p) && p.includes(`${path.sep}data${path.sep}`) ? path.join(DATA, p.split(`${path.sep}data${path.sep}`).pop()) : p);
for (const t of db.list('templates')) for (const k of Object.keys(t.files || {})) t.files[k] = reroot(t.files[k]);

const upload = multer({ dest: path.join(DATA, 'uploads'), limits: { fileSize: 300 * 1024 * 1024 } });
const rel = (p) => path.relative(DATA, p);
const media = (p) => (p ? storage.url(p) : null);
const now = () => new Date().toISOString();
const DEFAULT_ENGINE = ENGINES[process.env.BLOOP_ENGINE] ? process.env.BLOOP_ENGINE : 'kling';

// ======================================================================
// Public shapes
// ======================================================================
const brief = (t) => t.brief || { ...fallbackBrief(), main_subject: t.qa?.vision?.main_subject || null };
const publicTemplate = (t) => ({
  id: t.id, title: t.title, duration_s: t.duration_s, width: t.width, height: t.height,
  renders: t.renders || 0, created_at: t.created_at, room_id: t.room_id || null,
  clip_url: media(rel(t.files.clip)), thumb_url: media(rel(t.files.thumb)), frame_url: media(rel(t.files.frame)),
  brief: brief(t), analyzing: !!t.analyzing,
  remix_of: t.parent_render_id || null, protect: !!t.protect, source_url: t.source_url || null, source_start_s: t.source_start_s ?? null, source_id: t.source_id || null, usability: usability(t),
  characters_status: t.characters_status || null, main_character: t.main_character ?? null,
  characters: (t.characters || []).map((c) => ({ index: c.index, label: c.label, box: c.box, mask_url: media(c.mask_path) })),
  est_cost: Object.fromEntries(Object.keys(ENGINES).map((e) => [e, estimateCost(t, e)])), hybrid_cost: HYBRID_PRICE * (1 + KEYFRAMES.length),
  price_cents: priceCents(estimateCost(t, DEFAULT_ENGINE)),
});
const publicPersona = (p) => p && ({
  id: p.id, status: p.status, error: p.error || null, warnings: p.warnings || [], subject_check: p.subject_check || null,
  cost_usd: p.cost_usd ?? null, original_url: media(p.original_path), clean_url: media(p.clean_path),
  angles: (p.angles || []).map((a) => ({ key: a.key, label: a.label, url: media(a.path) })),
});
const publicHybrid = (h) => h && ({
  id: h.id, template_id: h.template_id, persona_id: h.persona_id, face_id: h.face_id || null, room_id: h.room_id || null,
  created_by: h.created_by || null, status: h.status, error: h.error || null,
  image_url: media(h.image_path), character: h.character ?? null, still_check: h.still_check || null,
  stills: (h.stills || []).map((k) => ({ at_s: k.at_s, status: k.status, error: k.error || null, check: k.check || null, image_url: media(k.image_path), frame_url: media(k.frame_path) })), target: h.brief?.main_subject || null, notes: h.notes || null, prompt: h.prompt || null, cost_usd: h.cost_usd ?? null, took_s: h.took_s ?? null, created_at: h.created_at,
});
const publicRender = (r) => ({
  id: r.id, group_id: r.group_id || null, template_id: r.template_id, persona_id: r.persona_id || null, hybrid_id: r.hybrid_id || null,
  face_id: r.face_id || null, room_id: r.room_id || null, created_by: r.created_by || null,
  engine: r.engine || r.mode || null, engine_name: ENGINES[r.engine]?.name || (r.mode ? 'older version' : ''), status: r.status,
  plan: r.engine ? planFor(r.engine, !!db.get('templates', r.template_id)?.protect) : null,
  queue_position: r.queue_position ?? null, started_at: r.started_at || null, fal_request_id: r.fal_request_id || null,
  direction: r.direction || r.notes || null, prompt: r.prompt || null, error: r.error || null,
  est_cost_usd: r.est_cost_usd ?? null, cost_usd: r.cost_usd ?? null, price_cents: r.price_cents ?? null, refunded: !!r.refunded,
  latency_s: r.latency_s ?? null, created_at: r.created_at,
  output_url: media(r.output_path), persona: r.persona_id ? publicPersona(db.get('personas', r.persona_id)) : null,
  hybrid: r.hybrid_id ? publicHybrid(db.get('hybrids', r.hybrid_id)) : null,
  retried: !!r.retried, swap_check: r.swap_check ? { ok: r.swap_check.ok, ssim: r.swap_check.ssim ?? null, noop: !!r.swap_check.noop, frames: r.swap_check.frames || null, reason: r.swap_check.reason || null } : null,
  attempts: (r.attempts || []).map((a) => ({ engine: a.engine, reason: a.swap_check?.reason || null, frames: a.swap_check?.frames || null, output_url: media(a.output_path) })),
  protect: r.protect ? { region: r.protect.region || null, error: r.protect.error || null, full_url: media(r.protect.full_path) } : null,
});

// ======================================================================
// Engine operations (shared by the studio API and the room API)
// ======================================================================
async function runAnalysis(id, keepUserDirection, target) {
  const t = db.get('templates', id);
  db.update('templates', id, { analyzing: true });
  const fixed = target || (t.brief?.target_source === 'user' ? t.brief.main_subject : null); // a user-chosen target survives
  const b = await analyzeTemplate(t, { target: fixed });
  const cur = db.get('templates', id);
  if (keepUserDirection && cur.brief?.source === 'user') { b.direction = cur.brief.direction; b.source = 'user'; }
  db.update('templates', id, { brief: b, analyzing: false });
  runCharacters(id);
}

// Who could be replaced: SAM 3 finds every person/animal on frame 1, a vision model names them.
async function runCharacters(id) {
  db.update('templates', id, { characters_status: 'finding', characters_error: null });
  try {
    const r = await findCharacters(db.get('templates', id), DATA);
    db.update('templates', id, { characters: r.characters, main_character: r.main_character, characters_status: 'done', characters_cost_usd: r.cost_usd });
  } catch (e) {
    console.error('[characters]', e);
    db.update('templates', id, { characters_status: 'failed', characters_error: String(e?.message || e).slice(0, 300) });
  }
}

// A hybrid that swaps someone other than the template's main character carries its own brief.
function briefForCharacter(t, ci) {
  const cs = t.characters || [];
  if (ci == null || !cs[ci] || ci === t.main_character) return null;
  const target = cs[ci].label;
  const others = cs.filter((c) => c.index !== ci).map((c) => c.label);
  return {
    ...brief(t), main_subject: target, target_source: 'user', keep: others.slice(0, 6),
    direction: `Replace only the ${target.replace(/^the /i, '')}.${others.length ? ` Keep ${others.join(', ')} exactly as they are.` : ''} Keep the rest of the scene exactly as in the original.`,
  };
}

async function createTemplate(srcPath, { title, direction, target, room_id = null, created_by = null, parent_render_id = null, protect = false, source_url = null, source_start_s = null, source_id = null }) {
  const id = newId();
  try {
    const prepared = await prepareTemplate(srcPath, path.join(DATA, 'templates', id));
    const userDir = (direction || '').trim();
    db.insert('templates', {
      id, title: (title || 'Untitled').slice(0, 120), status: 'live', created_at: now(), renders: 0, ...prepared,
      room_id, created_by, parent_render_id, protect, source_url, source_start_s, source_id,
      brief: target ? { ...fallbackBrief(), main_subject: target, target_source: 'user' }
        : userDir ? { ...fallbackBrief(), direction: userDir.slice(0, 400), source: 'user' } : null,
    });
    db.update('templates', id, { analyzing: true });
    runAnalysis(id, !target, target); // background: who gets replaced + what to keep
    return db.get('templates', id);
  } catch (e) {
    fs.rmSync(path.join(DATA, 'templates', id), { recursive: true, force: true });
    throw e;
  }
}

// Personas are reused by photo content: the same photo (any room, any upload) never pays for a rebuild.
const fileHash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function createPersona(file) {
  const hash = fileHash(file.path);
  const same = db.find('personas', (p) => p.hash === hash && p.status !== 'failed');
  if (same) { fs.rmSync(file.path, { force: true }); return same; }
  const id = newId();
  const dir = path.join(DATA, 'personas', id);
  fs.mkdirSync(dir, { recursive: true });
  const original = path.join(dir, `original${(path.extname(file.originalname) || '.jpg').toLowerCase()}`);
  fs.renameSync(file.path, original);
  db.insert('personas', { id, original_path: rel(original), hash, status: 'queued', created_at: now() });
  buildPersona(db, id, DATA);
  return db.get('personas', id);
}

async function createHybrid({ template, persona, direction, notes, room_id = null, created_by = null, face_id = null, character = null }) {
  const id = newId();
  const ci = Number.isInteger(character) ? character : null;
  const own = briefForCharacter(template, ci);
  db.insert('hybrids', {
    id, template_id: template.id, persona_id: persona.id, face_id, room_id, created_by,
    status: template.brief?.main_subject ? 'queued' : 'analyzing',
    character: ci, brief: own,
    direction: (direction ?? (own || brief(template)).direction ?? '').trim().slice(0, 400) || null,
    notes: (notes || '').trim().slice(0, 300) || null, created_at: now(),
  });
  (async () => {
    if (!template.brief || !template.brief.main_subject) await runAnalysis(template.id, true);
    buildHybrid(db, id, DATA);
  })();
  return db.get('hybrids', id);
}

function createRender({ template, hybrid, engine, direction, room_id = null, created_by = null, price_cents = null, group_id = null }) {
  const r = db.insert('renders', {
    id: newId(), group_id, template_id: template.id, persona_id: hybrid.persona_id, hybrid_id: hybrid.id, face_id: hybrid.face_id || null,
    engine, direction: (direction ?? (hybrid.brief ? hybrid.direction : brief(template).direction) ?? '').trim().slice(0, 400) || null, status: 'queued',
    est_cost_usd: estimateCost(template, engine), price_cents, room_id, created_by, created_at: now(), updated_at: now(),
  });
  startRender(db, r.id, DATA);
  return r;
}

// Failed room renders are refunded to the pool.
events.on('render:failed', (id) => {
  const r = db.get('renders', id);
  if (!r?.room_id || !r.price_cents || r.refunded) return;
  addLedger(db, { room_id: r.room_id, member_id: r.created_by, amount_cents: r.price_cents, kind: 'refund', ref: r.id, note: 'Render failed' });
  db.update('renders', id, { refunded: true });
});

// ======================================================================
// App
// ======================================================================
const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.get('/healthz', (_req, res) => res.send('ok'));

// ----- hosting guards (all optional; unset = local behaviour) -----
// ADMIN_PASSWORD     protects /studio, the studio API and /api/admin/* with HTTP basic auth (any username).
// BLOOP_ACCESS_CODE  required to create a room (joining by link stays open).
// TEST_TOPUPS=off    turns off the fake "+$5/$10/$20" buttons; add credit with /api/admin/rooms/:slug/credit instead.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ACCESS_CODE = process.env.BLOOP_ACCESS_CODE || '';
const TEST_TOPUPS = !/^(0|off|false|no)$/i.test(process.env.TEST_TOPUPS || 'on');
const adminOnly = (req, res, next) => {
  if (!ADMIN_PASSWORD) return next();
  const [, b64] = (req.get('authorization') || '').split(' ');
  const pass = b64 ? Buffer.from(b64, 'base64').toString().split(':').slice(1).join(':') : '';
  if (pass === ADMIN_PASSWORD) return next();
  res.set('WWW-Authenticate', 'Basic realm="bloop admin"').status(401).send('Admin only');
};
const STUDIO_API = /^\/api\/(templates|personas|hybrids|renders)(\/|$)/;
app.use((req, res, next) => (req.path === '/studio' || req.path === '/studio.html' || STUDIO_API.test(req.path) || req.path.startsWith('/api/admin/') ? adminOnly(req, res, next) : next()));

app.use('/media', express.static(DATA));
// Local copy gone (e.g. a new container without the volume) but it's in R2: send the browser there.
app.use('/media', (req, res, next) => {
  const remote = storage.remoteUrl(decodeURIComponent(req.path.replace(/^\/+/, '')));
  remote ? res.redirect(302, remote) : next();
});
app.get('/studio', (_req, res) => res.sendFile(path.join(ROOT, 'public', 'studio.html')));
app.use(express.static(path.join(ROOT, 'public')));
const bad = (res, code, error, extra = {}) => res.status(code).json({ error, ...extra });
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error(e); bad(res, 500, e.message); });

app.get('/api/settings', (_req, res) => res.json({ ...settings(), app: 'bloop', default_engine: DEFAULT_ENGINE, links: hasYtdlp(), access_code: !!ACCESS_CODE, test_topups: TEST_TOPUPS, google_auth: googleAuthEnabled(), google_client_id: googleClientId(), phone_auth: phoneAuthEnabled() }));
app.get('/api/engines', (_req, res) => res.json({ default: DEFAULT_ENGINE, engines: Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [k, v.name])) }));

// Link → template: yt-dlp grabs ~11s starting at `start` (or the link's own ?t=), then the normal template prep runs.
async function templateFromLink(body, extra = {}) {
  const work = path.join(DATA, 'uploads', `link-${newId()}`);
  try {
    const d = await downloadClip(body?.url, { start: body?.start, end: body?.end, workDir: work, minLength: MIN_TEMPLATE_SECONDS, maxLength: MAX_TEMPLATE_SECONDS });
    const title = String(body?.title || '').trim() || d.title;
    return await createTemplate(d.file, { title, source_url: d.source_url, source_start_s: d.start_s, direction: body?.direction, ...extra });
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

// ======================================================================
// Rooms
// ======================================================================
const roomBySlug = (slug) => db.find('rooms', (r) => r.slug === slug);
const memberOf = (req, room) => {
  const token = req.get('x-bloop-member');
  return token ? db.find('members', (m) => m.token === token && m.room_id === room.id) : null;
};
// Resolves the room and the calling member (the token from joining is the only identity).
const inRoom = () => (req, res, next) => {
  const room = roomBySlug(req.params.slug);
  if (!room) return bad(res, 404, 'Room not found');
  const me = memberOf(req, room);
  if (!me) return bad(res, 401, 'Join the room first', { code: 'not_member' });
  req.room = room; req.me = me; next();
};

const publicMember = (m) => ({ id: m.id, name: m.name, color: m.color, joined_at: m.created_at });
const publicFace = (f) => ({
  id: f.id, label: f.label, kind: f.kind, status: f.status, added_by: f.added_by, subject_member_id: f.subject_member_id || null,
  created_at: f.created_at, persona: publicPersona(db.get('personas', f.persona_id)),
});

// ----- drafts: every edit a member has going (trim → template → who → frame 1 → video), so they can leave and come back -----
function saveDraft(room, me, id, patch) {
  let d = id ? db.get('drafts', id) : null;
  if (!d || d.room_id !== room.id || d.member_id !== me.id) d = db.insert('drafts', { id: newId(), room_id: room.id, member_id: me.id, created_at: now() });
  db.update('drafts', d.id, { ...patch, dismissed: false, updated_at: now() });
  return db.get('drafts', d.id);
}
const draftForHybrid = (room, me, hybridId) => db.find('drafts', (d) => d.room_id === room.id && d.member_id === me.id && d.hybrid_id === hybridId);
// What a draft is waiting on, where to resume it, and a picture for it. null = nothing to show (finished or empty).
function draftView(d, room) {
  const r = d.render_id ? db.get('renders', d.render_id) : null;
  const h = d.hybrid_id ? db.get('hybrids', d.hybrid_id) : null;
  const t = db.get('templates', d.template_id || h?.template_id || r?.template_id);
  const src = d.source_id ? db.get('sources', d.source_id) : null;
  const face = d.face_id ? db.get('faces', d.face_id) : null;
  let stage;
  if (r) stage = r.status === 'done' ? null
    : r.status === 'failed' ? { label: r.refunded ? 'Video failed · refunded' : 'Video failed', bad: true, error: r.error, href: `#result/${r.id}` }
    : { label: 'Video cooking', busy: true, href: `#result/${r.id}` };
  else if (h) stage = h.status === 'failed' ? { label: 'Frame 1 didn’t work', bad: true, error: h.error, href: `#frame/${h.id}` }
    : h.status === 'done' ? { label: 'Frames ready', href: `#frame/${h.id}` } : { label: h.image_path ? 'Making the middle and end frames' : 'Making frame 1', busy: true, href: `#frame/${h.id}` };
  else if (t && t.status === 'live') stage = t.analyzing ? { label: 'Checking the template', busy: true, href: `#check/${t.id}` }
    : d.step === 'who' ? { label: face ? `Going in: ${face.label}` : 'Picking who goes in', href: `#who/${t.id}` } : { label: 'Template picked', href: `#check/${t.id}` };
  else if (src) stage = { label: 'Ready to trim', href: `#trim/${src.id}` };
  else if (d.link?.status === 'downloading') stage = { label: 'Getting the video', busy: true, href: null };
  else if (d.link?.status === 'failed') stage = { label: 'Link didn’t work', bad: true, error: d.link.error, href: null };
  if (!stage) return null;
  const thumb = media(h?.image_path) || (t ? media(rel(t.files.thumb)) : null) || (src ? `/api/rooms/${room.slug}/sources/${src.id}/frame?t=${(src.start_hint_s || 0).toFixed(1)}` : null);
  return {
    id: d.id, ...stage, thumb_url: thumb, title: t?.title || src?.title || d.link?.url || 'Draft',
    template_id: t?.id || null, source_id: src?.id || null, hybrid_id: h?.id || null, render_id: r?.id || null,
    character: d.character ?? h?.character ?? null, face_id: d.face_id || h?.face_id || null, face_label: face?.label || null, notes: d.notes ?? h?.notes ?? null,
    link: d.link || null, step: d.step || null, updated_at: d.updated_at || d.created_at,
  };
}

function roomState(room, me) {
  const members = db.where('members', (m) => m.room_id === room.id);
  const faces = db.where('faces', (f) => f.room_id === room.id && f.status !== 'declined');
  const likes = db.where('likes', (l) => l.room_id === room.id);
  const myDrafts = db.where('drafts', (d) => d.room_id === room.id && d.member_id === me.id && !d.dismissed)
    .map((d) => draftView(d, room)).filter(Boolean).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 24);
  // Recent ones, plus anything an open draft points at (however old), so every draft can be resumed.
  const hIds = new Set(myDrafts.map((d) => d.hybrid_id).filter(Boolean)), rIds = new Set(myDrafts.map((d) => d.render_id).filter(Boolean));
  const hAll = db.where('hybrids', (h) => h.room_id === room.id), rAll = db.where('renders', (r) => r.room_id === room.id);
  const hybrids = hAll.filter((h, i) => i >= hAll.length - 12 || hIds.has(h.id)).reverse();
  const renders = rAll.filter((r, i) => i >= rAll.length - 30 || rIds.has(r.id)).reverse();
  const ledger = db.where('ledger', (l) => l.room_id === room.id);
  const tpl = (id) => { const t = db.get('templates', id); return t ? { id: t.id, title: t.title, thumb_url: media(rel(t.files.thumb)), price_cents: priceCents(estimateCost(t, DEFAULT_ENGINE)),
    prices: Object.fromEntries(Object.keys(ENGINES).map((e) => [e, priceCents(estimateCost(t, e))])) } : null; };
  const face = (id) => { const f = db.get('faces', id); return f ? { id: f.id, label: f.label } : null; };
  return {
    room: { id: room.id, name: room.name, slug: room.slug, access_code: room.access_code || null, created_at: room.created_at, daily_limit: room.daily_limit, balance_cents: balanceCents(db, room.id) },
    me: { ...publicMember(me), renders_today: rendersToday(db, me.id) },
    members: members.map(publicMember),
    faces: faces.map(publicFace),
    my_drafts: myDrafts,
    drafts: hybrids.map((h) => ({ ...publicHybrid(h), template: tpl(h.template_id), face: face(h.face_id),
      likes: likes.filter((l) => l.hybrid_id === h.id).map((l) => l.member_id) })),
    renders: renders.map((r) => ({ ...publicRender(r), template: tpl(r.template_id), face: face(r.face_id) })),
    contributions: members.map((m) => ({ member_id: m.id, cents: ledger.filter((l) => l.member_id === m.id && l.kind === 'topup').reduce((s, l) => s + l.amount_cents, 0) })),
    ledger: ledger.slice(-30).reverse().map((l) => ({ id: l.id, member_id: l.member_id, amount_cents: l.amount_cents, kind: l.kind, note: l.note, ref: l.ref, created_at: l.created_at })),
  };
}

// ----- user auth (Google Sign-In + optional Twilio Verify) -----
const authUser = (req) => {
  const tok = String(req.get('x-bloop-user') || '').trim();
  return tok ? db.find('users', (u) => u.token === tok) : null;
};
const publicUser = (u) => u && ({
  id: u.id,
  name: u.name || null,
  email: u.email || null,
  picture: u.picture || null,
  phone_masked: u.phone ? maskPhone(u.phone) : null,
  label: u.name || u.email || (u.phone ? maskPhone(u.phone) : 'Signed in'),
  created_at: u.created_at,
});
function userRooms(u) {
  if (!u) return [];
  return db.where('members', (m) => m.user_id === u.id)
    .map((m) => {
      const r = db.get('rooms', m.room_id);
      if (!r) return null;
      const members_count = db.where('members', (x) => x.room_id === r.id).length;
      const renders_count = db.where('renders', (x) => x.room_id === r.id && x.status === 'done').length;
      return {
        slug: r.slug, name: r.name, member_id: m.id, member_name: m.name, member_token: m.token,
        balance_cents: balanceCents(db, r.id), members_count, renders_count, created_at: m.created_at,
      };
    })
    .filter(Boolean)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}
function claimMemberTokens(u, tokens) {
  if (!u || !Array.isArray(tokens)) return;
  for (const tok of tokens) {
    if (typeof tok !== 'string' || !tok) continue;
    const m = db.find('members', (x) => x.token === tok);
    if (m && !m.user_id) db.update('members', m.id, { user_id: u.id });
  }
}

app.post('/api/auth/google', wrap(async (req, res) => {
  if (!googleAuthEnabled()) return bad(res, 503, 'Google sign-in is not configured yet.');
  try {
    const g = await verifyGoogleCredential(req.body?.credential);
    let user = db.find('users', (u) => u.google_sub === g.sub || (g.email && u.email === g.email));
    if (!user) {
      user = db.insert('users', { id: newId(), google_sub: g.sub, email: g.email, name: g.name, picture: g.picture, token: newToken(), created_at: now() });
    } else {
      user = db.update('users', user.id, {
        google_sub: g.sub,
        email: g.email || user.email || null,
        name: user.name || g.name || null,
        picture: g.picture || user.picture || null,
      });
    }
    claimMemberTokens(user, req.body?.claim_tokens);
    res.json({ user_token: user.token, user: publicUser(user), rooms: userRooms(user) });
  } catch (e) { bad(res, 400, e.message); }
}));

app.post('/api/auth/start', wrap(async (req, res) => {
  if (!phoneAuthEnabled()) return bad(res, 503, 'Phone sign-in is not configured yet.');
  try {
    const r = await sendCode(req.body?.phone);
    res.json({ ok: true, phone_masked: maskPhone(r.phone), mock: !!r.mock });
  } catch (e) { bad(res, 400, e.message); }
}));

app.post('/api/auth/verify', wrap(async (req, res) => {
  if (!phoneAuthEnabled()) return bad(res, 503, 'Phone sign-in is not configured yet.');
  try {
    const { phone } = await checkCode(req.body?.phone, req.body?.code);
    const name = String(req.body?.name || '').trim().slice(0, 30) || null;
    let user = db.find('users', (u) => u.phone === phone);
    if (!user) user = db.insert('users', { id: newId(), phone, name, token: newToken(), created_at: now() });
    else if (name && !user.name) user = db.update('users', user.id, { name });
    claimMemberTokens(user, req.body?.claim_tokens);
    res.json({ user_token: user.token, user: publicUser(user), rooms: userRooms(user) });
  } catch (e) { bad(res, 400, e.message); }
}));

app.get('/api/me', (req, res) => {
  const user = authUser(req);
  if (!user) return bad(res, 401, 'Not signed in');
  res.json({ user: publicUser(user), rooms: userRooms(user) });
});

app.post('/api/me/claim', (req, res) => {
  const user = authUser(req);
  if (!user) return bad(res, 401, 'Not signed in');
  claimMemberTokens(user, req.body?.tokens);
  res.json({ user: publicUser(user), rooms: userRooms(user) });
});

// Create a room: the creator sets an access code for the room and becomes its first member.
app.post('/api/rooms', (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 40);
  const creator = String(req.body?.creator_name || '').trim().slice(0, 30) || 'Me';
  const roomCode = String(req.body?.room_code ?? req.body?.access_code ?? '').trim().slice(0, 40);
  if (!name) return bad(res, 400, 'Name your room');
  if (!roomCode) return bad(res, 400, 'Create an access code for your room', { code: 'access_code' });
  const user = authUser(req);
  if (user && !user.name && creator && creator !== 'Me') db.update('users', user.id, { name: creator });
  const room = db.insert('rooms', { id: newId(), name, slug: slugFor(name, (s) => !!roomBySlug(s)), access_code: roomCode, daily_limit: DEFAULT_DAILY_LIMIT, created_at: now() });
  const me = db.insert('members', { id: newId(), room_id: room.id, user_id: user?.id || null, name: creator, token: newToken(), color: COLORS[0], created_at: now() });
  db.update('rooms', room.id, { created_by: me.id });
  if (req.body?.free_trial !== false && FREE_TRIAL_CENTS > 0) addLedger(db, { room_id: room.id, member_id: null, amount_cents: FREE_TRIAL_CENTS, kind: 'trial', note: 'Free trial' });
  res.json({ token: me.token, ...roomState(room, me) });
});

// Public preview for the join screen (no auth).
app.get('/api/rooms/:slug/preview', (req, res) => {
  const room = roomBySlug(req.params.slug);
  if (!room) return bad(res, 404, 'Room not found');
  const members = db.where('members', (m) => m.room_id === room.id);
  const done = db.where('renders', (r) => r.room_id === room.id && r.status === 'done').slice(-3).reverse();
  const creator = members.find((m) => m.id === room.created_by);
  res.json({
    name: room.name, slug: room.slug, invited_by: creator?.name || null,
    requires_access_code: !!room.access_code,
    members: members.map((m) => ({ name: m.name, color: m.color })),
    recent: done.map((r) => ({ thumb_url: media(rel(db.get('templates', r.template_id)?.files.thumb || '')), output_url: media(r.output_path) })),
  });
});

app.post('/api/rooms/:slug/join', (req, res) => {
  const room = roomBySlug(req.params.slug);
  if (!room) return bad(res, 404, 'Room not found');
  const user = authUser(req);
  if (user) {
    const existing = db.find('members', (m) => m.room_id === room.id && m.user_id === user.id);
    if (existing) return res.json({ token: existing.token, ...roomState(room, existing) });
  }
  const authActive = googleAuthEnabled() || phoneAuthEnabled();
  if (room.access_code) {
    if (authActive && !user) return bad(res, 401, 'Sign in first to unlock this room', { code: 'auth_required' });
    const given = String(req.body?.access_code || '').trim().toLowerCase();
    if (!given || given !== room.access_code.toLowerCase()) return bad(res, 403, 'That access code didn’t work', { code: 'access_code' });
  }
  const name = String(req.body?.name || user?.name || '').trim().slice(0, 30);
  if (!name) return bad(res, 400, 'Tell the room your name');
  if (user && !user.name) db.update('users', user.id, { name });
  const count = db.where('members', (m) => m.room_id === room.id).length;
  const me = db.insert('members', { id: newId(), room_id: room.id, user_id: user?.id || null, name, token: newToken(), color: COLORS[count % COLORS.length], created_at: now() });
  res.json({ token: me.token, ...roomState(room, me) });
});

app.get('/api/rooms/:slug', inRoom(), (req, res) => res.json(roomState(req.room, req.me)));

app.patch('/api/rooms/:slug', inRoom(), (req, res) => {
  const patch = {};
  if (typeof req.body?.name === 'string' && req.body.name.trim()) patch.name = req.body.name.trim().slice(0, 40);
  if (typeof req.body?.access_code === 'string') patch.access_code = req.body.access_code.trim().slice(0, 40) || null;
  if (Number.isInteger(req.body?.daily_limit) && req.body.daily_limit >= 0 && req.body.daily_limit <= 50) patch.daily_limit = req.body.daily_limit;
  db.update('rooms', req.room.id, patch);
  res.json(roomState(db.get('rooms', req.room.id), req.me));
});

// ----- wallet -----
app.post('/api/rooms/:slug/topup', inRoom(), (req, res) => {
  const cents = Math.round(Number(req.body?.amount_cents));
  if (![500, 1000, 2000].includes(cents)) return bad(res, 400, 'Choose $5, $10 or $20');
  // TODO(payments): create a Stripe Checkout session and add the ledger row from its webhook.
  if (!TEST_TOPUPS) return bad(res, 501, 'Top-ups aren’t open yet');
  addLedger(db, { room_id: req.room.id, member_id: req.me.id, amount_cents: cents, kind: 'topup', note: 'Top up (test payment)' });
  res.json(roomState(req.room, req.me));
});

// Admin: add credit to a room (no payments yet). curl -u :$ADMIN_PASSWORD -XPOST .../api/admin/rooms/<slug>/credit -d '{"amount_cents":1000}'
app.post('/api/admin/rooms/:slug/credit', (req, res) => {
  const room = roomBySlug(req.params.slug);
  if (!room) return bad(res, 404, 'Room not found');
  const cents = Math.round(Number(req.body?.amount_cents));
  if (!(cents > 0 && cents <= 100000)) return bad(res, 400, 'amount_cents must be 1–100000');
  addLedger(db, { room_id: room.id, member_id: null, amount_cents: cents, kind: 'trial', note: String(req.body?.note || 'Credit from bloop').slice(0, 60) });
  res.json({ ok: true, balance_cents: balanceCents(db, room.id) });
});
app.get('/api/admin/rooms', (_req, res) => res.json(db.list('rooms').map((r) => ({ slug: r.slug, name: r.name, created_at: r.created_at, members: db.where('members', (m) => m.room_id === r.id).length, balance_cents: balanceCents(db, r.id), renders: db.where('renders', (x) => x.room_id === r.id).length }))));

// ----- templates -----
app.get('/api/rooms/:slug/templates', inRoom(), (req, res) => {
  const q = String(req.query.q || '').toLowerCase().split(/\s+/).filter(Boolean);
  const scope = req.query.scope;
  let rows = db.where('templates', (t) => t.status === 'live' && (!t.room_id || t.room_id === req.room.id));
  if (scope === 'room') rows = rows.filter((t) => t.room_id === req.room.id);
  if (q.length) {
    const score = (t) => { const b = brief(t); const hay = `${t.title} ${b.main_subject || ''} ${(b.keep || []).join(' ')}`.toLowerCase(); return q.filter((w) => hay.includes(w)).length; };
    rows = rows.map((t) => [t, score(t)]).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]).map(([t]) => t);
  } else rows = rows.sort((a, b) => (b.renders || 0) - (a.renders || 0) || b.created_at.localeCompare(a.created_at));
  res.json(rows.slice(0, 60).map((t) => ({ ...publicTemplate(t), made_here: t.room_id === req.room.id })));
});
app.post('/api/rooms/:slug/templates', inRoom(), upload.single('video'), wrap(async (req, res) => {
  if (!req.file) return bad(res, 400, 'Attach a video');
  try {
    if (/^(image|audio|text)\//.test(req.file.mimetype)) return bad(res, 400, 'That file is not a video');
    const t = await createTemplate(req.file.path, { title: req.body.title || req.file.originalname.replace(/\.[^.]+$/, ''), room_id: req.room.id, created_by: req.me.id });
    res.json(publicTemplate(t));
  } catch (e) { bad(res, 400, e.message); } finally { fs.rmSync(req.file.path, { force: true }); }
}));
// ----- sources: a longer video the member trims (start/end) before it becomes a template -----
const publicSource = (src) => ({
  id: src.id, title: src.title, duration_s: src.duration_s, width: src.width, height: src.height, source_url: src.source_url || null,
  offset_s: src.offset_s || 0, start_hint_s: src.start_hint_s || 0, preview_url: media(rel(src.files.preview)), strip_url: media(rel(src.files.strip)), strip_frames: src.strip_frames || 10,
  min_s: MIN_TEMPLATE_SECONDS, max_s: MAX_TEMPLATE_SECONDS,
});
async function createSource(file, { title, room_id, created_by, source_url = null, offset_s = 0 }) {
  const id = newId();
  const dir = path.join(DATA, 'sources', id);
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, `source${(path.extname(file) || '.mp4').toLowerCase()}`);
  fs.renameSync(file, src);
  try {
    const p = await makePreview(src, dir);
    return db.insert('sources', { id, room_id, created_by, title: (title || 'Untitled').slice(0, 120), source_url, offset_s, ...p, files: { ...p.files, source: src }, created_at: now() });
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}
const SOURCE_WINDOW_S = 120; // links: the trimmer gets 2 minutes from the start time…
const SOURCE_MAX_S = 600;    // …or start→end when "End at" is given, up to 10 minutes
app.post('/api/rooms/:slug/sources', inRoom(), upload.single('video'), wrap(async (req, res) => {
  if (!req.file) return bad(res, 400, 'Attach a video');
  try {
    if (/^(image|audio|text)\//.test(req.file.mimetype)) return bad(res, 400, 'That file is not a video');
    const tmp = `${req.file.path}${path.extname(req.file.originalname || '') || '.mp4'}`;
    fs.renameSync(req.file.path, tmp);
    const src = await createSource(tmp, { title: (req.body.title || req.file.originalname || '').replace(/\.[^.]+$/, ''), room_id: req.room.id, created_by: req.me.id });
    const d = saveDraft(req.room, req.me, null, { source_id: src.id, step: 'trim' });
    res.json({ ...publicSource(src), draft_id: d.id });
  } catch (e) { bad(res, 400, e.message); } finally { fs.rmSync(req.file.path, { force: true }); }
}));
app.post('/api/rooms/:slug/sources/link', inRoom(), wrap(async (req, res) => {
  const recent = db.where('sources', (x) => x.created_by === req.me.id && x.source_url && Date.now() - new Date(x.created_at) < 3600e3).length;
  if (recent >= 15) return bad(res, 429, 'Slow down: 15 links an hour');
  const work = path.join(DATA, 'uploads', `link-${newId()}`);
  const link = { url: String(req.body?.url || '').slice(0, 500), start: req.body?.start || null, end: req.body?.end || null };
  const draft = saveDraft(req.room, req.me, null, { link: { ...link, status: 'downloading' }, step: 'trim' });
  try {
    const d = await downloadClip(req.body?.url, { start: req.body?.start, end: req.body?.end, workDir: work, length: SOURCE_WINDOW_S, maxLength: SOURCE_MAX_S, minLength: MIN_TEMPLATE_SECONDS });
    const src = await createSource(d.file, { title: d.title, room_id: req.room.id, created_by: req.me.id, source_url: d.source_url, offset_s: d.start_s });
    db.update('drafts', draft.id, { source_id: src.id, link: { ...link, status: 'done' }, updated_at: now() });
    res.json({ ...publicSource(src), draft_id: draft.id });
  } catch (e) {
    db.update('drafts', draft.id, { link: { ...link, status: 'failed', error: e.message.slice(0, 300) }, updated_at: now() });
    bad(res, 400, e.message);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}));
app.get('/api/rooms/:slug/sources/:id', inRoom(), (req, res) => {
  const src = db.get('sources', req.params.id);
  if (!src || src.room_id !== req.room.id) return bad(res, 404, 'Video not found');
  res.json(publicSource(src));
});
// Same access model as /media (unguessable ids), so plain <img> tags can load it.
app.get('/api/rooms/:slug/sources/:id/frame', wrap(async (req, res) => {
  const src = db.get('sources', req.params.id);
  if (!src || src.room_id !== roomBySlug(req.params.slug)?.id) return bad(res, 404, 'Video not found');
  const t = Math.max(0, Math.min(src.duration_s - 0.05, Number(req.query.t) || 0));
  res.set('cache-control', 'private, max-age=86400').sendFile(await frameAt(src.files.preview, t, path.join(DATA, 'sources', src.id, 'frames')));
}));
// Trim → template. `start`/`end` are seconds within the source (the trimmer's timeline).
app.post('/api/rooms/:slug/sources/:id/template', inRoom(), wrap(async (req, res) => {
  const src = db.get('sources', req.params.id);
  if (!src || src.room_id !== req.room.id) return bad(res, 404, 'Video not found');
  const start = Math.max(0, Number(req.body?.start) || 0);
  const end = Math.min(src.duration_s, Number(req.body?.end) || start + MAX_TEMPLATE_SECONDS);
  const len = end - start;
  if (!(len >= MIN_TEMPLATE_SECONDS - 0.05)) return bad(res, 400, `Pick at least ${MIN_TEMPLATE_SECONDS}s`);
  if (len > MAX_TEMPLATE_SECONDS + 0.05) return bad(res, 400, `Pick at most ${MAX_TEMPLATE_SECONDS}s`);
  const cut = path.join(DATA, 'uploads', `cut-${newId()}.mp4`);
  try {
    await cutClip(src.files.source, start, end, cut);
    const t = await createTemplate(cut, {
      title: String(req.body?.title || '').trim() || src.title, room_id: req.room.id, created_by: req.me.id,
      source_url: src.source_url, source_start_s: (src.offset_s || 0) + start, source_id: src.id,
    });
    db.update('templates', t.id, { source_trim: { start, end } });
    const dr = (req.body?.draft_id && db.get('drafts', req.body.draft_id)) || db.find('drafts', (x) => x.member_id === req.me.id && x.source_id === src.id && !x.dismissed);
    saveDraft(req.room, req.me, dr?.id, { source_id: src.id, template_id: t.id, hybrid_id: null, render_id: null, character: null, step: 'check' });
    // Re-trimming replaces the earlier unused template from the same video.
    const old = db.get('templates', req.body?.replaces);
    if (old && old.source_id === src.id && old.created_by === req.me.id && !old.renders && old.id !== t.id) db.update('templates', old.id, { status: 'retired' });
    res.json(publicTemplate(db.get('templates', t.id)));
  } catch (e) { bad(res, 400, e.message); } finally { fs.rmSync(cut, { force: true }); }
}));
app.get('/api/rooms/:slug/templates/:id', inRoom(), (req, res) => {
  const t = db.get('templates', req.params.id);
  if (!t || (t.room_id && t.room_id !== req.room.id)) return bad(res, 404, 'Template not found');
  if (!t.characters_status && !t.analyzing && t.brief) runCharacters(t.id);
  res.json({ ...publicTemplate(db.get('templates', t.id)), source_trim: t.source_trim || null, made_here: t.room_id === req.room.id });
});
// Save where a member is in an edit (template, who gets swapped, face, note). Creates the draft when id is missing.
app.put('/api/rooms/:slug/drafts', inRoom(), (req, res) => {
  const b = req.body || {}; const patch = {};
  if (b.template_id !== undefined) {
    const t = db.get('templates', b.template_id);
    if (!t || t.status !== 'live' || (t.room_id && t.room_id !== req.room.id)) return bad(res, 404, 'Template not found');
    const cur = b.id ? db.get('drafts', b.id) : null;
    if (cur && cur.template_id !== t.id) Object.assign(patch, { hybrid_id: null, render_id: null, character: null }); // new template, new edit
    patch.template_id = t.id;
  }
  if (b.character !== undefined) patch.character = b.character == null || b.character === '' ? null : Number(b.character);
  if (b.face_id !== undefined) { const f = b.face_id ? db.get('faces', b.face_id) : null; patch.face_id = f && f.room_id === req.room.id ? f.id : null; }
  if (b.notes !== undefined) patch.notes = String(b.notes || '').slice(0, 300);
  if (['check', 'who'].includes(b.step)) patch.step = b.step;
  const d = saveDraft(req.room, req.me, b.id, patch);
  res.json({ id: d.id, draft: draftView(d, req.room) });
});
app.delete('/api/rooms/:slug/drafts/:id', inRoom(), (req, res) => {
  const d = db.get('drafts', req.params.id);
  if (!d || d.room_id !== req.room.id || d.member_id !== req.me.id) return bad(res, 404, 'Draft not found');
  db.update('drafts', d.id, { dismissed: true, updated_at: now() });
  res.json(roomState(req.room, req.me));
});
app.post('/api/rooms/:slug/templates/link', inRoom(), wrap(async (req, res) => {
  const recent = db.where('templates', (t) => t.created_by === req.me.id && t.source_url && Date.now() - new Date(t.created_at) < 3600e3).length;
  if (recent >= 15) return bad(res, 429, 'Slow down: 15 links an hour');
  try { res.json(publicTemplate(await templateFromLink(req.body, { room_id: req.room.id, created_by: req.me.id }))); }
  catch (e) { bad(res, 400, e.message); }
}));
app.patch('/api/rooms/:slug/templates/:id', inRoom(), (req, res) => {
  const t = db.get('templates', req.params.id);
  if (!t || (t.room_id && t.room_id !== req.room.id)) return bad(res, 404, 'Template not found');
  const target = typeof req.body?.main_subject === 'string' ? req.body.main_subject.trim().slice(0, 200) : null;
  if (!target) return bad(res, 400, 'Say who should be replaced');
  if (!t.room_id) return bad(res, 403, 'Shared templates can’t be changed. Remix one instead.');
  db.update('templates', t.id, { brief: { ...brief(t), main_subject: target, target_source: 'user' }, protect_region: null, analyzing: true });
  runAnalysis(t.id, false, target);
  res.json(publicTemplate(db.get('templates', t.id)));
});

// ----- faces (consent) -----
// kind: 'self' (my selfie), 'member' (another member), 'pet': all usable right away.
app.post('/api/rooms/:slug/faces', inRoom(), upload.single('image'), (req, res) => {
  if (!req.file) return bad(res, 400, 'Attach a photo');
  if (/^(video|audio|text)\//.test(req.file.mimetype)) { fs.rmSync(req.file.path, { force: true }); return bad(res, 400, 'That file is not a photo'); }
  const kind = ['self', 'member', 'pet'].includes(req.body.kind) ? req.body.kind : 'self';
  let subject = null, label = String(req.body.label || '').trim().slice(0, 30), status;
  if (kind === 'member') {
    subject = db.get('members', req.body.subject_member_id);
    if (!subject || subject.room_id !== req.room.id) { fs.rmSync(req.file.path, { force: true }); return bad(res, 400, 'Pick who this is'); }
    if (subject.id === req.me.id) return bad(res, 400, 'That’s you: use “Take a selfie”');
    label = subject.name; status = 'approved'; // no consent step: usable right away
  } else if (kind === 'self') {
    label = req.me.name; status = 'approved';
    // One selfie per member: replace the old one.
    for (const f of db.where('faces', (f) => f.room_id === req.room.id && f.kind === 'self' && f.added_by === req.me.id && f.status !== 'declined')) db.update('faces', f.id, { status: 'declined', replaced: true });
  } else {
    if (!label) label = 'Pet';
    status = 'approved';
  }
  const persona = createPersona(req.file);
  const face = db.insert('faces', {
    id: newId(), room_id: req.room.id, persona_id: persona.id, label, kind, status,
    added_by: req.me.id, subject_member_id: kind === 'self' ? req.me.id : subject?.id || null, created_at: now(),
  });
  res.json(publicFace(face));
});
app.post('/api/rooms/:slug/faces/:id/decide', inRoom(), (req, res) => {
  const f = db.get('faces', req.params.id);
  if (!f || f.room_id !== req.room.id) return bad(res, 404, 'Face not found');
  if (f.subject_member_id !== req.me.id) return bad(res, 403, 'Only the person in the photo can decide');
  db.update('faces', f.id, { status: req.body?.approve ? 'approved' : 'declined', decided_at: now() });
  res.json(roomState(req.room, req.me));
});
app.delete('/api/rooms/:slug/faces/:id', inRoom(), (req, res) => {
  const f = db.get('faces', req.params.id);
  if (!f || f.room_id !== req.room.id) return bad(res, 404, 'Face not found');
  if (f.added_by !== req.me.id && f.subject_member_id !== req.me.id) return bad(res, 403, 'Only who added it, or who is in it, can remove it');
  db.update('faces', f.id, { status: 'declined', removed_at: now() });
  res.json(roomState(req.room, req.me));
});

// ----- frame 1 (hybrid) + likes -----
app.post('/api/rooms/:slug/hybrids', inRoom(), wrap(async (req, res) => {
  const t = db.get('templates', req.body?.template_id);
  if (!t || t.status !== 'live' || (t.room_id && t.room_id !== req.room.id)) return bad(res, 404, 'Template not found');
  const f = db.get('faces', req.body?.face_id);
  if (!f || f.room_id !== req.room.id) return bad(res, 404, 'Face not found');
  if (!faceUsable(f)) return bad(res, 409, f.kind === 'member' ? `Waiting for ${f.label} to approve their face` : 'That face isn’t approved', { code: 'face_pending' });
  const p = db.get('personas', f.persona_id);
  if (!p || p.status !== 'done') return bad(res, 409, 'Still preparing that face, try again in a moment');
  const recent = db.where('hybrids', (h) => h.created_by === req.me.id && Date.now() - new Date(h.created_at) < 3600e3).length;
  if (recent >= 20) return bad(res, 429, 'Slow down: 20 previews an hour');
  const ci = req.body?.character == null || req.body.character === '' ? null : Number(req.body.character);
  if (ci != null && !(t.characters || []).some((c) => c.index === ci)) return bad(res, 400, 'Pick someone in the video');
  const h = await createHybrid({ template: t, persona: p, notes: req.body?.notes, room_id: req.room.id, created_by: req.me.id, face_id: f.id, character: ci });
  const d = saveDraft(req.room, req.me, req.body?.draft_id, { template_id: t.id, character: ci, face_id: f.id, notes: h.notes, hybrid_id: h.id, render_id: null, step: 'frame' });
  res.json({ ...publicHybrid(h), draft_id: d.id });
}));
app.post('/api/rooms/:slug/hybrids/:id/like', inRoom(), (req, res) => {
  const h = db.get('hybrids', req.params.id);
  if (!h || h.room_id !== req.room.id) return bad(res, 404, 'Not found');
  const mine = db.find('likes', (l) => l.hybrid_id === h.id && l.member_id === req.me.id);
  if (mine) db.remove('likes', (l) => l.id === mine.id);
  else db.insert('likes', { id: newId(), room_id: req.room.id, hybrid_id: h.id, member_id: req.me.id, created_at: now() });
  res.json(roomState(req.room, req.me));
});

// ----- renders (paid from the pool) -----
app.post('/api/rooms/:slug/renders', inRoom(), (req, res) => {
  const h = db.get('hybrids', req.body?.hybrid_id);
  if (!h || h.room_id !== req.room.id || h.status !== 'done') return bad(res, 409, 'Make frame 1 first');
  const f = db.get('faces', h.face_id);
  if (!faceUsable(f)) return bad(res, 409, 'That face isn’t approved anymore');
  const t = db.get('templates', h.template_id);
  const engine = ENGINES[req.body?.engine] ? req.body.engine : DEFAULT_ENGINE; // members can switch models after a failure
  const price = priceCents(estimateCost(t, engine));
  if (req.room.daily_limit && rendersToday(db, req.me.id) >= req.room.daily_limit) return bad(res, 429, `Daily limit reached (${req.room.daily_limit} a day)`, { code: 'daily_limit' });
  if (balanceCents(db, req.room.id) < price) return bad(res, 402, 'Not enough in the pool. Top it up first.', { code: 'low_balance', price_cents: price });
  const r = createRender({ template: t, hybrid: h, engine, direction: h.direction, room_id: req.room.id, created_by: req.me.id, price_cents: price });
  addLedger(db, { room_id: req.room.id, member_id: req.me.id, amount_cents: -price, kind: 'render', ref: r.id, note: t.title });
  const dr = (req.body?.draft_id && db.get('drafts', req.body.draft_id)?.hybrid_id === h.id ? db.get('drafts', req.body.draft_id) : null) || draftForHybrid(req.room, req.me, h.id);
  const d = saveDraft(req.room, req.me, dr?.id, { template_id: t.id, character: h.character ?? null, face_id: h.face_id, notes: h.notes, hybrid_id: h.id, render_id: r.id, step: 'video' });
  res.json({ ...publicRender(r), draft_id: d.id });
});
app.post('/api/rooms/:slug/renders/:id/remix', inRoom(), wrap(async (req, res) => {
  const r = db.get('renders', req.params.id);
  if (!r || r.room_id !== req.room.id || !r.output_path) return bad(res, 404, 'Finished meme not found');
  const target = String(req.body?.target || '').trim().slice(0, 200);
  if (!target) return bad(res, 400, 'Say who to replace');
  const parent = db.get('templates', r.template_id);
  try {
    const t = await createTemplate(path.join(DATA, r.output_path), { title: `Remix: ${parent?.title || 'meme'}`, target, room_id: req.room.id, created_by: req.me.id, parent_render_id: r.id, protect: true });
    const d = saveDraft(req.room, req.me, null, { template_id: t.id, step: 'check' });
    res.json({ ...publicTemplate(t), draft_id: d.id });
  } catch (e) { bad(res, 400, e.message); }
}));

// ======================================================================
// Studio API (single-user debugging page at /studio, documented in API.md)
// ======================================================================
app.get('/api/templates', (_req, res) => res.json(db.where('templates', (t) => t.status === 'live').sort((a, b) => b.created_at.localeCompare(a.created_at)).map(publicTemplate)));
app.post('/api/templates', upload.single('video'), wrap(async (req, res) => {
  if (!req.file) return bad(res, 400, 'Attach a video file.');
  try {
    if (/^(image|audio|text)\//.test(req.file.mimetype)) return bad(res, 400, 'That file is not a video.');
    res.json(publicTemplate(await createTemplate(req.file.path, { title: (req.body.title || '').trim() || req.file.originalname.replace(/\.[^.]+$/, ''), direction: req.body.direction })));
  } catch (e) { bad(res, 400, e.message); } finally { fs.rmSync(req.file.path, { force: true }); }
}));
app.post('/api/templates/link', wrap(async (req, res) => {
  try { res.json(publicTemplate(await templateFromLink(req.body))); } catch (e) { bad(res, 400, e.message); }
}));
app.patch('/api/templates/:id', (req, res) => {
  const t = db.get('templates', req.params.id);
  if (!t) return bad(res, 404, 'Template not found');
  const patch = {};
  if (typeof req.body.title === 'string' && req.body.title.trim()) patch.title = req.body.title.trim();
  if (typeof req.body.direction === 'string') patch.brief = { ...brief(t), direction: req.body.direction.trim().slice(0, 400), source: 'user' };
  const target = typeof req.body.main_subject === 'string' ? req.body.main_subject.trim().slice(0, 200) : null;
  if (target) { patch.brief = { ...(patch.brief || brief(t)), main_subject: target, target_source: 'user' }; patch.protect_region = null; }
  if (req.body.status === 'retired') patch.status = 'retired';
  db.update('templates', t.id, patch);
  if (target) { db.update('templates', t.id, { analyzing: true }); runAnalysis(t.id, false, target); }
  res.json(publicTemplate(db.get('templates', t.id)));
});
app.post('/api/templates/:id/analyze', wrap(async (req, res) => {
  const t = db.get('templates', req.params.id);
  if (!t) return bad(res, 404, 'Template not found');
  await runAnalysis(t.id, false);
  res.json(publicTemplate(db.get('templates', t.id)));
}));
app.post('/api/personas', upload.single('image'), (req, res) => {
  if (!req.file) return bad(res, 400, 'Attach an image.');
  if (/^(video|audio|text)\//.test(req.file.mimetype)) { fs.rmSync(req.file.path, { force: true }); return bad(res, 400, 'That file is not an image.'); }
  res.json(publicPersona(createPersona(req.file)));
});
app.get('/api/personas/:id', (req, res) => { const p = db.get('personas', req.params.id); p ? res.json(publicPersona(p)) : bad(res, 404, 'Persona not found'); });
app.post('/api/personas/:id/rebuild', (req, res) => {
  const p = db.get('personas', req.params.id);
  if (!p) return bad(res, 404, 'Persona not found');
  if (['checking', 'cleaning', 'angles'].includes(p.status)) return bad(res, 409, 'Already building');
  db.update('personas', p.id, { status: 'queued', fal_urls: { original: p.fal_urls?.original } });
  buildPersona(db, p.id, DATA);
  res.json(publicPersona(db.get('personas', p.id)));
});
app.post('/api/hybrids', wrap(async (req, res) => {
  const t = db.get('templates', req.body?.template_id);
  if (!t || t.status !== 'live') return bad(res, 404, 'Template not found');
  const p = db.get('personas', req.body?.persona_id);
  if (!p || p.status !== 'done') return bad(res, 409, 'Build the persona first.');
  res.json(publicHybrid(await createHybrid({ template: t, persona: p, direction: req.body.direction, notes: req.body.notes, character: req.body.character == null ? null : Number(req.body.character) })));
}));
app.get('/api/hybrids/:id', (req, res) => { const h = db.get('hybrids', req.params.id); h ? res.json(publicHybrid(h)) : bad(res, 404, 'Hybrid not found'); });
app.post('/api/renders', (req, res) => {
  const b = req.body || {};
  const t = db.get('templates', b.template_id);
  if (!t || t.status !== 'live') return bad(res, 404, 'Template not found');
  const h = db.get('hybrids', b.hybrid_id);
  if (!h || h.status !== 'done' || h.template_id !== t.id) return bad(res, 409, 'Create and approve a hybrid still for this template first.');
  const engines = b.engine === 'compare' ? ['kling', 'seedance'] : [ENGINES[b.engine] ? b.engine : DEFAULT_ENGINE];
  const group_id = engines.length > 1 ? newId() : null;
  res.json(engines.map((engine) => publicRender(createRender({ template: t, hybrid: h, engine, direction: b.direction, group_id }))));
});
app.get('/api/renders/:id', (req, res) => { const r = db.get('renders', req.params.id); r ? res.json(publicRender(r)) : bad(res, 404, 'Render not found'); });
app.get('/api/renders', (_req, res) => res.json(db.where('renders', (r) => r.output_path).slice(-24).reverse().map(publicRender)));
app.post('/api/renders/:id/remix', wrap(async (req, res) => {
  const r = db.get('renders', req.params.id);
  if (!r || !r.output_path) return bad(res, 404, 'Finished render not found');
  const parent = db.get('templates', r.template_id);
  const target = (req.body?.target || '').trim().slice(0, 200) || null;
  try { res.json(publicTemplate(await createTemplate(path.join(DATA, r.output_path), { title: `Remix: ${parent?.title || 'meme'}`, target, parent_render_id: r.id, protect: true }))); }
  catch (e) { bad(res, 400, e.message); }
}));

// SPA routes: /r/<slug> and / serve the mobile app.
app.get(['/', '/r/:slug'], (_req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));

// Jobs interrupted by a restart can't resume; failed room renders get refunded.
for (const p of db.list('personas')) if (!['done', 'failed'].includes(p.status)) db.update('personas', p.id, { status: 'failed', error: 'Server restarted mid-build' });
for (const h of db.list('hybrids')) if (!['done', 'failed'].includes(h.status)) {
  // Frame 1 finished but the later stills were cut off: keep it usable with what's there.
  if (h.image_path) db.update('hybrids', h.id, { status: 'done', stills: (h.stills || []).map((k) => (k.status === 'making' ? { ...k, status: 'failed', error: 'Server restarted' } : k)) });
  else db.update('hybrids', h.id, { status: 'failed', error: 'Server restarted mid-generation' });
}
for (const f of db.list('faces')) if (f.kind === 'self' && f.status === 'pending') db.update('faces', f.id, { status: 'approved' }); // selfies no longer wait on a phone check
for (const f of db.list('faces')) if (f.kind === 'member' && f.status === 'pending') db.update('faces', f.id, { status: 'approved' }); // member faces no longer wait for consent
for (const t of db.list('templates')) if (t.analyzing) db.update('templates', t.id, { analyzing: false });
for (const p of db.list('personas')) if (!p.hash && p.original_path) { try { db.update('personas', p.id, { hash: fileHash(path.join(DATA, p.original_path)) }); } catch {} }
for (const t of db.list('templates')) if (t.characters_status === 'finding') db.update('templates', t.id, { characters_status: null });
// Renders where Kling ignored the persona (image_urls only) and returned the original clip: fail + refund once.
for (const id of ['5f2b1ab00b']) {
  const r = db.get('renders', id);
  if (r && r.status === 'done' && !r.refunded) {
    db.update('renders', id, { status: 'failed', error: 'The video model skipped the swap and returned the original clip. Refunded to the pool.', updated_at: now() });
    events.emit('render:failed', id);
  }
}
// Renders interrupted by a restart: if fal already has the job, pick its result up by request id (no second charge).
for (const r of db.list('renders')) if (!['done', 'failed', 'preview_ready'].includes(r.status)) {
  if (r.fal_request_id && ENGINES[r.engine] && !r.resumed_at) { console.log(`  resuming render ${r.id} (fal ${r.fal_request_id})`); resumeRender(db, r.id, DATA); continue; }
  db.update('renders', r.id, { status: 'failed', error: 'Server restarted before the video model got the job. Refunded to the pool.' });
  events.emit('render:failed', r.id);
}
for (const d of db.list('drafts')) if (d.link?.status === 'downloading') db.update('drafts', d.id, { link: { ...d.link, status: 'failed', error: 'Server restarted while getting the video. Try the link again.' } });
// Drafts for edits made before drafts existed: the newest frame 1 per member + template + face, with its latest video.
if (!db.list('drafts').length) {
  const seen = new Set();
  for (const h of [...db.where('hybrids', (x) => x.room_id && x.created_by)].reverse()) {
    const key = `${h.created_by}|${h.template_id}|${h.face_id}`; if (seen.has(key)) continue; seen.add(key);
    const r = db.where('renders', (x) => x.hybrid_id === h.id).pop();
    db.insert('drafts', { id: newId(), room_id: h.room_id, member_id: h.created_by, template_id: h.template_id, character: h.character ?? null, face_id: h.face_id, notes: h.notes || null,
      hybrid_id: h.id, render_id: r?.id || null, step: r ? 'video' : 'frame', created_at: h.created_at, updated_at: r?.updated_at || r?.created_at || h.created_at });
  }
}

// Seed templates: seed/templates.txt lists links that become shared templates (one per line:
// url [start] [end] [title]). Runs on Railway, or anywhere with SEED_TEMPLATES=1. Links already
// imported (same URL + start) are skipped, so each deploy only adds new lines; failed ones are retried.
const SEED_FILE = path.join(ROOT, 'seed', 'templates.txt');
const SEED_TIME = /^(\d+(\.\d+)?s?|(\d+h)?(\d+m)?(\d+s)?|\d+(:\d+){1,2}(\.\d+)?)$/;
async function importSeeds() {
  if (!fs.existsSync(SEED_FILE)) return;
  const lines = fs.readFileSync(SEED_FILE, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  for (const line of lines) {
    const [url, ...rest] = line.split(/\s+/);
    const start = rest[0] && SEED_TIME.test(rest[0]) ? rest.shift() : undefined;
    const end = start && rest[0] && SEED_TIME.test(rest[0]) ? rest.shift() : undefined;
    let href; try { href = new URL(url).href; } catch { console.log(`  seed: not a link, skipped: ${url}`); continue; }
    const from = start ? parseTime(start) : 0;
    const have = db.find('templates', (t) => t.status === 'live' && !t.room_id && t.source_url === href && Math.abs((t.source_start_s || 0) - from) < 0.5);
    if (have) continue;
    try {
      const t = await templateFromLink({ url, start, end, title: rest.join(' ') || undefined });
      console.log(`  seed: added "${t.title}" (${t.id}) from ${href}`);
    } catch (e) { console.log(`  seed: failed ${href}: ${e.message}`); }
  }
}

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => {
  const s = settings();
  console.log(`\n  bloop → http://localhost:${PORT}   (studio: /studio)`);
  console.log(`  mode: ${s.mock ? 'MOCK (no fal calls)' : s.has_key ? 'LIVE (fal)' : 'LIVE but FAL_KEY missing!'} · engine ${ENGINES[DEFAULT_ENGINE].name}`);
  console.log(`  data: ${db.kind === 'postgres' ? 'Postgres' : 'data/db.json'} · media: ${storage.enabled ? `R2 (${process.env.R2_BUCKET})` : 'local data/'}\n`);
  if (process.env.RAILWAY_ENVIRONMENT || process.env.SEED_TEMPLATES === '1') importSeeds().catch((e) => console.error('seed:', e.message));
  if (storage.enabled) storage.backfill().then((n) => n && console.log(`  r2: copied ${n} existing files`)).catch((e) => console.error('r2 backfill:', e.message));
});
