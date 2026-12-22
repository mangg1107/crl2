const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');
const { test } = require('node:test');
const { createHostedApi } = require('../lib/hosted-api');
const { createPostgresLock } = require('../lib/postgres-lock');
const { createApiApp } = require('../lib/rlcm');
const { convertedChips } = require('../public/chip-math');

async function request(app, url, { method = 'GET', headers = {}, body } = {}) {
  const chunks = [];
  const socket = new Duplex({ read() {}, write(chunk, _encoding, callback) {
    chunks.push(chunk);
    callback();
  } });
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = url;
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.headers = { host: 'crl2.example', ...headers };
  req.complete = true;
  if (body) {
    const json = JSON.stringify(body);
    req.headers['content-type'] = 'application/json';
    req.headers['content-length'] = String(Buffer.byteLength(json));
    req.push(Buffer.from(json));
  }
  req.push(null);
  const res = new ServerResponse(req);
  res.assignSocket(socket);
  const finished = once(res, 'finish');
  app(req, res);
  await finished;
  return { status: res.statusCode, headers: res.getHeaders(), data: Buffer.concat(chunks).toString() };
}

const env = {
  CRL_WORKER_TOKEN: 'test-worker-token',
  GOOGLE_SPREADSHEET_ID: 'test-spreadsheet'
};

test('hosted operator APIs are public without a login', async () => {
  const app = createHostedApi({ env });
  assert.equal((await request(app, '/api/crl/sign-in')).status, 404);
  const status = await request(app, '/api/crl/status');
  assert.equal(status.status, 200);
  assert.match(status.data, /"mode":"hosted"/);
  const publicStatus = await request(app, '/api/crl/status', { headers: { origin: 'https://other.example' } });
  assert.equal(publicStatus.status, 200);
  assert.equal((await request(app, '/api/debug/env')).status, 404);
});

test('hosted settlement requires a shared database lock', async () => {
  const app = createHostedApi({ env, sheets: {} });
  const response = await request(app, '/api/players');
  assert.equal(response.status, 503);
  assert.match(response.data, /DATABASE_URL/);
});

test('the direct game endpoint rejects unknown games before touching Sheets', async () => {
  const app = createHostedApi({ env, sheets: {}, lock: (_id, operation) => operation() });
  const response = await request(app, '/api/game', {
    method: 'POST',
    body: { gameType: 'custom', playerId: 1, color: 'red', amount: 1, multiplier: 999 }
  });
  assert.equal(response.status, 400);
  assert.match(response.data, /지원하지 않는 게임/);
});

test('the game payout sheet is created and seeded on first use', async () => {
  let payoutSheetExists = false;
  let payoutRows = [];
  const sheets = { spreadsheets: {
    async get() {
      return { data: { sheets: payoutSheetExists
        ? [{ properties: { title: '게임배율', sheetId: 9 } }]
        : [] } };
    },
    async batchUpdate({ requestBody }) {
      assert.equal(requestBody.requests[0].addSheet.properties.title, '게임배율');
      payoutSheetExists = true;
    },
    values: {
      async get() { return { data: { values: structuredClone(payoutRows) } }; },
      async update({ requestBody }) { payoutRows = structuredClone(requestBody.values); }
    }
  } };
  const payouts = await createApiApp({ sheets, spreadsheetId: 'sheet' }).bandContext.loadGamePayouts();
  assert.equal(payoutSheetExists, true);
  assert.equal(payouts['roulette.number.1'], 40);
  assert.equal(payouts['baccarat.tie'], 10);
  assert.equal(payoutRows[0][0], 'key');
  assert(payoutRows.length > 10);
});

test('worker token protects internal routes and reaches settlement', async () => {
  const calls = [];
  const sheets = { spreadsheets: { async get() {
    calls.push('sheets');
    return { data: { sheets: [] } };
  } } };
  const app = createHostedApi({ env, sheets, lock: async (id, operation) => {
    assert.equal(id, env.GOOGLE_SPREADSHEET_ID);
    calls.push('acquired');
    const body = await operation();
    calls.push('released');
    return body;
  } });
  const headers = { authorization: 'Bearer test-worker-token' };
  assert.equal((await request(app, '/api/crl/internal/ping')).status, 403);
  assert.equal((await request(app, '/api/crl/internal/ping', { headers })).status, 200);
  assert.equal((await request(app, '/api/crl/internal/command', { method: 'POST' })).status, 403);
  const result = await request(app, '/api/crl/internal/command', { method: 'POST', headers,
    body: { key: 'a'.repeat(64), author: '참가자', command: { action: 'verify' } } });
  assert.equal(result.status, 200);
  assert.match(result.data, /연결을 요청해 주세요/);
  assert.deepEqual(calls, ['acquired', 'sheets', 'released']);
});

test('legacy player migration preserves investigation limits and row offsets across gaps', async () => {
  const header = ['id', 'name', 'red', 'blue', 'green', 'yellow', 'white',
    '', '', '', '', '', '', 'investigationLimit'];
  const tables = [header, [1, 'A', 20], [], [2, 'B', 10]];
  tables[1][13] = 0;
  tables[3][13] = 1;
  const sheets = { spreadsheets: {
    async get() { return { data: { sheets: [{ properties: { title: '플레이어', sheetId: 0 } }] } }; },
    values: {
      async get({ range }) {
        assert.equal(range, "'플레이어'!A:N");
        return { data: { values: structuredClone(tables) } };
      },
      async update({ range, requestBody }) {
        assert.equal(range, "'플레이어'!A1");
        requestBody.values.forEach((row, i) => row.forEach((cell, j) => { tables[i][j] = cell; }));
      },
      async clear() { assert.fail('the investigation column must not be cleared'); }
    }
  } };
  await createApiApp({ sheets, spreadsheetId: 'sheet' }).bandContext.ensurePlayerSheetHeader();
  assert.equal(header[13], 'investigationLimit');
  assert.equal(header[2], 'team');
  assert.deepEqual(tables[2], []);
  assert.deepEqual(tables.slice(1).filter(row => row.length).map(row => [row[0], row[3], row[13]]),
    [[1, 20, 0], [2, 10, 1]]);
});

test('concurrent settlements read the Sheets allowance without any server reset or N writes', async () => {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date());
  const resetPath = '/api/crl/internal/investigation-reset';
  assert.ok(!require('../vercel.json').crons?.some(cron => cron.path === resetPath));
  const player = [1, 'A', 'A', 5, 0, 0, 0, 0, 10, 10, 10, 10, 10, 3];
  const header = ['id', 'name', 'team', 'red', 'blue', 'green', 'yellow', 'white',
    'rouletteLimit', 'highlowLimit', 'baccaratLimit', 'blackjackLimit', 'redblackLimit', 'investigationLimit'];
  const settings = [['key', 'value'], ['lastGameLimitResetDate', today], ['lastInvestigationResetDate', today]];
  const log = [['key', 'playerId', 'bandName', 'place', 'keyword', 'reply',
    'color', 'delta', 'remainingChance', 'createdAt']];
  const names = ['플레이어', '설정', '조사 기록', 'BAND 게임'];
  const sheets = { spreadsheets: {
    async get() {
      return { data: { sheets: names.map((title, sheetId) => ({ properties: { title, sheetId } })) } };
    },
    values: {
      async get({ range }) {
        const values = {
          "'플레이어'!A:N": [header, player], "'플레이어'!N1:N2": [[header[13]], ['=MAP(...)']],
          "'플레이어'!A:A": [['id'], [1]],
          "'설정'!A1:B1": [settings[0]], "'설정'!A:B": settings,
          "'조사 기록'!A1:J1": [log[0]], "'조사 기록'!A:J": log,
          "'BAND 게임'!A:H": [
            ['key', 'kind', 'playerId', 'bandName', 'color', 'state', 'reply', 'createdAt'],
            ['link', 'bind', 1, '참가자']
          ]
        }[range];
        assert.ok(values, range);
        return { data: { values: structuredClone(values) } };
      },
      async batchGet({ ranges, valueRenderOption }) {
        if (ranges[0] === "'플레이어'!N2") {
          assert.equal(valueRenderOption, 'UNFORMATTED_VALUE');
          assert.deepEqual(ranges, ["'플레이어'!N2", "'설정'!A:B"]);
          const remaining = 3 - log.slice(1).filter(row => row[7] !== 0).length;
          return { data: { valueRanges: [{ values: [[remaining]] }, { values: settings }] } };
        }
        assert.deepEqual(ranges, ["'플레이어'!A2:M2"]);
        return { data: { valueRanges: [{ values: [player.slice(0, 13)] }] } };
      },
      async batchUpdate() { assert.fail('no daily reset writes'); }
    },
    async batchUpdate({ requestBody }) {
      const value = cell => Object.values(cell.userEnteredValue)[0];
      for (const { updateCells, appendCells } of requestBody.requests) {
        if (updateCells) {
          assert.equal(updateCells.start.sheetId, 0);
          assert.equal(updateCells.start.columnIndex, 3);
          player[updateCells.start.columnIndex] = value(updateCells.rows[0].values[0]);
        } else {
          assert.equal(appendCells.sheetId, 2);
          log.push(appendCells.rows[0].values.map(value));
        }
      }
    }
  } };
  const makeApp = () => createHostedApi({ env, lock: createPostgresLock(), sheets });
  const app = makeApp();
  const other = makeApp();
  const worker = { authorization: 'Bearer test-worker-token' };
  const ping = await request(app, '/api/crl/internal/ping', { headers: worker });
  assert.doesNotMatch(ping.data, /investigationReset/);
  assert.equal((await request(app, resetPath, { headers: worker })).status, 404);
  assert.equal((await request(app, resetPath, { method: 'POST', headers: worker })).status, 404);
  const settle = (server, n) => request(server, '/api/crl/internal/investigation', {
    method: 'POST', headers: worker, body: { key: String(n).repeat(64), author: '참가자',
      place: '숲', keyword: '나무', reply: '발견', color: 'red', delta: 1 }
  });
  const responses = await Promise.all([
    settle(other, 1), settle(app, 1),
    settle(other, 2), settle(app, 3), settle(other, 4)
  ]);
  for (const response of responses) assert.equal(response.status, 200, response.data);
  assert.equal(player[3], 8);
  assert.equal(player[13], 3, 'the API must leave the formula column alone');
  assert.equal(settings[2][1], today);
  assert.equal(log.length, 5);
  assert.deepEqual(log.slice(1).map(row => row[8]), [2, 1, 0, 0]);
  assert.deepEqual(log.slice(1).map(row => row[7]), [1, 1, 1, 0]);
});

test('an RLCM response waits for the hosted lock transaction to finish', async () => {
  const handlerDone = Promise.withResolvers();
  const releaseLock = Promise.withResolvers();
  const app = createHostedApi({ env, sheets: {}, lock: async (_id, operation) => {
    await operation();
    handlerDone.resolve();
    await releaseLock.promise;
  } });
  let sent = false;
  const response = request(app, '/api/').then(result => {
    sent = true;
    return result;
  });
  await handlerDone.promise;
  assert.equal(sent, false);
  releaseLock.resolve();
  const result = await response;
  assert.equal(result.status, 302);
  assert.equal(result.headers.location, '/dashboard.html');
});

function hostedFixture() {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date());
  const atomicBatches = [];
  let readRequests = 0;
  let rejectNextBatch = false;
  const tables = {
    '설정': [['key', 'value'], ['lastGameLimitResetDate', today]],
    '플레이어': [
      ['id', 'name', 'team', 'red', 'blue', 'green', 'yellow', 'white',
        'rouletteLimit', 'highlowLimit', 'baccaratLimit', 'blackjackLimit', 'redblackLimit'],
      [1, 'A', 'A', 20, 0, 0, 0, 0, 3, 3, 3, 3, 3],
      [2, 'B', 'B', 20, 0, 0, 0, 0, 3, 3, 3, 3, 3],
      [3, 'C', 'C', 20, 0, 0, 0, 0, 3, 3, 3, 3, 3],
      [4, 'D', 'D', 20, 0, 0, 0, 0, 3, 3, 3, 3, 3],
      [5, 'E', 'E', 20, 0, 0, 0, 0, 3, 3, 3, 3, 3],
      [6, 'F', 'F', 20, 0, 0, 0, 0, 3, 3, 3, 3, 3]
    ],
    '칩가치': [['color', 'value'], ['red', 1], ['blue', 2], ['green', 3], ['yellow', 4], ['white', 5]],
    '게임배율': [['key', 'payout', 'description'], ['blackjack', 1.2, '블랙잭']],
    '로그': [['id', 'type', 'text', 'publicText', 'createdAt', 'groupId']],
    '러시안룰렛세션': [['id', 'participantIds', 'activeIds', 'eliminated', 'color', 'bet',
      'pot', 'round', 'done', 'winnerId', 'result', 'lastAction', 'updatedAt']],
    '콤비네이션베팅세션': [['id', 'participantIds', 'color', 'bet', 'target', 'operatorCards',
      'participantStates', 'stage', 'winnerIds', 'result', 'memo', 'pot', 'roundNumber', 'updatedAt']],
    '블랙잭세션': [[], [2, 'red', 1], [], [1, 'red', 1, '["D-2"]', '["H-10","S-7"]', '["S-10","H-8"]']],
    'PVP세션': [['id', 'gameType', 'playerOneId', 'playerTwoId', 'color', 'bet', 'deck', 'shoe',
      'playerOneCards', 'playerTwoCards', 'playerOneAction', 'playerTwoAction', 'turn', 'done',
      'winnerKey', 'result', 'updatedAt']]
  };
  const sheetIds = new Map(Object.keys(tables).map((title, index) => [title, index + 1]));
  const sheetTitle = (sheetId) => [...sheetIds].find(([, id]) => id === sheetId)?.[0];
  const cellValue = (cell) => Object.values(cell.userEnteredValue || {})[0] ?? '';
  function cells(range) {
    const [, title, start, from, end, to] = /^'([^']+)'!([A-Z])(\d*):([A-Z])(\d*)$/.exec(range);
    return { rows: tables[title], from: Number(from || 1) - 1, to: to ? Number(to) : undefined,
      start: start.charCodeAt(0) - 65, end: end.charCodeAt(0) - 64 };
  }
  function read(range) {
    const { rows, from, to, start, end } = cells(range);
    return rows.slice(from, to).map(row => row.slice(start, end));
  }
  const sheets = { spreadsheets: {
    async get() {
      readRequests += 1;
      return { data: { sheets: Object.keys(tables)
        .map(title => ({ properties: { title, sheetId: sheetIds.get(title) } })) } };
    },
    async batchUpdate({ requestBody }) {
      if (rejectNextBatch) {
        rejectNextBatch = false;
        throw new Error('atomic batch rejected');
      }
      atomicBatches.push(requestBody.requests);
      for (const request of requestBody.requests) {
        if (request.updateCells) {
          const { start, rows } = request.updateCells;
          const table = tables[sheetTitle(start.sheetId)];
          table[start.rowIndex] = rows[0].values.map(cellValue);
        }
        if (request.appendCells) {
          tables[sheetTitle(request.appendCells.sheetId)]
            .push(request.appendCells.rows[0].values.map(cellValue));
        }
      }
    },
    values: {
      async get({ range }) {
        readRequests += 1;
        return { data: { values: read(range) } };
      },
      async batchGet({ ranges }) {
        readRequests += 1;
        return { data: { valueRanges: ranges.map(range => ({ values: read(range) })) } };
      },
      async append({ range, requestBody }) {
        const { rows } = cells(range);
        rows.push(requestBody.values[0]);
        return { data: { updates: { updatedRange: range.replace(/!([A-Z]):([A-Z])$/, `!$1${rows.length}:$2${rows.length}`) } } };
      },
      async update({ range, requestBody }) {
        const { rows, from } = cells(range);
        rows[from] = requestBody.values[0];
      },
      async batchUpdate({ requestBody }) {
        for (const entry of requestBody.data) {
          const { rows, from } = cells(entry.range);
          rows[from] = entry.values[0];
        }
      },
      async clear({ range }) {
        const { rows, from } = cells(range);
        rows[from] = [];
      }
    }
  } };
  const app = createHostedApi({ env, sheets, lock: (_id, operation) => operation() });
  async function post(url, body) {
    const response = await request(app, url, { method: 'POST', body });
    assert.equal(response.status, 200, response.data);
    return JSON.parse(response.data.split('\r\n\r\n')[1]);
  }
  return { app, post, tables, sheets, sheetIds, atomicBatches,
    reads: () => readRequests, failNextBatch: () => { rejectNextBatch = true; } };
}

test('invalid chip quantities and ambiguous participants do not reach Sheets', async () => {
  const { app, reads } = hostedFixture();
  for (const url of ['/api/convert', '/api/chips/adjust', '/api/exchange', '/api/blackjack/start',
    '/api/baccarat/start', '/api/game', '/api/group-blackjack/settle', '/api/pvp-blackjack/start']) {
    for (const amount of [null, true, [], '1.5', 1.5, '1e3', '', -1, 2 ** 53]) {
      const { status } = await request(app, url, { method: 'POST', body: { amount } });
      assert.equal(status, 400, url);
    }
  }
  for (const body of [{ participantIds: [1, '1', 2] }, { participantIds: [1, false] },
    { participantCount: 2.5 }, { participantIds: '12' }, { playerId: [1] }]) {
    assert.equal((await request(app, '/api/russian-roulette/start', { method: 'POST', body })).status, 400);
  }
  assert.equal(reads(), 0);
});

test('blank rows are skipped and unlimited games stay unlimited after a chip update', async () => {
  const { app, post, tables } = hostedFixture();
  tables['플레이어'].splice(2, 0, []);
  const player = tables['플레이어'][3];
  player[8] = '';
  const listed = await request(app, '/api/players');
  assert.deepEqual(JSON.parse(listed.data.split('\r\n\r\n')[1]).map(p => p.id), [1, 2, 3, 4, 5, 6]);
  const updated = await post('/api/chips/adjust', { playerId: '2', action: 'add', color: 'red', amount: '2' });
  assert.equal(updated.players[0].rouletteLimit, null);
  assert.deepEqual(tables['플레이어'][2], []);
  assert.equal(tables['플레이어'][3][3], 22);
  assert.equal(tables['플레이어'][3][8], '');
});

test('duplicate IDs and broken balances cannot be silently overwritten', async () => {
  for (const [column, value] of [[0, 1], [3, '#REF!'], [4, 2.5], [9, '#N/A']]) {
    const { sheets, tables, atomicBatches } = hostedFixture();
    tables['플레이어'][2][column] = value;
    const { bandContext } = createApiApp({ sheets });
    await assert.rejects(bandContext.loadPlayer(2), { status: 409 });
    assert.equal(atomicBatches.length, 0);
  }
});

test('fractional rates use decimal division before truncating whole chips', () => {
  assert.equal(convertedChips(1, 0.3, 0.1), 3);
  assert.equal(convertedChips(5, 1.5, 2), 3);
  assert.equal(convertedChips(3, 1e-7, 3e-7), 1);
  assert.equal(convertedChips(Number.MAX_SAFE_INTEGER, 1.1, 1.1), Number.MAX_SAFE_INTEGER);
  assert.ok(Number.isNaN(convertedChips(Number.MAX_SAFE_INTEGER, 2, 1)));
  assert.ok(Number.isNaN(convertedChips(10, 1, 0)));
});

test('conversion checks the latest rates and rejects a stale preview before settlement', async () => {
  const { app, post, tables, atomicBatches } = hostedFixture();
  const body = { playerId: 1, fromColor: 'red', toColor: 'blue', amount: 4, expectedRates: { red: 1, blue: 2 } };
  await request(app, '/api/rates');
  tables['칩가치'][2][1] = 4;
  const stale = await request(app, '/api/convert', { method: 'POST', body });
  assert.equal(stale.status, 409);
  assert.equal(atomicBatches.length, 0);
  body.expectedRates.blue = 4;
  const converted = await post('/api/convert', body);
  assert.equal(converted.result, 1);
  assert.deepEqual(tables['플레이어'][1].slice(3, 5), [16, 1]);
  tables['칩가치'][1][1] = 0.3;
  tables['칩가치'][2][1] = 0.1;
  const exact = await post('/api/convert', { ...body, amount: 1, expectedRates: { red: 0.3, blue: 0.1 } });
  assert.equal(exact.result, 3);
  assert.deepEqual(tables['플레이어'][1].slice(3, 5), [15, 4]);
});

test('unsafe additions, transfers and multiplayer pots cannot change balances', async () => {
  const { app, tables, atomicBatches } = hostedFixture();
  const amount = Number.MAX_SAFE_INTEGER;
  tables['플레이어'][1][3] = tables['플레이어'][2][3] = amount;
  for (const [url, body] of [
    ['/api/chips/adjust', { playerId: 1, action: 'add', amount: 1 }],
    ['/api/exchange', { fromId: 1, toId: 2, amount: 1 }],
    ['/api/formula-high-low/start', { participantIds: [1, 2], amount }],
    ['/api/russian-roulette/start', { participantIds: [1, 2], amount }]
  ]) {
    const response = await request(app, url, { method: 'POST', body: { ...body, color: 'red' } });
    assert.equal(response.status, 400, url);
  }
  assert.equal(atomicBatches.length, 0);
});

test('web card games resume without spending another turn and reject stale actions', async () => {
  const { app, post, tables, atomicBatches } = hostedFixture();
  const start = { playerId: 1, amount: 2, color: 'red', expectedRecorded: true };
  const hand = await post('/api/blackjack/current', { playerId: 1 });
  assert.equal(hand.state.bet, 1);
  assert.equal(hand.state.recorded, true);
  assert.deepEqual(hand.state.playerCards, ['♥-10', '♠-7']);
  assert.equal(hand.state.openCard, '♠-10');
  assert.equal((await request(app, '/api/blackjack/start', { method: 'POST', body: start })).status, 409);
  assert.equal(atomicBatches.length, 0);
  const hit = { playerId: '01', action: 'hit', turnId: hand.state.turnId };
  const next = await post('/api/blackjack/action', hit);
  assert.notEqual(next.state.turnId, hit.turnId);
  assert.equal(next.state.lastDraw, '플레이어 hit: ♦-2');
  assert.match(next.logs[0].publicText, /딜러 패: ♠-10, Hidden/);
  assert.doesNotMatch(next.logs[0].publicText, /♥-8/);
  const snapshot = structuredClone(tables);
  assert.equal((await request(app, '/api/blackjack/action', { method: 'POST', body: hit })).status, 409);
  assert.deepEqual(tables, snapshot);
  await post('/api/blackjack/action', { playerId: 1, action: 'stand', turnId: next.state.turnId });
  assert.equal((await request(app, '/api/blackjack/current', { method: 'POST', body: start })).status, 404);
  await post('/api/settings/game-results', { enabled: false });
  const changed = await request(app, '/api/baccarat/start', {
    method: 'POST', body: { ...start, side: 'PLAYER' }
  });
  assert.equal(changed.status, 409);
  assert.equal(tables['플레이어'][1][11], 3);
});

test('historical card logs display suits without changing player names or stored codes', async () => {
  const { app, tables } = hostedFixture();
  const original = '플레이어: H-7\n플레이어 패: H-10, S-7 (17)\n딜러 추가 카드: C-2';
  tables['로그'].push([1, 'blackjack', original, '딜러 패: D-Q, Hidden']);
  tables['로그'].push([2, 'baccarat', 'PLAYER: 8H-10, 2C-K (0)\nBANKER: 3S-7, 6D-A (8)']);
  const response = await request(app, '/api/logs');
  const [baccarat, log] = JSON.parse(response.data.split('\r\n\r\n')[1]);
  assert.equal(baccarat.text, 'PLAYER: ♥-10, ♣-K (0)\nBANKER: ♠-7, ♦-A (8)');
  assert.equal(log.text, '플레이어: H-7\n플레이어 패: ♥-10, ♠-7 (17)\n딜러 추가 카드: ♣-2');
  assert.equal(log.publicText, '딜러 패: ♦-Q, Hidden');
  assert.equal(tables['로그'][1][2], original);
});

test('a hosted practice hand follows the latest turn across two running servers', async () => {
  const { sheets, tables } = hostedFixture();
  tables['설정'].push(['gameResultsEnabled', false]);
  const store = new Map();
  const practiceStore = {
    async get(ns, key) { return structuredClone(store.get(ns + key)); },
    async set(ns, key, session) { store.set(ns + key, structuredClone(session)); },
    async delete(ns, key) { store.delete(ns + key); }
  };
  const server = () => createApiApp({ sheets, practiceStore }).app;
  const [first, second] = [server(), server()];
  const body = { playerId: 1, action: 'stand' };
  const session = { playerId: 1, color: 'red', bet: 1, recordResults: false,
    side: 'PLAYER', shoe: ['4D-9'], playerCards: ['2H-6', '8C-10'], bankerCards: ['6S-7', '3H-10'],
    logGroupId: 'test-practice', payout: 1.2 };
  await practiceStore.set('web:baccarat', '1', session);
  const restored = await request(first, '/baccarat/current', { method: 'POST', body });
  assert.equal(restored.status, 200);
  const { state } = JSON.parse(restored.data.split('\r\n\r\n')[1]);
  assert.equal(state.recorded, false);
  assert.deepEqual(state.playerCards, ['♥-6', '♣-10']);
  assert.deepEqual(state.bankerCards, ['♠-7', '♥-10']);
  const start = { playerId: 1, amount: 1, color: 'red', side: 'PLAYER', expectedRecorded: false };
  const duplicate = await request(first, '/baccarat/start', { method: 'POST', body: start });
  assert.equal(duplicate.status, 409);
  const finish = await request(second, '/baccarat/action', { method: 'POST', body: { ...body, turnId: state.turnId } });
  assert.equal(finish.status, 200);
  assert.equal(store.size, 0);
  // The first instance must see the deletion, even when Sheets has no session tab yet.
  assert.equal((await request(first, '/baccarat/start', { method: 'POST', body: start })).status, 200);
  assert.equal(tables['플레이어'][1][3], 20);
  assert.equal(tables['로그'].length, 1);
});

test('a PvP action retry cannot play the other seat or draw twice', async () => {
  for (const game of ['blackjack', 'baccarat']) {
    const { app, post, tables } = hostedFixture();
    const start = await post(`/api/pvp-${game}/start`, {
      playerId: 1, opponentId: 2, color: 'red', amount: 2
    });
    for (const card of [...start.state.playerOneCards, ...start.state.playerTwoCards]) {
      assert.match(card, /^[♥♣♦♠]-(10|[2-9AJQK])$/);
    }
    const body = { sessionId: start.state.id, action: 'stand', turnId: start.state.turnId };
    const next = await post('/api/pvp/action', body);
    assert.equal(next.state.turn, 'playerTwo');
    const snapshot = structuredClone(tables);
    const retry = await request(app, '/api/pvp/action', { method: 'POST', body });
    assert.equal(retry.status, 409);
    const current = JSON.parse(retry.data.split('\r\n\r\n')[1]).state;
    assert.equal(current.turnId, next.state.turnId);
    assert.notEqual(current.turnId, body.turnId);
    assert.deepEqual(tables, snapshot);
    const finish = await post('/api/pvp/action', { ...body, turnId: current.turnId });
    assert.equal(finish.state.done, true);
  }
});

test('the same seat cannot draw a second card by retrying an earlier hit', async () => {
  const { app, post, tables } = hostedFixture();
  tables['PVP세션'].push(['hit-test', 'pvpblackjack', 1, 2, 'red', 2,
    '["D-2","S-2"]', '[]', '["H-3","C-4"]', '["H-8","C-7"]', '', '', 'playerOne', 'false']);
  const body = { sessionId: 'hit-test', action: 'hit', turnId: 'hit-test:playerOne:2:2' };
  const drawn = await post('/api/pvp/action', body);
  assert.equal(drawn.state.turn, 'playerOne');
  assert.deepEqual(drawn.state.playerOneCards.slice(0, 2), ['♥-3', '♣-4']);
  assert.match(drawn.state.playerOneCards[2], /^[♦♠]-2$/);
  assert.equal(drawn.state.playerOneValue, 9);
  assert.match(drawn.logs[0].publicText, /상대 패: ♥-8, HIDDEN/);
  const snapshot = structuredClone(tables);
  const retry = await request(app, '/api/pvp/action', { method: 'POST', body });
  assert.equal(retry.status, 409);
  assert.deepEqual(tables, snapshot);
});

test('a retried Russian roulette round cannot eliminate another player', async () => {
  const { app, post, tables } = hostedFixture();
  await post('/api/settings/game-results', { enabled: false });
  const { state } = await post('/api/russian-roulette/start', {
    participantIds: [1, 2, 3], amount: 3, color: 'red'
  });
  const body = { sessionId: state.id, expectedRound: state.round };
  const url = '/api/russian-roulette/trigger';
  const first = await post(url, body);
  const retry = await request(app, url, { method: 'POST', body });
  assert.equal(retry.status, 409);
  const current = JSON.parse(retry.data.split('\r\n\r\n')[1]).state;
  assert.deepEqual(current.activePlayers, first.state.activePlayers);
  assert.equal(current.round, 2);
  const final = await post(url, { ...body, expectedRound: current.round });
  assert.equal(final.state.done, true);
  assert.equal(tables['로그'].length, 1);
});

test('prepaid games keep the pot if a missing player row is later restored', async () => {
  for (const game of ['formula-high-low', 'russian-roulette']) {
    const { app, tables, post, sheets } = hostedFixture();
    const { state } = await post(`/api/${game}/start`, { participantIds: [1, 2], amount: 5, color: 'red' });
    const formula = game === 'formula-high-low';
    const url = `/api/${game}/${formula ? 'resolve' : 'trigger'}`;
    const body = { sessionId: state.id };
    if (formula) body.submissions = state.participants.map(p => ({ playerId: p.id, formula: p.numbers.join('+') }));
    const rows = tables['플레이어'];
    const temp = rows[2];
    assert.deepEqual([rows[1][3], temp[3]], [15, 15]);
    const reopened = createHostedApi({ env, sheets, lock: (_id, operation) => operation() });
    const retry = await request(reopened, `/api/${game}/start`, {
      method: 'POST', body: { participantIds: [2, 1], amount: 5, color: 'red' }
    });
    assert.equal(retry.status, 409);
    const response = await request(reopened, `/api/${game}/current`, {
      method: 'POST', body: { participantIds: [2, 1] }
    });
    assert.equal(response.status, 200);
    const restored = JSON.parse(response.data.split('\r\n\r\n')[1]);
    assert.equal(restored.state.id, state.id);
    assert.equal(restored.state.pot, 10);
    assert.equal(tables['로그'].length, 2);
    rows[2] = [];
    const snapshot = structuredClone(tables);
    const paused = await request(app, url, { method: 'POST', body });
    assert.equal(paused.status, 409);
    assert.deepEqual(tables, snapshot);
    rows[2] = temp;
    await post(url, body);
    assert.equal(rows[1][3] + rows[2][3], 40);
    assert.equal(tables['로그'].length, 3);
    const ended = await request(reopened, `/api/${game}/current`, {
      method: 'POST', body: { participantIds: [1, 2] }
    });
    assert.equal(ended.status, 404);
  }
});

test('a stale recording switch cannot turn a multiplayer practice request into a saved game', async () => {
  const { app, tables, atomicBatches } = hostedFixture();
  const before = structuredClone(tables);
  for (const [route, fields] of [
    ['pvp-blackjack/start', { playerId: 1, opponentId: 2 }],
    ['pvp-baccarat/start', { playerId: 1, opponentId: 2 }],
    ['formula-high-low/start', { participantIds: [1, 2] }],
    ['russian-roulette/start', { participantIds: [1, 2] }],
    ['group-blackjack/settle', { requestId: 'stale-mode-request', results: [
      { playerId: 1, outcome: 'win' }, { playerId: 2, outcome: 'loss' }
    ] }]
  ]) {
    const body = { color: 'red', amount: 2, expectedRecorded: false, ...fields };
    const result = await request(app, '/api/' + route, { method: 'POST', body });
    assert.equal(result.status, 409, route);
    assert.match(result.data, /저장 설정/);
  }
  assert.equal(atomicBatches.length, 0);
  assert.deepEqual(tables, before);
});

test('the hosted API settles PvP and manual six-player blackjack atomically', async () => {
  const { app, post, tables, sheets, sheetIds, atomicBatches, reads, failNextBatch } = hostedFixture();

  const defaultGameResults = await request(app, '/api/settings/game-results');
  assert.equal(defaultGameResults.status, 200);
  assert.equal(JSON.parse(defaultGameResults.data.split('\r\n\r\n')[1]).enabled, true);
  const invalidGameResults = await request(app, '/api/settings/game-results', {
    method: 'POST', body: { enabled: 'false' }
  });
  assert.equal(invalidGameResults.status, 400);
  assert.equal((await post('/api/settings/game-results', { enabled: false })).enabled, false);
  const gameTables = () => Object.fromEntries(
    Object.entries(tables).filter(([title]) => title !== '설정')
  );
  const unrecordedTables = structuredClone(gameTables());
  const unrecordedBatchCount = atomicBatches.length;

  const unrecordedRoulette = await post('/api/game', {
    playerId: 1,
    gameType: 'roulette',
    color: 'red',
    amount: 5,
    extra: { pick: 'number', detail: '17' }
  });
  assert.ok(unrecordedRoulette.result === '00' || Number.isInteger(unrecordedRoulette.result),
    'an unrecorded one-shot game must still calculate and return its result');
  assert.equal(unrecordedRoulette.state?.recorded ?? unrecordedRoulette.recorded, false);

  const unrecordedGroup = await post('/api/group-blackjack/settle', {
    requestId: 'manual-unrecorded-0001',
    color: 'red',
    amount: 5,
    results: [
      { playerId: 1, outcome: 'win' },
      { playerId: 2, outcome: 'loss' }
    ]
  });
  assert.equal(unrecordedGroup.state.done, true);
  assert.equal(unrecordedGroup.state.result, '승리 1명 · 패배 1명');
  assert.equal(unrecordedGroup.state.recorded ?? unrecordedGroup.recorded, false);

  let unrecordedBlackjack = await post('/api/blackjack/start', {
    playerId: 1,
    color: 'red',
    amount: 5
  });
  assert.equal(unrecordedBlackjack.state.recorded ?? unrecordedBlackjack.recorded, false);
  if (!unrecordedBlackjack.state.done) {
    unrecordedBlackjack = await post('/api/blackjack/action', {
      playerId: 1,
      action: 'stand'
    });
  }
  assert.equal(unrecordedBlackjack.state.done, true);
  assert.match(unrecordedBlackjack.state.result, /승리|패배|무승부/);

  let unrecordedBaccarat = await post('/api/baccarat/start', {
    playerId: 2,
    color: 'red',
    amount: 5,
    side: 'PLAYER'
  });
  assert.equal(unrecordedBaccarat.state.recorded ?? unrecordedBaccarat.recorded, false);
  if (!unrecordedBaccarat.state.done) {
    unrecordedBaccarat = await post('/api/baccarat/action', {
      playerId: 2,
      action: 'stand'
    });
  }
  assert.equal(unrecordedBaccarat.state.done, true);
  assert.match(unrecordedBaccarat.state.outcome, /PLAYER|BANKER|TIE/);

  const unrecordedRouletteStart = await post('/api/russian-roulette/start', {
    participantCount: 2,
    participantIds: [1, 2],
    color: 'red',
    amount: 5
  });
  assert.equal(unrecordedRouletteStart.state.recorded ?? unrecordedRouletteStart.recorded, false);
  const unrecordedRouletteFinish = await post('/api/russian-roulette/trigger', {
    sessionId: unrecordedRouletteStart.state.id
  });
  assert.equal(unrecordedRouletteFinish.state.done, true);
  assert.equal(unrecordedRouletteFinish.state.recorded ?? unrecordedRouletteFinish.recorded, false);

  const unrecordedFormula = await post('/api/formula-high-low/start', {
    participantIds: [1, 2],
    color: 'red',
    amount: 0,
    roundNumber: 1
  });
  assert.equal(unrecordedFormula.state.stage, 'input');
  assert.equal(unrecordedFormula.state.recorded ?? unrecordedFormula.recorded, false);
  const { id: sessionId, participants, target } = unrecordedFormula.state;
  const resolved = await post('/api/formula-high-low/resolve', {
    sessionId,
    submissions: participants.map(({ id, numbers }) => ({ playerId: id, formula: numbers.join(' + ') }))
  });
  assert.equal(resolved.state.stage, 'done');
  assert.equal(resolved.recorded, false);
  const distances = participants.map(({ numbers }) =>
    Math.abs(numbers.reduce((sum, number) => sum + number, 0) - target));
  assert.deepEqual(resolved.state.participants.map(p => p.evaluation.distance), distances.map(String));
  assert.deepEqual(resolved.winnerIds, participants
    .filter((_, index) => distances[index] === Math.min(...distances))
    .map(p => p.id));

  const unrecordedPvp = await post('/api/pvp-blackjack/start', {
    playerId: 1,
    opponentId: 2,
    color: 'red',
    amount: 5
  });
  assert.equal(unrecordedPvp.state.turn, 'playerOne');
  assert.equal(unrecordedPvp.state.recorded ?? unrecordedPvp.recorded, false);

  // A multi-request game keeps the mode selected at start, even if the global
  // setting changes before the result is known.
  assert.equal((await post('/api/settings/game-results', { enabled: true })).enabled, true);
  const unrecordedPvpNext = await post('/api/pvp/action', {
    sessionId: unrecordedPvp.state.id,
    action: 'stand'
  });
  assert.equal(unrecordedPvpNext.state.turn, 'playerTwo');
  const unrecordedPvpFinished = await post('/api/pvp/action', {
    sessionId: unrecordedPvp.state.id,
    action: 'stand'
  });
  assert.equal(unrecordedPvpFinished.state.done, true);
  assert.equal(unrecordedPvpFinished.state.recorded ?? unrecordedPvpFinished.recorded, false);

  assert.deepEqual(gameTables(), unrecordedTables,
    'unrecorded games must not change balances, limits, logs, or session sheets');
  assert.equal(atomicBatches.length, unrecordedBatchCount,
    'unrecorded games must not create a Sheets settlement batch');

  for (const [game, amount] of [['blackjack', 0], ['baccarat', 5]]) {
    const opened = await post(`/api/pvp-${game}/start`, { playerId: 1, opponentId: 2, color: 'red', amount });
    assert.equal(opened.state.turn, 'playerOne');
    if (game === 'blackjack') {
      assert.equal((await post('/api/settings/game-results', { enabled: false })).enabled, false);
    }
    const next = await post('/api/pvp/action', { sessionId: opened.state.id, action: 'stand' });
    assert.equal(next.state.turn, 'playerTwo');
    const finished = await post('/api/pvp/action', { sessionId: opened.state.id, action: 'stand' });
    assert.equal(finished.state.done, true);
    assert.equal(finished.state.recorded ?? finished.recorded, true,
      'a game that started recorded must stay recorded after the global setting changes');
    if (game === 'blackjack') {
      assert.equal((await post('/api/settings/game-results', { enabled: true })).enabled, true);
    }
    assert.equal(tables['플레이어'][1][3] + tables['플레이어'][2][3], 40);
    if (!amount) assert.deepEqual(tables['플레이어'].slice(1, 3).map(row => row[3]), [20, 20]);
  }
  assert.equal(atomicBatches.length, 6);

  const firstPlayersResponse = await request(app, '/api/players');
  assert.equal(firstPlayersResponse.status, 200);
  const firstPlayers = JSON.parse(firstPlayersResponse.data.split('\r\n\r\n')[1]);
  assert.equal(firstPlayers.find((player) => player.id === 6).name, 'F');
  tables['플레이어'][6][1] = 'F updated externally';
  const readsBeforeSecondPlayers = reads();
  const secondPlayersResponse = await request(app, '/api/players');
  assert.equal(secondPlayersResponse.status, 200);
  assert(reads() - readsBeforeSecondPlayers <= 1,
    `warm players request used ${reads() - readsBeforeSecondPlayers} Sheets reads`);
  const secondPlayers = JSON.parse(secondPlayersResponse.data.split('\r\n\r\n')[1]);
  assert.equal(secondPlayers.find((player) => player.id === 6).name, 'F updated externally');
  tables['플레이어'][6][1] = 'F';

  const firstLogsResponse = await request(app, '/api/logs?limit=100');
  assert.equal(firstLogsResponse.status, 200);
  const readsBeforeCachedLogs = reads();
  const secondLogsResponse = await request(app, '/api/logs?limit=100');
  assert.equal(secondLogsResponse.status, 200);
  assert.equal(reads() - readsBeforeCachedLogs, 0);

  const tooFew = await request(app, '/api/group-blackjack/settle', {
    method: 'POST', body: {
      requestId: 'manual-too-few-0001', color: 'red', amount: 5,
      results: [{ playerId: 1, outcome: 'win' }]
    }
  });
  assert.equal(tooFew.status, 400);
  const tooMany = await request(app, '/api/group-blackjack/settle', {
    method: 'POST', body: {
      requestId: 'manual-too-many-0001', color: 'red', amount: 5,
      results: [1, 2, 3, 4, 5, 6, 7].map(playerId => ({ playerId, outcome: 'loss' }))
    }
  });
  assert.equal(tooMany.status, 400);
  const duplicates = await request(app, '/api/group-blackjack/settle', {
    method: 'POST', body: {
      requestId: 'manual-duplicate-0001', color: 'red', amount: 5,
      results: [{ playerId: 1, outcome: 'win' }, { playerId: 1, outcome: 'loss' }]
    }
  });
  assert.equal(duplicates.status, 400);
  const invalidOutcome = await request(app, '/api/group-blackjack/settle', {
    method: 'POST', body: {
      requestId: 'manual-outcome-00001', color: 'red', amount: 5,
      results: [{ playerId: 1, outcome: 'invalid' }, { playerId: 2, outcome: 'loss' }]
    }
  });
  assert.equal(invalidOutcome.status, 400);

  const balancesBeforeGroup = tables['플레이어'].slice(1).map(row => row[3]);
  const limitsBeforeGroup = tables['플레이어'].slice(1).map(row => row[11]);
  const manualResults = [1, 2, 3, 4, 5, 6]
    .map((playerId, index) => ({ playerId, outcome: index === 0 ? 'win' : 'loss' }));
  const readsBeforeGroupSettlement = reads();
  const settled = await post('/api/group-blackjack/settle', {
    requestId: 'manual-settlement-0001',
    results: manualResults,
    color: 'red',
    amount: 5
  });
  assert(reads() - readsBeforeGroupSettlement <= 4,
    `group settlement used ${reads() - readsBeforeGroupSettlement} Sheets reads`);
  assert.equal(settled.state.done, true);
  assert.equal(settled.state.result, '승리 1명 · 패배 5명');
  assert.deepEqual(settled.state.participants.map(participant => participant.result),
    ['승리', '패배', '패배', '패배', '패배', '패배']);
  assert.match(settled.log, /단체 블랙잭 수동 정산/);
  assert.deepEqual(
    tables['플레이어'].slice(1).map((row, index) => row[3] - balancesBeforeGroup[index]),
    [6, -5, -5, -5, -5, -5]
  );
  assert.deepEqual(tables['플레이어'].slice(1).map(row => row[11]), limitsBeforeGroup,
    'manual group blackjack must not consume blackjack limits');
  assert.equal(atomicBatches.length, 7);

  const balancesAfterGroup = tables['플레이어'].slice(1).map(row => row[3]);
  const duplicateSettlement = await request(app, '/api/group-blackjack/settle', {
    method: 'POST',
    body: {
      requestId: 'manual-settlement-0001',
      results: manualResults,
      color: 'red',
      amount: 5
    }
  });
  assert.equal(duplicateSettlement.status, 409);
  assert.deepEqual(tables['플레이어'].slice(1).map(row => row[3]), balancesAfterGroup);
  assert.equal(atomicBatches.length, 7);

  assert.equal((await request(app, '/api/group-blackjack/current')).status, 404);
  assert.equal((await request(app, '/api/group-blackjack/start', {
    method: 'POST', body: {}
  })).status, 404);
  assert.equal((await request(app, '/api/group-blackjack/action', {
    method: 'POST', body: {}
  })).status, 404);

  assert.equal(atomicBatches.length, 7);
  assert(atomicBatches.every((requests) => requests.length >= 2));
  assert(atomicBatches.every((requests) => requests.some((request) => request.appendCells?.sheetId === sheetIds.get('로그'))));
  const clearedSessions = atomicBatches.flat().filter((request) =>
    request.updateCells?.start.sheetId === sheetIds.get('PVP세션')
    && request.updateCells.rows[0].values.every((cell) => !Object.hasOwn(cell, 'userEnteredValue')));
  assert.equal(clearedSessions.length, 2);

  const beforeRejectedSettlement = structuredClone(tables);
  failNextBatch();
  const originalConsoleError = console.error;
  console.error = () => {};
  let rejected;
  try {
    rejected = await request(app, '/api/group-blackjack/settle', {
      method: 'POST',
      body: {
        requestId: 'manual-settlement-0002',
        results: [
          { playerId: 1, outcome: 'loss' },
          { playerId: 2, outcome: 'win' }
        ],
        color: 'red',
        amount: 1
      }
    });
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(rejected.status, 500);
  assert.deepEqual(tables, beforeRejectedSettlement,
    'a rejected batch must not partially update players or logs');
  assert.equal(atomicBatches.length, 7);

  const balancesBeforeRetry = tables['플레이어'].slice(1, 3).map(row => row[3]);
  const limitsBeforeRetry = tables['플레이어'].slice(1, 3).map(row => row[11]);
  const retried = await post('/api/group-blackjack/settle', {
    requestId: 'manual-settlement-0002',
    results: [
      { playerId: 1, outcome: 'loss' },
      { playerId: 2, outcome: 'win' }
    ],
    color: 'red',
    amount: 1
  });
  assert.equal(retried.state.result, '승리 1명 · 패배 1명');
  assert.deepEqual(
    tables['플레이어'].slice(1, 3).map((row, index) => row[3] - balancesBeforeRetry[index]),
    [-1, 1]
  );
  assert.deepEqual(tables['플레이어'].slice(1, 3).map(row => row[11]), limitsBeforeRetry,
    'retrying a manual group settlement must not consume blackjack limits');
  assert.equal(atomicBatches.length, 8);

  const hand = tables['블랙잭세션'];
  const balance = tables['플레이어'][1][3];
  const hit = await post('/api/blackjack/action', { playerId: '1', action: 'hit' });
  assert.equal(hit.state.done, false);
  assert.equal(JSON.parse(hand[3][4]).at(-1), 'D-2');
  assert.equal(tables['플레이어'][1][3], balance);
  const stand = await post('/api/blackjack/action', { playerId: 1, action: 'stand' });
  assert.equal(stand.state.result, '승리');
  assert.equal(tables['플레이어'][1][3], balance + 1);
  assert.deepEqual(hand[1], [2, 'red', 1]);
  assert.deepEqual(hand[3], Array(13).fill(''));
  const replay = await request(app, '/api/blackjack/action', {
    method: 'POST', body: { playerId: 1, action: 'stand' }
  });
  assert.equal(replay.status, 400);
  assert.equal(tables['플레이어'][1][3], balance + 1);

  tables['PVP세션'].push(['orphan', 'blackjack', 1, 999]);
  const orphan = await request(app, '/api/pvp/action', {
    method: 'POST', body: { sessionId: 'orphan', action: 'stand' }
  });
  assert.equal(orphan.status, 404);
  assert.deepEqual(tables['PVP세션'].at(-1), []);
  assert.equal(tables['플레이어'][1][3], balance + 1);

  const sheetPlayers = tables['플레이어'];
  sheetPlayers[4][4] = 7;
  const beforeMixed = structuredClone(tables);
  const mixed = {
    requestId: 'manual-mixed-bets-0001',
    results: [
      { playerId: 4, outcome: 'win', color: 'blue', amount: 5 },
      { playerId: 3, outcome: 'loss', color: 'red', amount: 2 },
      { playerId: 5, outcome: 'draw', color: 'red', amount: 3 }
    ]
  };
  for (const invalid of [{ color: 'purple' }, { amount: -1 }, { amount: 1.5 }, { color: 'blue' }]) {
    const body = structuredClone(mixed);
    Object.assign(body.results[1], invalid);
    const response = await request(app, '/api/group-blackjack/settle', { method: 'POST', body });
    assert.equal(response.status, 400);
    assert.deepEqual(tables, beforeMixed);
  }
  const mixedSettlement = await post('/api/group-blackjack/settle', mixed);
  assert.deepEqual(mixedSettlement.state.participants.map(p => [p.id, p.color, p.bet]),
    [[4, 'blue', 5], [3, 'red', 2], [5, 'red', 3]]);
  assert.equal(mixedSettlement.state.result, '승리 1명 · 패배 1명 · 무승부 1명');
  assert.equal(mixedSettlement.state.participants[2].delta, 0);
  assert.deepEqual(tables['플레이어'][5], beforeMixed['플레이어'][5]);
  assert.match(mixedSettlement.log, /E: Red 3개 베팅 \/ 무승부 \/ Red 0$/m);
  assert.match(mixedSettlement.log, /D: Blue 5개 베팅 \/ 승리 \/ Blue \+6$/m);
  assert.match(mixedSettlement.log, /C: Red 2개 베팅 \/ 패배 \/ Red -2$/m);
  assert.doesNotMatch(mixedSettlement.logs[0].publicText, /현재 잔고/);
  assert.match(mixedSettlement.state.participants[0].resultChipText, /현재 잔고 Blue 13/);

  const previousText = '1. D: Blue 5개 베팅 / 승리 / Blue +6 / 현재 잔고 Blue 13';
  tables['로그'].push([99991, 'groupblackjack', previousText, previousText]);
  tables['로그'].push([99992, 'blackjack', previousText, previousText]);
  const history = await request(app, '/api/logs');
  const logs = JSON.parse(history.data.split('\r\n\r\n')[1]);
  const oldGroup = logs.find(log => log.id === 99991);
  assert.match(oldGroup.text, /Blue \+6$/);
  assert.equal(oldGroup.publicText, oldGroup.text);
  assert.equal(logs.find(log => log.id === 99992).text, previousText);
  assert.deepEqual(tables['플레이어'][4].slice(3, 5), [beforeMixed['플레이어'][4][3], 13]);
  assert.deepEqual(tables['플레이어'][3].slice(3, 5), [beforeMixed['플레이어'][3][3] - 2, 0]);

  const row = tables['플레이어'][6];
  const expected = { recorded: true, balance: row[3], limit: row[8] };
  const roulette = {
    playerId: 6, gameType: 'roulette', color: 'red', amount: 1,
    extra: { pick: 'number', detail: '0, 00' }, requestId: 'roulette-test-001', expected
  };
  const beforeSpin = structuredClone(tables);
  for (const invalid of [
    ...[null, '', ' ', -1, 0.5, '1.9', true, [], {}, '1e3', 2 ** 53].map(amount => ({ amount })),
    { requestId: '' }, { requestId: ['roulette-test-001'] }, { playerId: true }, { playerId: [1] },
    { color: 'purple' }, { extra: null }, { extra: { pick: 'dozen', detail: '1rd' } },
    ...['', '000', '1,', '2,2', [2, 3], '37', '0,1,2,3,4'].map(detail => ({ extra: { pick: 'number', detail } }))
  ]) {
    const response = await request(app, '/api/game', { method: 'POST', body: { ...roulette, ...invalid } });
    assert.equal(response.status, 400);
  }
  for (const stale of [{ balance: row[3] + 1 }, { limit: row[8] + 1 }, { recorded: false }]) {
    const response = await request(app, '/api/game', {
      method: 'POST', body: { ...roulette, expected: { ...expected, ...stale } }
    });
    assert.equal(response.status, 409);
  }
  failNextBatch();
  console.error = () => {};
  try {
    assert.equal((await request(app, '/api/game', { method: 'POST', body: roulette })).status, 500);
  } finally {
    console.error = originalConsoleError;
  }
  assert.deepEqual(tables, beforeSpin);
  const spin = await post('/api/game', roulette);
  assert.equal(spin.win, [0, '00'].includes(spin.result));
  assert.match(spin.log, /세부: 0, 00/);
  assert.equal(spin.resultChipBalance, row[3] + (spin.win ? 20 : -1));
  assert.equal(tables['플레이어'][6][3], spin.resultChipBalance);
  assert.equal(tables['플레이어'][6][8], row[8] - 1);
  assert.equal(tables['로그'].length, beforeSpin['로그'].length + 1);
  assert.equal(tables['로그'].at(-1)[5], 'roulette:' + roulette.requestId);
  assert.equal(tables['로그'].at(-1)[2], spin.log);
  assert.ok(spin.logs[0].publicText.includes('결과: ' + spin.result + '\n'));
  const afterSpin = structuredClone(tables);
  const restarted = createHostedApi({ env, sheets, lock: (_id, operation) => operation() });
  for (const instance of [app, restarted]) {
    const retry = await request(instance, '/api/game', { method: 'POST', body: { ...roulette, expected: undefined } });
    assert.equal(retry.status, 409);
    assert.match(retry.data, /이미 정산/);
  }
  assert.deepEqual(tables, afterSpin);
});

test('Postgres lock holds through the operation and releases connections on success and failure', async () => {
  const statements = [];
  const client = new EventEmitter();
  client.query = async (sql, parameters) => { statements.push(parameters ? [sql, parameters] : sql); };
  client.release = () => { statements.push('release'); };
  const lock = createPostgresLock({ pool: { connect: async () => client } });
  const result = await lock('sheet', async () => {
    statements.push('operation');
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.deepEqual(statements.slice(-3), ['operation', 'COMMIT', 'release']);
  const firstKey = statements[2][1][0];
  await assert.rejects(lock('sheet', async () => { throw new Error('Sheets failed'); }), /Sheets failed/);
  assert.equal(statements[8][1][0], firstKey);
  assert.deepEqual(statements.slice(-2), ['ROLLBACK', 'release']);
  assert.equal(client.listenerCount('error'), 0);
});
