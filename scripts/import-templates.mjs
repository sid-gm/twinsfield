#!/usr/bin/env node
// Turn a list of video links into shared bloop templates (visible in every room), then print each
// one's usability score once the vision check finishes.
//
//   node scripts/import-templates.mjs links.txt [base-url]
//
// links.txt: one link per line, optionally followed by a start and end time and a title:
//   https://www.tiktok.com/@x/video/123
//   https://youtu.be/abc 0:42 0:50 Shocked guy at desk
//   # lines starting with # are ignored
// Times: "1:05", "65", "1m5s". End must be 3–10s after start; without one, 10s from start are used.
// base-url defaults to http://localhost:3000. The admin password is read from BLOOP_ADMIN_PASSWORD
// or asked for (hidden) when the server wants one. Links already imported (same URL + start) are skipped.
// Results are also written next to links.txt as <name>.results.csv.
import fs from 'node:fs';
import path from 'node:path';

const [file, baseArg] = process.argv.slice(2);
if (!file) { console.error('Usage: node scripts/import-templates.mjs links.txt [base-url]'); process.exit(1); }
const BASE = (baseArg || 'http://localhost:3000').replace(/\/+$/, '');
const TIME = /^(\d+(\.\d+)?s?|(\d+h)?(\d+m)?(\d+s)?|\d+(:\d+){1,2}(\.\d+)?)$/;

const rows = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
  const [url, ...rest] = l.split(/\s+/);
  const start = rest[0] && TIME.test(rest[0]) ? rest.shift() : undefined;
  const end = start && rest[0] && TIME.test(rest[0]) ? rest.shift() : undefined;
  return { url, start, end, title: rest.join(' ') || undefined };
});
if (!rows.length) { console.error('No links in', file); process.exit(1); }

function askHidden(q) {
  return new Promise((resolve) => {
    process.stdout.write(q);
    const stdin = process.stdin; let s = '';
    stdin.setRawMode?.(true); stdin.resume(); stdin.setEncoding('utf8');
    const on = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') { stdin.setRawMode?.(false); stdin.pause(); stdin.off('data', on); process.stdout.write('\n'); resolve(s); }
      else if (ch === '\u0003') process.exit(130);
      else if (ch === '\u007f') s = s.slice(0, -1);
      else s += ch;
    };
    stdin.on('data', on);
  });
}

let auth = process.env.BLOOP_ADMIN_PASSWORD ? `Basic ${Buffer.from(`:${process.env.BLOOP_ADMIN_PASSWORD}`).toString('base64')}` : null;
async function api(method, p, body) {
  for (;;) {
    const res = await fetch(BASE + p, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 401) {
      if (auth && process.env.BLOOP_ADMIN_PASSWORD) throw new Error('BLOOP_ADMIN_PASSWORD was rejected');
      if (auth) console.log('Wrong password, try again.');
      auth = `Basic ${Buffer.from(`:${await askHidden('Admin password: ')}`).toString('base64')}`;
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }
}

const parseT = (v) => {
  if (v == null) return 0;
  if (/^\d+(\.\d+)?s?$/.test(v)) return parseFloat(v);
  const m = v.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (m && v) return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
  return v.split(':').reduce((a, n) => a * 60 + Number(n), 0);
};
const sameStart = (a, b) => Math.abs((a || 0) - (b || 0)) < 0.5;
const fmt = (u) => (u?.status === 'done' ? `${u.score} ${u.label}` : u?.status || '?');

console.log(`bloop: importing ${rows.length} link(s) into ${BASE}\n`);
const existing = await api('GET', '/api/templates');
const results = [];
for (const [i, r] of rows.entries()) {
  const tag = `[${i + 1}/${rows.length}]`;
  const dup = existing.find((t) => t.source_url && (t.source_url === r.url || t.source_url === new URL(r.url).href) && sameStart(t.source_start_s, parseT(r.start)));
  if (dup) { console.log(`${tag} skip, already a template: ${dup.title} (${dup.id})`); results.push({ ...r, id: dup.id, title: dup.title, status: 'exists', t: dup }); continue; }
  process.stdout.write(`${tag} ${r.url} … `);
  const t0 = Date.now();
  try {
    const t = await api('POST', '/api/templates/link', { url: r.url, start: r.start, end: r.end, title: r.title });
    console.log(`ok in ${Math.round((Date.now() - t0) / 1000)}s: ${t.title} (${t.id})`);
    results.push({ ...r, id: t.id, title: t.title, status: 'created', t });
  } catch (e) {
    console.log(`failed: ${e.message}`);
    results.push({ ...r, status: 'failed', error: e.message });
  }
}

// Wait for the vision checks (they run in the background after each template is made).
const ids = results.filter((r) => r.id).map((r) => r.id);
if (ids.length) process.stdout.write('\nScoring…');
for (let wait = 0; ids.length && wait < 180; wait += 5) {
  const all = await api('GET', '/api/templates');
  for (const r of results) if (r.id) r.t = all.find((t) => t.id === r.id) || r.t;
  if (results.every((r) => !r.id || r.t?.usability?.status !== 'checking')) break;
  process.stdout.write('.'); await new Promise((ok) => setTimeout(ok, 5000));
}

console.log('\n');
const line = (cols) => cols.map((c, i) => String(c ?? '').slice(0, [6, 12, 40, 34][i]).padEnd([6, 12, 40, 34][i])).join('  ');
console.log(line(['#', 'score', 'title', 'gets replaced / problem']));
for (const [i, r] of results.entries()) {
  const u = r.t?.usability, b = r.t?.brief || {};
  console.log(line([i + 1, r.status === 'failed' ? 'FAILED' : fmt(u), r.title || r.url, r.status === 'failed' ? r.error : b.main_subject || u?.tip || '']));
}

const csv = path.join(path.dirname(file), `${path.basename(file, path.extname(file))}.results.csv`);
const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
fs.writeFileSync(csv, ['url,start,end,status,template_id,title,score,label,gets_replaced,error',
  ...results.map((r) => [r.url, r.start, r.end, r.status, r.id, r.title, r.t?.usability?.score, r.t?.usability?.label, r.t?.brief?.main_subject, r.error].map(q).join(','))].join('\n') + '\n');
console.log(`\nSaved ${csv}`);
