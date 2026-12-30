// Uses Postgres when DATABASE_URL is set. Otherwise runs a built-in Postgres (PGlite)
// that saves to ./data, so the app works on a laptop with nothing else installed.
import { readdir, readFile, mkdir } from 'node:fs/promises';

const dir = new URL('../migrations/', import.meta.url);

export async function openDb({ url = process.env.DATABASE_URL, path } = {}) {
  let db;
  if (url) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    pool.on('error', e => console.error('Database connection error:', e.message));
    db = {
      query: (q, p) => pool.query(q, p),
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn({ query: (q, p) => c.query(q, p), exec: q => c.query(q) });
          await c.query('COMMIT');
          return out;
        } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
      },
      close: () => pool.end(),
      lock: 'SELECT pg_advisory_xact_lock(727001)',
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    if (path) await mkdir(path, { recursive: true });
    const lite = path ? new PGlite(path) : new PGlite();
    await lite.waitReady;
    db = {
      query: (q, p) => lite.query(q, p),
      tx: fn => lite.transaction(t => fn({ query: (q, p) => t.query(q, p), exec: q => t.exec(q) })),
      close: () => lite.close(),
    };
  }
  await migrate(db);
  return db;
}

async function migrate(db) {
  const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
  await db.tx(async t => {
    if (db.lock) await t.query(db.lock);
    await t.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, ran_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await t.query('SELECT name FROM migrations')).rows.map(r => r.name));
    for (const f of files) if (!done.has(f)) {
      await t.exec(await readFile(new URL(f, dir), 'utf8'));
      await t.query('INSERT INTO migrations (name) VALUES ($1)', [f]);
    }
  });
}
