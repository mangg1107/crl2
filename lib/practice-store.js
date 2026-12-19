const { Pool } = require('pg');

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function validatePart(value, label, maxLength) {
  const text = String(value || '');
  if (!text || text.length > maxLength || /[\u0000-\u001f]/.test(text)) {
    throw new Error(`미반영 게임 ${label} 값이 올바르지 않습니다.`);
  }
  return text;
}

function createPracticeStore({ connectionString, pool, scope, ttlMs = DEFAULT_TTL_MS } = {}) {
  if (!pool && !connectionString) return null;

  if (!pool) {
    pool = new Pool({
      connectionString,
      max: 2,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 5000,
      allowExitOnIdle: true
    });
    pool.on('error', error => console.error('CRL2 practice state connection:', error.code || error.name));
  }

  const storeScope = validatePart(scope, '범위', 200);
  const lifetime = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.floor(ttlMs) : DEFAULT_TTL_MS;
  let readyPromise;

  function ensureReady() {
    if (!readyPromise) {
      readyPromise = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS crl2_practice_state (
            scope TEXT NOT NULL,
            namespace TEXT NOT NULL,
            state_key TEXT NOT NULL,
            value JSONB NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (scope, namespace, state_key)
          )
        `);
        await pool.query('DELETE FROM crl2_practice_state WHERE expires_at <= NOW()');
      })().catch((error) => {
        readyPromise = null;
        throw error;
      });
    }
    return readyPromise;
  }

  function parts(namespace, key) {
    return [
      validatePart(namespace, '종류', 80),
      validatePart(key, '키', 200)
    ];
  }

  async function get(namespace, key) {
    const [nextNamespace, nextKey] = parts(namespace, key);
    await ensureReady();
    const result = await pool.query(
      `SELECT value
         FROM crl2_practice_state
        WHERE scope = $1 AND namespace = $2 AND state_key = $3
          AND expires_at > NOW()`,
      [storeScope, nextNamespace, nextKey]
    );
    return result.rows[0]?.value || null;
  }

  // Keep a BAND hand and the corresponding reply in the same atomic write.
  async function setMany(entries) {
    if (!entries.length) return;
    const params = [storeScope, lifetime];
    const rows = entries.map(([namespace, key, value]) => {
      const index = params.length + 1;
      params.push(...parts(namespace, key), JSON.stringify(value));
      return `($1, $${index}, $${index + 1}, $${index + 2}::jsonb, NOW() + ($2::double precision * INTERVAL '1 millisecond'), NOW())`;
    });
    await ensureReady();
    await pool.query(
      `INSERT INTO crl2_practice_state
         (scope, namespace, state_key, value, expires_at, updated_at)
       VALUES ${rows.join(', ')}
       ON CONFLICT (scope, namespace, state_key)
       DO UPDATE SET value = EXCLUDED.value,
                     expires_at = EXCLUDED.expires_at,
                     updated_at = NOW()`,
      params
    );
  }

  function set(namespace, key, value) {
    return setMany([[namespace, key, value]]);
  }

  async function remove(namespace, key) {
    const [nextNamespace, nextKey] = parts(namespace, key);
    await ensureReady();
    await pool.query(
      'DELETE FROM crl2_practice_state WHERE scope = $1 AND namespace = $2 AND state_key = $3',
      [storeScope, nextNamespace, nextKey]
    );
  }

  return { get, set, setMany, delete: remove };
}

module.exports = { createPracticeStore };
