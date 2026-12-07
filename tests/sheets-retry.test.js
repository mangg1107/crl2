const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  isSheetsQuotaError,
  isTransientSheetsReadError,
  withSheetsReadRetry,
  wrapSheetsReadRetries
} = require('../lib/sheets-retry');

function quotaError() {
  const error = new Error('Quota exceeded for quota metric Read requests per minute per user');
  error.response = {
    status: 429,
    data: { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }
  };
  return error;
}

test('Sheets quota errors are detected from status and Google error details', () => {
  assert.equal(isSheetsQuotaError(quotaError()), true);
  assert.equal(isSheetsQuotaError({ response: { data: { error: {
    errors: [{ reason: 'userRateLimitExceeded' }]
  } } } }), true);
  assert.equal(isSheetsQuotaError(new Error('permission denied')), false);
});

test('safe transient read failures are detected separately from quota errors', () => {
  assert.equal(isTransientSheetsReadError({ response: { status: 503 } }), true);
  assert.equal(isTransientSheetsReadError({ code: 'ETIMEDOUT' }), true);
  assert.equal(isTransientSheetsReadError({ response: { status: 403 } }), false);
});

test('read retries use exponential backoff and eventually return the value', async () => {
  let attempts = 0;
  const waits = [];
  const result = await withSheetsReadRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw quotaError();
    return 'ok';
  }, {
    maxRetries: 2,
    sleep: async (delayMs) => waits.push(delayMs),
    random: () => 0
  });

  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 2000]);
});

test('non-quota failures are not retried', async () => {
  const original = new Error('bad request');
  let attempts = 0;
  await assert.rejects(withSheetsReadRetry(async () => {
    attempts += 1;
    throw original;
  }, {
    sleep: async () => assert.fail('must not sleep')
  }), (error) => error === original);
  assert.equal(attempts, 1);
});

test('transient read failures retry but keep the original error when exhausted', async () => {
  const original = Object.assign(new Error('upstream unavailable'), {
    response: { status: 503 }
  });
  let attempts = 0;
  await assert.rejects(withSheetsReadRetry(async () => {
    attempts += 1;
    throw original;
  }, {
    maxRetries: 1,
    sleep: async () => {},
    random: () => 0
  }), (error) => error === original);
  assert.equal(attempts, 2);
});

test('exhausted read retries return a temporary friendly error', async () => {
  let attempts = 0;
  await assert.rejects(withSheetsReadRetry(async () => {
    attempts += 1;
    throw quotaError();
  }, {
    maxRetries: 1,
    sleep: async () => {},
    random: () => 0
  }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, 'SHEETS_QUOTA_EXCEEDED');
    assert.match(error.message, /잠시 후 다시 시도/);
    return true;
  });
  assert.equal(attempts, 2);
});

test('only Sheets reads are retried so ambiguous writes cannot be duplicated', async () => {
  const calls = { metadata: 0, read: 0, batchRead: 0, update: 0, batchUpdate: 0 };
  const readOptions = [];
  const waits = [];
  const client = {
    spreadsheets: {
      async get(_params, options) {
        calls.metadata += 1;
        readOptions.push(options);
        if (calls.metadata === 1) throw quotaError();
        return { data: { sheets: [] } };
      },
      async batchUpdate() {
        calls.batchUpdate += 1;
        throw quotaError();
      },
      values: {
        async get(_params, options) {
          calls.read += 1;
          readOptions.push(options);
          if (calls.read === 1) throw quotaError();
          return { data: { values: [['ok']] } };
        },
        async batchGet(_params, options) {
          calls.batchRead += 1;
          readOptions.push(options);
          if (calls.batchRead === 1) throw quotaError();
          return { data: { valueRanges: [] } };
        },
        async update() {
          calls.update += 1;
          throw quotaError();
        }
      }
    }
  };
  const sheets = wrapSheetsReadRetries(client, {
    maxRetries: 1,
    sleep: async (delayMs) => waits.push(delayMs),
    random: () => 0
  });

  await sheets.spreadsheets.get();
  await sheets.spreadsheets.values.get();
  await sheets.spreadsheets.values.batchGet();
  await assert.rejects(sheets.spreadsheets.values.update(), /Quota exceeded/);
  await assert.rejects(sheets.spreadsheets.batchUpdate(), /Quota exceeded/);

  assert.deepEqual(calls, { metadata: 2, read: 2, batchRead: 2, update: 1, batchUpdate: 1 });
  assert.deepEqual(waits, [1000, 1000, 1000]);
  assert.equal(readOptions.length, 6);
  assert(readOptions.every((options) => options?.retry === false));
});
