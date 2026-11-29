// Media storage. Files are always written to data/ first (ffmpeg and the pipelines work on local files).
// With R2 configured, each finished file is copied to the bucket under the same relative key and its
// public URL is handed to browsers, so videos are served by Cloudflare instead of this server.
//
// Env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_URL
//      (R2_PUBLIC_URL = the bucket's public domain, e.g. https://media.example.com or https://pub-….r2.dev)
// Without them, everything is served from /media/… as before.
import fs from 'node:fs';
import path from 'node:path';

const TYPES = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
const SKIP_DIRS = new Set(['uploads']); // scratch space, never published
const SETTLE_MS = 3000; // don't copy a file that was modified this recently (may still be written)

export function r2Configured() {
  const e = process.env;
  return !!(e.R2_ACCOUNT_ID && e.R2_ACCESS_KEY_ID && e.R2_SECRET_ACCESS_KEY && e.R2_BUCKET && e.R2_PUBLIC_URL);
}

export async function createStorage(db, dataDir) {
  const local = (rel) => `/media/${rel}`;
  if (!r2Configured()) return { enabled: false, url: local, remoteUrl: () => null, backfill: async () => 0 };

  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const e = process.env;
  const s3 = new S3Client({
    region: 'auto', endpoint: `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: e.R2_ACCESS_KEY_ID, secretAccessKey: e.R2_SECRET_ACCESS_KEY },
  });
  const base = e.R2_PUBLIC_URL.replace(/\/+$/, '');
  const done = new Set(db.list('objects').map((o) => o.id));
  const inflight = new Map();
  const encodeKey = (rel) => rel.split('/').map(encodeURIComponent).join('/');
  const okKey = (rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !SKIP_DIRS.has(rel.split('/')[0]);

  function publish(rel) {
    if (!okKey(rel) || done.has(rel)) return Promise.resolve(done.has(rel));
    if (inflight.has(rel)) return inflight.get(rel);
    const file = path.join(dataDir, rel);
    let st; try { st = fs.statSync(file); } catch { return Promise.resolve(false); }
    if (!st.isFile() || Date.now() - st.mtimeMs < SETTLE_MS) return Promise.resolve(false); // try again on the next request
    const p = s3.send(new PutObjectCommand({
      Bucket: e.R2_BUCKET, Key: rel, Body: fs.createReadStream(file), ContentLength: st.size,
      ContentType: TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      CacheControl: 'public, max-age=86400',
    })).then(() => {
      done.add(rel);
      db.insert('objects', { id: rel, size: st.size, uploaded_at: new Date().toISOString() });
      return true;
    }).catch((err) => { console.error(`r2 upload failed for ${rel}:`, err.message); return false; })
      .finally(() => inflight.delete(rel));
    inflight.set(rel, p);
    return p;
  }

  return {
    enabled: true,
    /** Browser URL for a file under data/: R2 once copied, /media until then (and the copy starts). */
    url(rel) {
      rel = String(rel).split(path.sep).join('/');
      if (done.has(rel)) return `${base}/${encodeKey(rel)}`;
      publish(rel);
      return local(rel);
    },
    /** R2 URL if this file is in the bucket (used when the local copy is gone). */
    remoteUrl: (rel) => (done.has(rel) ? `${base}/${encodeKey(rel)}` : null),
    /** Copy every existing media file that isn't in the bucket yet. Returns how many were copied. */
    async backfill() {
      const files = [];
      const walk = (dir) => { for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) { if (!(dir === dataDir && SKIP_DIRS.has(d.name))) walk(full); }
        else if (TYPES[path.extname(d.name).toLowerCase()] && d.name !== 'db.json') files.push(path.relative(dataDir, full).split(path.sep).join('/'));
      } };
      walk(dataDir);
      const todo = files.filter((f) => !done.has(f));
      let n = 0;
      for (let i = 0; i < todo.length; i += 4) n += (await Promise.all(todo.slice(i, i + 4).map(publish))).filter(Boolean).length;
      return n;
    },
  };
}
