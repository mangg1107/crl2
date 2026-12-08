const test = require('node:test');
const assert = require('node:assert/strict');
const { createPracticeStore } = require('../lib/practice-store');

test('practice state uses PostgreSQL JSON storage without touching Sheets', async () => {
  const calls = [];
  const pool = {
    async query(sql, params = []) {
      calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      if (/SELECT value/.test(sql)) {
        return { rows: [{ value: { recordResults: false, id: 'practice-1' } }] };
      }
      return { rows: [] };
    }
  };
  const store = createPracticeStore({ pool, scope: 'sheet-1', ttlMs: 60000 });

  const loaded = await store.get('web:pvp', 'practice-1');
  assert.deepEqual(loaded, { recordResults: false, id: 'practice-1' });

  await store.set('web:pvp', 'practice-1', loaded);
  await store.delete('web:pvp', 'practice-1');

  assert.match(calls[0].sql, /CREATE TABLE IF NOT EXISTS crl2_practice_state/);
  assert.match(calls[1].sql, /DELETE FROM crl2_practice_state WHERE expires_at/);
  assert.deepEqual(calls[2].params, ['sheet-1', 'web:pvp', 'practice-1']);
  assert.equal(calls[3].params[3], JSON.stringify(loaded));
  assert.equal(calls[3].params[4], 60000);
  assert.deepEqual(calls[4].params, ['sheet-1', 'web:pvp', 'practice-1']);
});

test('practice state store stays disabled when no PostgreSQL connection is configured', () => {
  assert.equal(createPracticeStore({ scope: 'sheet-1' }), null);
});
