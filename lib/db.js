// Store with a synchronous API (list/get/find/where/insert/update/remove), so callers never await.
//   engine:  templates, personas, hybrids, renders
//   rooms:   rooms, members, faces, likes, ledger, sources (videos waiting to be trimmed)
//   storage: objects (files already copied to R2)
//
// Two backends, same API:
//   - JSON file (default): data/db.json.
//   - Postgres (DATABASE_URL set): every row lives in `bloop_rows (tbl, id, data jsonb)`. All rows are
//     loaded into memory at startup and changes are written through in the background (batched every
//     ~150 ms, in order). That keeps reads synchronous and fast, and it's why the app must run as ONE
//     replica: a second process wouldn't see the first one's in-memory changes.
//     On first start against an empty database, data/db.json (if present) is imported.
import fs from 'node:fs';
import path from 'node:path';

const TABLES = ['templates', 'renders', 'personas', 'hybrids', 'rooms', 'members', 'faces', 'likes', 'ledger', 'sources', 'objects', 'drafts', 'users'];

function memoryStore(state, { onWrite, onDelete }) {
  for (const t of TABLES) state[t] ||= [];
  return {
    list: (table) => state[table],
    get: (table, id) => state[table].find((r) => r.id === id),
    find: (table, pred) => state[table].find(pred),
    where: (table, pred) => state[table].filter(pred),
    insert(table, row) { state[table].push(row); onWrite(table, row); return row; },
    update(table, id, patch) {
      const row = this.get(table, id);
      if (!row) return null;
      Object.assign(row, patch);
      onWrite(table, row);
      return row;
    },
    remove(table, pred) {
      const gone = state[table].filter(pred);
      if (!gone.length) return;
      state[table] = state[table].filter((r) => !pred(r));
      for (const r of gone) onDelete(table, r);
    },
  };
}

function jsonDb(dataDir) {
  const file = path.join(dataDir, 'db.json');
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  let timer = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  };
  // Coalesce bursts of writes (polling + progress updates) into one disk write.
  const save = () => { if (!timer) timer = setTimeout(flush, 50); };
  process.on('exit', () => { if (timer) flush(); });
  const store = memoryStore(state, { onWrite: save, onDelete: save });
  return { ...store, kind: 'json', flush, close: async () => flush() };
}

async function postgresDb(url, dataDir) {
  const { default: pg } = await import('pg');
  const local = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url) || /sslmode=disable/.test(url);
  const internal = /\.railway\.internal[:/]/.test(url);
  const pool = new pg.Pool({ connectionString: url, max: 4, ssl: local || internal ? false : { rejectUnauthorized: false } });
  pool.on('error', (e) => console.error('postgres pool error:', e.message));
  await pool.query(`CREATE TABLE IF NOT EXISTS bloop_rows (
    tbl text NOT NULL, id text NOT NULL, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tbl, id))`);

  const state = Object.fromEntries(TABLES.map((t) => [t, []]));
  const { rows } = await pool.query('SELECT tbl, data FROM bloop_rows ORDER BY tbl, (data->>\'created_at\') NULLS FIRST, id');
  for (const r of rows) (state[r.tbl] ||= []).push(r.data);

  // Pending writes, keyed by table+id so repeated updates to one row collapse into one upsert.
  const dirty = new Map();
  let timer = null, flushing = Promise.resolve(), failures = 0;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    flushing = flushing.then(async () => {
      if (!dirty.size) return;
      const batch = [...dirty.entries()]; dirty.clear();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const [, op] of batch) {
          if (op.del) await client.query('DELETE FROM bloop_rows WHERE tbl = $1 AND id = $2', [op.tbl, op.id]);
          else await client.query(
            `INSERT INTO bloop_rows (tbl, id, data, updated_at) VALUES ($1, $2, $3, now())
             ON CONFLICT (tbl, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
            [op.tbl, op.id, JSON.stringify(op.row)]);
        }
        await client.query('COMMIT');
        failures = 0;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        // Put the batch back (newer writes for the same row win) and retry with backoff.
        for (const [k, op] of batch) if (!dirty.has(k)) dirty.set(k, op);
        failures++;
        console.error(`postgres write failed (${batch.length} rows, try ${failures}):`, e.message);
        if (!timer) timer = setTimeout(flush, Math.min(30000, 500 * 2 ** failures));
      } finally { client.release(); }
    });
    return flushing;
  };
  const mark = (tbl, row, del = false) => {
    if (!row?.id) return;
    // The row object is serialized at flush time, so later in-place changes are included too.
    dirty.set(`${tbl}\u0000${row.id}`, { tbl, id: row.id, row, del });
    if (!timer) timer = setTimeout(flush, 150);
  };
  const store = memoryStore(state, { onWrite: (t, r) => mark(t, r), onDelete: (t, r) => mark(t, r, true) });

  // First run on an empty database: bring over the local JSON store.
  const jsonFile = path.join(dataDir, 'db.json');
  if (!rows.length && fs.existsSync(jsonFile)) {
    const old = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    let n = 0;
    for (const t of TABLES) for (const row of old[t] || []) { if (!row?.id) continue; state[t].push(row); mark(t, row); n++; }
    await flush();
    console.log(`  postgres: imported ${n} rows from data/db.json`);
  }

  return {
    ...store, kind: 'postgres', flush,
    close: async () => { await flush(); await flushing; await pool.end(); },
  };
}

/** Postgres when DATABASE_URL is set, otherwise data/db.json. */
export async function openDb(dataDir) {
  return process.env.DATABASE_URL ? postgresDb(process.env.DATABASE_URL, dataDir) : jsonDb(dataDir);
}

/** JSON-file store (kept for scripts/tests). */
export function createDb(dataDir) { return jsonDb(dataDir); }
