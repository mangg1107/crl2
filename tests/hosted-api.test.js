const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');
const { test } = require('node:test');
const { createHostedApi } = require('../lib/hosted-api');
const { createPostgresLock } = require('../lib/postgres-lock');
const { createApiApp } = require('../lib/rlcm');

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

test('the hosted API settles PvP and six-player blackjack from persisted Sheets state', async () => {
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
    'PVP세션': [['id', 'gameType', 'playerOneId', 'playerTwoId', 'color', 'bet', 'deck', 'shoe',
      'playerOneCards', 'playerTwoCards', 'playerOneAction', 'playerTwoAction', 'turn', 'done',
      'winnerKey', 'result', 'updatedAt']],
    '단체블랙잭세션': [['id', 'participantIds', 'participantStates', 'color', 'bet', 'payout',
      'deck', 'dealerCards', 'dealerDraws', 'turnIndex', 'done', 'result', 'logGroupId', 'updatedAt']]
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
  for (const [game, amount] of [['blackjack', 0], ['baccarat', 5]]) {
    const opened = await post(`/api/pvp-${game}/start`, { playerId: 1, opponentId: 2, color: 'red', amount });
    assert.equal(opened.state.turn, 'playerOne');
    const next = await post('/api/pvp/action', { sessionId: opened.state.id, action: 'stand' });
    assert.equal(next.state.turn, 'playerTwo');
    const finished = await post('/api/pvp/action', { sessionId: opened.state.id, action: 'stand' });
    assert.equal(finished.state.done, true);
    assert.equal(tables['플레이어'][1][3] + tables['플레이어'][2][3], 40);
    if (!amount) assert.deepEqual(tables['플레이어'].slice(1, 3).map(row => row[3]), [20, 20]);
  }
  assert.equal(atomicBatches.length, 6);

  const firstPlayersResponse = await request(app, '/api/players');
  assert.equal(firstPlayersResponse.status, 200);
  const firstPlayers = JSON.parse(firstPlayersResponse.data.split('\r\n\r\n')[1]);
  assert.equal(firstPlayers.find((player) => player.id === 6).name, 'F');
  tables['플레이어'][6][1] = 'F updated externally';
  const readsBeforeSecondPlayers = readRequests;
  const secondPlayersResponse = await request(app, '/api/players');
  assert.equal(secondPlayersResponse.status, 200);
  assert(readRequests - readsBeforeSecondPlayers <= 1,
    `warm players request used ${readRequests - readsBeforeSecondPlayers} Sheets reads`);
  const secondPlayers = JSON.parse(secondPlayersResponse.data.split('\r\n\r\n')[1]);
  assert.equal(secondPlayers.find((player) => player.id === 6).name, 'F updated externally');
  tables['플레이어'][6][1] = 'F';

  const firstLogsResponse = await request(app, '/api/logs?limit=100');
  assert.equal(firstLogsResponse.status, 200);
  const readsBeforeCachedLogs = readRequests;
  const secondLogsResponse = await request(app, '/api/logs?limit=100');
  assert.equal(secondLogsResponse.status, 200);
  assert.equal(readRequests - readsBeforeCachedLogs, 0);

  const tooFew = await request(app, '/api/group-blackjack/start', {
    method: 'POST', body: { participantIds: [1], color: 'red', amount: 5 }
  });
  assert.equal(tooFew.status, 400);
  const tooMany = await request(app, '/api/group-blackjack/start', {
    method: 'POST', body: { participantIds: [1, 2, 3, 4, 5, 6, 7], color: 'red', amount: 5 }
  });
  assert.equal(tooMany.status, 400);
  const duplicates = await request(app, '/api/group-blackjack/start', {
    method: 'POST', body: { participantIds: [1, 1], color: 'red', amount: 5 }
  });
  assert.equal(duplicates.status, 400);

  const balancesBeforeGroup = tables['플레이어'].slice(1).map(row => row[3]);
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const readsBeforeGroupStart = readRequests;
    const opened = await post('/api/group-blackjack/start', {
      participantIds: [1, 2, 3, 4, 5, 6], color: 'red', amount: 5
    });
    assert(readRequests - readsBeforeGroupStart <= 5,
      `group start used ${readRequests - readsBeforeGroupStart} Sheets reads`);
    assert.equal(opened.state.participants.length, 6);
    assert.equal(opened.state.activePlayerId, 1);
    assert.deepEqual(opened.state.dealerCards, ['S-7', 'HIDDEN']);
    assert.equal(opened.state.dealerValue, null);
    assert.match(opened.log, /딜러 패: S-7, HIDDEN/);
    assert.doesNotMatch(opened.log, /H-A/);
    assert.deepEqual(tables['플레이어'].slice(1).map(row => row[11]), [2, 2, 2, 2, 2, 2]);

    const persistedStates = JSON.parse(tables['단체블랙잭세션'][1][2]);
    assert.equal(persistedStates.length, 6);
    assert.deepEqual(persistedStates[0].cards, ['S-A', 'S-8']);

    const readsBeforeCurrent = readRequests;
    const currentResponse = await request(app, '/api/group-blackjack/current');
    assert.equal(currentResponse.status, 200);
    assert(readRequests - readsBeforeCurrent <= 2,
      `group current used ${readRequests - readsBeforeCurrent} Sheets reads`);
    const current = JSON.parse(currentResponse.data.split('\r\n\r\n')[1]);
    assert.equal(current.state.id, opened.state.id);
    assert.deepEqual(current.state.dealerCards, ['S-7', 'HIDDEN']);

    const overlapping = await request(app, '/api/group-blackjack/start', {
      method: 'POST', body: { participantIds: [1, 2], color: 'red', amount: 1 }
    });
    assert.equal(overlapping.status, 409);
    assert.equal(JSON.parse(overlapping.data.split('\r\n\r\n')[1]).state.id, opened.state.id);

    const missingTurnPlayer = await request(app, '/api/group-blackjack/action', {
      method: 'POST', body: { sessionId: opened.state.id, action: 'stand' }
    });
    assert.equal(missingTurnPlayer.status, 400);

    const stale = await request(app, '/api/group-blackjack/action', {
      method: 'POST', body: { sessionId: opened.state.id, playerId: 2, action: 'stand' }
    });
    assert.equal(stale.status, 409);
    assert.equal(atomicBatches.length, 7);

    let state = opened.state;
    for (let playerId = 1; playerId <= 6; playerId += 1) {
      const readsBeforeAction = readRequests;
      const action = await post('/api/group-blackjack/action', {
        sessionId: opened.state.id, playerId, action: playerId === 1 ? 'hit' : 'stand'
      });
      assert(readRequests - readsBeforeAction <= 3,
        `group action used ${readRequests - readsBeforeAction} Sheets reads`);
      state = action.state;
      if (playerId === 1) {
        assert.equal(state.participants[0].value, 21);
        assert.equal(state.participants[0].status, 'stand');
      }
      if (playerId < 6) assert.equal(state.activePlayerId, playerId + 1);
    }
    assert.equal(state.done, true);
    assert.equal(state.dealerValue, 18);
    assert.equal(state.result, '승리 1명 · 무승부 0명 · 패배 5명');
    assert.deepEqual(
      tables['플레이어'].slice(1).map((row, index) => row[3] - balancesBeforeGroup[index]),
      [6, -5, -5, -5, -5, -5]
    );
  } finally {
    Math.random = originalRandom;
  }

  assert.equal(atomicBatches.length, 13);
  assert(atomicBatches.every((requests) => requests.length >= 2));
  assert(atomicBatches.every((requests) => requests.some((request) => request.appendCells?.sheetId === sheetIds.get('로그'))));
  const clearedSessions = atomicBatches.flat().filter((request) =>
    request.updateCells?.start.sheetId === sheetIds.get('PVP세션')
    && request.updateCells.rows[0].values.every((cell) => !Object.hasOwn(cell, 'userEnteredValue')));
  assert.equal(clearedSessions.length, 2);
  const clearedGroupSessions = atomicBatches.flat().filter((request) =>
    request.updateCells?.start.sheetId === sheetIds.get('단체블랙잭세션')
    && request.updateCells.rows[0].values.every((cell) => !Object.hasOwn(cell, 'userEnteredValue')));
  assert.equal(clearedGroupSessions.length, 1);

  const retryRandom = Math.random;
  Math.random = () => 0;
  try {
    const retryOpened = await post('/api/group-blackjack/start', {
      participantIds: [1, 2], color: 'red', amount: 1
    });
    const retryNext = await post('/api/group-blackjack/action', {
      sessionId: retryOpened.state.id, playerId: 1, action: 'hit'
    });
    assert.equal(retryNext.state.activePlayerId, 2);
    assert.equal(retryNext.state.participants[0].status, '');
    assert.equal(atomicBatches.length, 15);
    const retryReturned = await post('/api/group-blackjack/action', {
      sessionId: retryOpened.state.id, playerId: 2, action: 'stand'
    });
    assert.equal(retryReturned.state.activePlayerId, 1);
    assert.equal(atomicBatches.length, 16);

    const beforeRejectedSettlement = structuredClone(tables);
    rejectNextBatch = true;
    const originalConsoleError = console.error;
    console.error = () => {};
    let rejected;
    try {
      rejected = await request(app, '/api/group-blackjack/action', {
        method: 'POST',
        body: { sessionId: retryOpened.state.id, playerId: 1, action: 'stand' }
      });
    } finally {
      console.error = originalConsoleError;
    }
    assert.equal(rejected.status, 500);
    assert.deepEqual(tables, beforeRejectedSettlement);
    assert.equal(atomicBatches.length, 16);

    const afterFailure = await request(app, '/api/group-blackjack/current');
    assert.equal(afterFailure.status, 200);
    assert.equal(
      JSON.parse(afterFailure.data.split('\r\n\r\n')[1]).state.activePlayerId,
      1
    );
    const retried = await post('/api/group-blackjack/action', {
      sessionId: retryOpened.state.id, playerId: 1, action: 'stand'
    });
    assert.equal(retried.state.done, true);
  } finally {
    Math.random = retryRandom;
  }
  assert.equal(atomicBatches.length, 17);
  assert.equal(atomicBatches.flat().filter((request) =>
    request.updateCells?.start.sheetId === sheetIds.get('단체블랙잭세션')
    && request.updateCells.rows[0].values.every((cell) => !Object.hasOwn(cell, 'userEnteredValue'))
  ).length, 2);

  function randomSequenceForCards(cards) {
    const suits = ['S', 'H', 'D', 'C'];
    const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
    const deck = suits.flatMap((suit) => ranks.map((rank) => `${suit}-${rank}`));
    const values = cards.map((card) => {
      const index = deck.indexOf(card);
      assert.notEqual(index, -1);
      const value = (index + 0.1) / deck.length;
      deck.splice(index, 1);
      return value;
    });
    return () => values.length ? values.shift() : 0;
  }

  const naturalBalances = tables['플레이어'].slice(3, 5).map(row => row[3]);
  const naturalRandom = Math.random;
  Math.random = randomSequenceForCards(['S-A', 'S-2', 'H-A', 'S-K', 'S-3', 'H-K']);
  try {
    const natural = await post('/api/group-blackjack/start', {
      participantIds: [3, 4], color: 'red', amount: 1
    });
    assert.equal(natural.state.done, true);
    assert.equal(natural.state.result, '승리 0명 · 무승부 1명 · 패배 1명');
    assert.deepEqual(natural.state.dealerCards, ['H-A', 'H-K']);
    assert.deepEqual(natural.state.participants.map(player => player.result), ['무승부', '패배']);
    assert.deepEqual(
      tables['플레이어'].slice(3, 5).map((row, index) => row[3] - naturalBalances[index]),
      [0, -1]
    );
  } finally {
    Math.random = naturalRandom;
  }
  assert.equal(atomicBatches.length, 18);
  assert.equal(atomicBatches[17].some((request) =>
    request.updateCells?.start.sheetId === sheetIds.get('단체블랙잭세션')
    || request.appendCells?.sheetId === sheetIds.get('단체블랙잭세션')
  ), false);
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
