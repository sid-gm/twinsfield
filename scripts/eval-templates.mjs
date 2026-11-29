#!/usr/bin/env node
// Staged evaluation harness for testing up to 100+ bloop templates and seeing which ones work vs fail.
//
// Usage:
//   node scripts/eval-templates.mjs --stage triage [--links links.txt] [--base http://localhost:3000]
//   node scripts/eval-templates.mjs --stage stills --persona ./face.jpg [--min-score 60] [--limit 100]
//   node scripts/eval-templates.mjs --stage video  --persona ./face.jpg --engine kling [--min-score 60]
//
// Stages:
//   triage  Import (if --links given) + wait for usability score & SAM 3 character detection (~$0.01/clip).
//   stills  Triage + generate grounded Frame 1 & keyframes + run still_check (~$0.15-$0.45/clip).
//   video   Stills + render video (only for templates passing still_check) + run swap_check + SSIM no-op check.
//
// Writes results.json, results.csv, and a self-contained visual scorecard report.html in --out.
// Auth: set BLOOP_ADMIN_PASSWORD or enter it when prompted if the server requires admin auth.
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const opts = {
    base: 'http://localhost:3000',
    stage: 'stills',
    engine: 'kling',
    persona: null,
    links: null,
    minScore: 0,
    limit: 100,
    concurrency: 2,
    out: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--base') opts.base = next();
    else if (a === '--stage') opts.stage = next();
    else if (a === '--engine') opts.engine = next();
    else if (a === '--persona') opts.persona = next();
    else if (a === '--links') opts.links = next();
    else if (a === '--min-score') opts.minScore = Number(next()) || 0;
    else if (a === '--limit') opts.limit = Math.max(1, Number(next()) || 100);
    else if (a === '--concurrency') opts.concurrency = Math.max(1, Math.min(8, Number(next()) || 2));
    else if (a === '--out') opts.out = next();
  }
  opts.base = opts.base.replace(/\/+$/, '');
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help || !['triage', 'stills', 'video'].includes(opts.stage)) {
  console.log(`bloop template eval harness

Usage:
  node scripts/eval-templates.mjs [options]

Options:
  --stage triage|stills|video   How far to run each template (default: stills)
  --persona <image-path-or-id>  Test persona image or existing persona ID (required for stills/video)
  --links <file>                Optional links.txt to import templates from first
  --base <url>                  Server URL (default: http://localhost:3000)
  --engine kling|seedance|compare  Video engine for --stage video (default: kling)
  --min-score <0-100>           Only run stills/video on templates with usability >= min-score (default: 0)
  --limit <N>                   Max templates to evaluate (default: 100)
  --concurrency <N>             Parallel workers for stills/video (default: 2)
  --out <dir>                   Output directory (default: eval-out/<timestamp>)
`);
  process.exit(opts.help ? 0 : 1);
}
if (opts.stage !== 'triage' && !opts.persona) {
  console.error('Error: --persona <image-path-or-id> is required for --stage stills or video.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const absUrl = (u) => (!u ? null : /^https?:\/\//.test(u) ? u : `${opts.base}${u.startsWith('/') ? '' : '/'}${u}`);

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
    const isForm = body instanceof FormData;
    const headers = { ...(auth ? { authorization: auth } : {}), ...(!isForm && body ? { 'content-type': 'application/json' } : {}) };
    const res = await fetch(opts.base + p, { method, headers, body: isForm ? body : body ? JSON.stringify(body) : undefined });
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

async function importLinksIfGiven() {
  if (!opts.links) return null;
  const TIME = /^(\d+(\.\d+)?s?|(\d+h)?(\d+m)?(\d+s)?|\d+(:\d+){1,2}(\.\d+)?)$/;
  const parseT = (v) => {
    if (v == null) return 0;
    if (/^\d+(\.\d+)?s?$/.test(v)) return parseFloat(v);
    const m = v.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
    if (m && v) return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
    return v.split(':').reduce((a, n) => a * 60 + Number(n), 0);
  };
  const rows = fs.readFileSync(opts.links, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const [url, ...rest] = l.split(/\s+/);
    const start = rest[0] && TIME.test(rest[0]) ? rest.shift() : undefined;
    const end = start && rest[0] && TIME.test(rest[0]) ? rest.shift() : undefined;
    return { url, start, end, title: rest.join(' ') || undefined };
  });
  const existing = await api('GET', '/api/templates');
  const ids = [];
  console.log(`Importing ${rows.length} link(s) from ${opts.links}...`);
  for (const [i, r] of rows.entries()) {
    const dup = existing.find((t) => t.source_url && (t.source_url === r.url || t.source_url === new URL(r.url).href) && Math.abs((t.source_start_s || 0) - parseT(r.start)) < 0.5);
    if (dup) { console.log(`  [${i + 1}/${rows.length}] exists: ${dup.title} (${dup.id})`); ids.push(dup.id); continue; }
    try {
      const t = await api('POST', '/api/templates/link', { url: r.url, start: r.start, end: r.end, title: r.title });
      console.log(`  [${i + 1}/${rows.length}] created: ${t.title} (${t.id})`);
      ids.push(t.id);
    } catch (e) {
      console.log(`  [${i + 1}/${rows.length}] FAILED: ${r.url} (${e.message})`);
    }
  }
  return ids;
}

async function resolvePersona(spec) {
  if (!spec) return null;
  if (fs.existsSync(spec)) {
    const ext = path.extname(spec).toLowerCase();
    const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[ext] || 'image/jpeg';
    const form = new FormData();
    form.append('image', new Blob([fs.readFileSync(spec)], { type: mime }), path.basename(spec));
    let p = await api('POST', '/api/personas', form);
    process.stdout.write(`Persona ${p.id} (${path.basename(spec)}): ${p.status}`);
    for (let w = 0; w < 240 && !['done', 'failed'].includes(p.status); w += 3) {
      await sleep(3000);
      p = await api('GET', `/api/personas/${p.id}`);
      process.stdout.write('.');
    }
    console.log(` ${p.status}`);
    if (p.status !== 'done') throw new Error(`Persona failed: ${p.error || p.status}`);
    return p;
  }
  const p = await api('GET', `/api/personas/${spec}`);
  if (p.status !== 'done') throw new Error(`Persona ${spec} is not ready (${p.status})`);
  console.log(`Using persona ${p.id} (${p.subject_check?.description || 'ready'})`);
  return p;
}

async function waitTemplatesReady(ids) {
  process.stdout.write(`Waiting for triage (usability + SAM 3 characters) on ${ids.length} template(s)...`);
  for (let w = 0; w < 240; w += 4) {
    const all = await api('GET', '/api/templates');
    const subset = ids.map((id) => all.find((t) => t.id === id)).filter(Boolean);
    const done = subset.every((t) => t.usability?.status !== 'checking' && t.characters_status !== 'finding');
    if (done) { console.log(' done.'); return subset; }
    process.stdout.write('.');
    await sleep(4000);
  }
  console.log(' timeout (continuing with available data).');
  const all = await api('GET', '/api/templates');
  return ids.map((id) => all.find((t) => t.id === id)).filter(Boolean);
}

async function pollHybrid(id) {
  for (let w = 0; w < 300; w += 3) {
    const h = await api('GET', `/api/hybrids/${id}`);
    if (['done', 'failed'].includes(h.status)) return h;
    await sleep(3000);
  }
  throw new Error('Hybrid timed out');
}

async function pollRender(id) {
  for (let w = 0; w < 900; w += 5) {
    const r = await api('GET', `/api/renders/${id}`);
    if (['done', 'failed'].includes(r.status)) return r;
    await sleep(5000);
  }
  throw new Error('Render timed out');
}

async function mapPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) break;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

function classify(row) {
  const score = row.template.usability?.score ?? null;
  if (opts.stage === 'triage') {
    const pass = score != null ? score >= opts.minScore : false;
    return { pass, bucket: pass ? 'triage_pass' : 'triage_low', reason: row.template.usability?.tip || '' };
  }
  if (row.skipped) return { pass: false, bucket: 'skipped', reason: row.skipped };
  if (row.error) return { pass: false, bucket: 'error', reason: row.error };
  const h = row.hybrid;
  if (!h || h.status !== 'done') return { pass: false, bucket: 'still_failed', reason: h?.error || 'Hybrid failed' };
  const stillOk = h.still_check ? !!h.still_check.ok : true;
  if (!stillOk) return { pass: false, bucket: 'still_failed', reason: h.still_check?.reason || 'Still check failed' };
  if (opts.stage === 'stills') return { pass: true, bucket: 'still_pass', reason: h.still_check?.reason || 'OK' };
  const renders = row.renders || [];
  if (!renders.length) return { pass: false, bucket: 'video_failed', reason: 'No render produced' };
  const anyOk = renders.some((r) => r.status === 'done' && (r.swap_check ? r.swap_check.ok : true));
  const reasons = renders.map((r) => `${r.engine}:${r.status === 'done' ? (r.swap_check?.ok ? 'ok' : r.swap_check?.reason || 'swap_fail') : r.error || 'failed'}`).join(' | ');
  return { pass: anyOk, bucket: anyOk ? 'video_pass' : 'video_failed', reason: reasons };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function buildHtml(rows, summary) {
  const cards = rows.map((row) => {
    const t = row.template;
    const h = row.hybrid;
    const score = t.usability?.score ?? -1;
    const verdict = row.verdict;
    const badgeClass = verdict.pass ? 'pass' : verdict.bucket === 'skipped' ? 'skip' : 'fail';
    const stillsHtml = h ? `
      <div class="strip">
        <figure><img src="${esc(absUrl(t.frame_url))}" loading="lazy"><figcaption>Original (${t.characters?.length || 0} chars)</figcaption></figure>
        ${h.image_url ? `<figure><img src="${esc(absUrl(h.image_url))}" loading="lazy"><figcaption>Frame 1 ${h.still_check ? (h.still_check.ok ? '✓' : '✗') : ''}${h.still_check?.retried_crop ? ' (crop)' : ''}</figcaption></figure>` : ''}
        ${(h.stills || []).map((k, idx) => `<figure>${k.image_url ? `<img src="${esc(absUrl(k.image_url))}" loading="lazy">` : `<div class="empty">${esc(k.status)}</div>`}<figcaption>KF ${idx + 2} @${k.at_s}s (${esc(k.status)})</figcaption></figure>`).join('')}
      </div>
    ` : `<div class="strip"><figure><img src="${esc(absUrl(t.frame_url))}" loading="lazy"><figcaption>Frame 1 (${t.characters?.length || 0} chars)</figcaption></figure></div>`;
    const videosHtml = (row.renders || []).map((r) => `
      <div class="vid">
        <div class="vid-meta"><strong>${esc(r.engine)}</strong> · ${esc(r.status)}${r.retried ? ' (retried)' : ''} · $${(r.cost_usd || 0).toFixed(2)}${r.swap_check?.ssim != null ? ` · SSIM ${r.swap_check.ssim}` : ''}</div>
        ${r.output_url ? `<video src="${esc(absUrl(r.output_url))}" controls playsinline muted preload="metadata"></video>` : `<div class="err">${esc(r.error || 'No video')}</div>`}
        ${r.swap_check?.reason ? `<div class="note">${esc(r.swap_check.reason)}</div>` : ''}
      </div>
    `).join('');
    return `
      <article class="card" data-pass="${verdict.pass ? '1' : '0'}" data-bucket="${esc(verdict.bucket)}" data-score="${score}">
        <header>
          <div>
            <h3>${esc(t.title)} <span class="id">${esc(t.id)}</span></h3>
            <div class="meta">Score: <strong>${score >= 0 ? `${score} (${esc(t.usability?.label)})` : '?'}</strong> · ${t.duration_s}s · ${t.width}×${t.height} · Target: <em>${esc(h?.target || t.brief?.main_subject || '—')}</em> · Cost: $${row.cost_usd.toFixed(2)}</div>
          </div>
          <span class="badge ${badgeClass}">${esc(verdict.bucket)}</span>
        </header>
        ${stillsHtml}
        ${videosHtml ? `<div class="videos">${videosHtml}</div>` : ''}
        <div class="reason">${esc(verdict.reason)}</div>
      </article>
    `;
  }).join('\n');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>bloop eval (${esc(opts.stage)})</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 14px/1.45 -apple-system, BlinkMacSystemFont, sans-serif; background: #0e1015; color: #e8ecf1; padding: 20px; }
  h1 { margin: 0 0 8px; font-size: 22px; }
  .sub { color: #9aa4b2; margin-bottom: 16px; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 16px; }
  .stat { background: #171b24; border: 1px solid #262c3a; border-radius: 10px; padding: 12px; }
  .stat .k { font-size: 12px; color: #9aa4b2; }
  .stat .v { font-size: 22px; font-weight: 700; margin-top: 4px; }
  .filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
  .filters button { background: #171b24; color: #e8ecf1; border: 1px solid #2b3344; border-radius: 999px; padding: 6px 12px; cursor: pointer; }
  .filters button.active { background: #3b82f6; border-color: #3b82f6; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(460px, 1fr)); gap: 14px; }
  .card { background: #171b24; border: 1px solid #262c3a; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .card header { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .card h3 { margin: 0; font-size: 15px; }
  .id { font-weight: 400; color: #7e8999; font-size: 12px; }
  .meta { color: #9aa4b2; font-size: 12px; margin-top: 3px; }
  .badge { font-size: 11px; font-weight: 700; text-transform: uppercase; padding: 3px 8px; border-radius: 999px; white-space: nowrap; }
  .badge.pass { background: #123524; color: #4ade80; }
  .badge.fail { background: #3b151a; color: #f87171; }
  .badge.skip { background: #2c2a1a; color: #facc15; }
  .strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(90px, 1fr)); gap: 6px; }
  .strip figure { margin: 0; }
  .strip img { width: 100%; aspect-ratio: 3/4; object-fit: cover; border-radius: 6px; background: #0b0d12; }
  .strip .empty { width: 100%; aspect-ratio: 3/4; display: grid; place-items: center; border-radius: 6px; background: #0b0d12; color: #7e8999; font-size: 12px; border: 1px dashed #2d3546; }
  .strip figcaption { font-size: 11px; color: #9aa4b2; margin-top: 3px; text-align: center; }
  .videos { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 8px; }
  .vid video { width: 100%; max-height: 260px; border-radius: 8px; background: #000; }
  .vid-meta { font-size: 12px; margin-bottom: 4px; color: #cbd5e1; }
  .reason, .note { font-size: 12px; color: #cbd5e1; background: #11141c; padding: 6px 8px; border-radius: 6px; }
  .err { color: #f87171; font-size: 12px; }
</style></head><body>
  <h1>bloop Template Eval — Stage: ${esc(opts.stage)}</h1>
  <div class="sub">Server: ${esc(opts.base)} · Min score: ${opts.minScore} · Generated: ${esc(new Date().toISOString())}</div>
  <div class="stats">
    <div class="stat"><div class="k">Templates</div><div class="v">${summary.total}</div></div>
    <div class="stat"><div class="k">Passed</div><div class="v" style="color:#4ade80">${summary.passed} (${summary.pass_rate}%)</div></div>
    <div class="stat"><div class="k">Failed</div><div class="v" style="color:#f87171">${summary.failed}</div></div>
    <div class="stat"><div class="k">Skipped (&lt;${opts.minScore})</div><div class="v" style="color:#facc15">${summary.skipped}</div></div>
    <div class="stat"><div class="k">Total Cost</div><div class="v">$${summary.cost_usd.toFixed(2)}</div></div>
    <div class="stat"><div class="k">Score ≥ 60 Pass Rate</div><div class="v">${summary.hi_pass_rate}%</div></div>
  </div>
  <div class="filters">
    <button class="active" onclick="flt('all',this)">All (${summary.total})</button>
    <button onclick="flt('pass',this)">Passed (${summary.passed})</button>
    <button onclick="flt('fail',this)">Failed (${summary.failed})</button>
    <button onclick="flt('hi',this)">Score ≥ 60</button>
    <button onclick="flt('lo',this)">Score &lt; 60</button>
  </div>
  <div class="grid">${cards}</div>
  <script>
    function flt(mode, btn) {
      document.querySelectorAll('.filters button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.card').forEach(c => {
        const pass = c.dataset.pass === '1', score = Number(c.dataset.score);
        let show = true;
        if (mode === 'pass') show = pass;
        else if (mode === 'fail') show = !pass;
        else if (mode === 'hi') show = score >= 60;
        else if (mode === 'lo') show = score < 60;
        c.style.display = show ? '' : 'none';
      });
    }
  </script>
</body></html>`;
}

// ---------- main ----------
console.log(`bloop eval harness | stage=${opts.stage} | base=${opts.base} | min-score=${opts.minScore} | limit=${opts.limit}`);
const importedIds = await importLinksIfGiven();
const allTemplates = await api('GET', '/api/templates');
let targetIds = importedIds ? importedIds : allTemplates.map((t) => t.id);
targetIds = targetIds.slice(0, opts.limit);
if (!targetIds.length) { console.error('No live templates found on server.'); process.exit(1); }

const templates = await waitTemplatesReady(targetIds);
const persona = opts.stage === 'triage' ? null : await resolvePersona(opts.persona);

const rows = await mapPool(templates, opts.concurrency, async (t, i) => {
  const tag = `[${i + 1}/${templates.length}] ${t.title} (${t.id})`;
  const score = t.usability?.score ?? null;
  const row = { template: t, hybrid: null, renders: [], cost_usd: 0, skipped: null, error: null };
  if (opts.stage === 'triage') {
    row.verdict = classify(row);
    console.log(`${tag} | score=${score ?? '?'} (${t.usability?.label || '?'}) | chars=${t.characters?.length || 0} | ${row.verdict.bucket}`);
    return row;
  }
  if (score != null && score < opts.minScore) {
    row.skipped = `Usability score ${score} < ${opts.minScore}`;
    row.verdict = classify(row);
    console.log(`${tag} | SKIP (${row.skipped})`);
    return row;
  }
  try {
    const h0 = await api('POST', '/api/hybrids', { template_id: t.id, persona_id: persona.id });
    const h = await pollHybrid(h0.id);
    row.hybrid = h;
    row.cost_usd += h.cost_usd || 0;
    const stillOk = h.status === 'done' && (h.still_check ? !!h.still_check.ok : true);
    if (opts.stage === 'video' && stillOk) {
      const r0s = await api('POST', '/api/renders', { template_id: t.id, hybrid_id: h.id, engine: opts.engine });
      row.renders = await Promise.all(r0s.map((r) => pollRender(r.id)));
      for (const r of row.renders) row.cost_usd += r.cost_usd || 0;
    }
  } catch (e) {
    row.error = e.message;
  }
  row.verdict = classify(row);
  console.log(`${tag} | score=${score ?? '?'} | ${row.verdict.bucket.toUpperCase()} | $${row.cost_usd.toFixed(2)} | ${row.verdict.reason}`);
  return row;
});

const passed = rows.filter((r) => r.verdict.pass).length;
const skipped = rows.filter((r) => r.verdict.bucket === 'skipped').length;
const failed = rows.length - passed - skipped;
const hi = rows.filter((r) => (r.template.usability?.score ?? -1) >= 60);
const hiPass = hi.filter((r) => r.verdict.pass).length;
const summary = {
  total: rows.length,
  passed,
  failed,
  skipped,
  pass_rate: rows.length ? Math.round((passed / rows.length) * 100) : 0,
  hi_pass_rate: hi.length ? Math.round((hiPass / hi.length) * 100) : 0,
  cost_usd: Math.round(rows.reduce((s, r) => s + r.cost_usd, 0) * 100) / 100,
};

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = opts.out || path.join(process.cwd(), 'eval-out', `${opts.stage}-${stamp}`);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ opts, summary, rows }, null, 2));
const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
fs.writeFileSync(path.join(outDir, 'results.csv'), [
  'template_id,title,score,label,chars,verdict,pass,still_ok,still_retried_crop,video_engines,cost_usd,reason',
  ...rows.map((r) => [
    r.template.id, r.template.title, r.template.usability?.score, r.template.usability?.label,
    r.template.characters?.length || 0, r.verdict.bucket, r.verdict.pass,
    r.hybrid?.still_check?.ok ?? '', r.hybrid?.still_check?.retried_crop ?? '',
    (r.renders || []).map((x) => `${x.engine}:${x.status}`).join('+'),
    r.cost_usd.toFixed(2), r.verdict.reason,
  ].map(q).join(',')),
].join('\n') + '\n');
fs.writeFileSync(path.join(outDir, 'report.html'), buildHtml(rows, summary));

console.log(`\nSummary: ${passed}/${rows.length} passed (${summary.pass_rate}%), ${failed} failed, ${skipped} skipped | Total cost: $${summary.cost_usd.toFixed(2)}`);
console.log(`Report: ${path.join(outDir, 'report.html')}`);
