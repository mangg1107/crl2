const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createInvestigations } = require('../lib/investigations');


function fixture({ chance = 3 } = {}) {
  const today = '2026-12-13';
  let at = new Date('2026-12-13T14:59:59.999Z');
  const tables = {
    '플레이어': [
      ['id', 'name', 'team', 'red', 'blue', 'green', 'yellow', 'white', '', '', '', '', '', 'investigationLimit'],
      [1, 'A', 'A', 5, 0, 0, 0, 0, '', '', '', '', '', chance]
    ],
    '설정': [['key', 'value'], ['lastInvestigationResetDate', today]],
    '조사 기록': [['key', 'playerId', 'bandName', 'place', 'keyword', 'reply',
      'color', 'delta', 'remainingChance', 'createdAt']]
  };
  const ids = new Map([['플레이어', 1], ['설정', 2], ['조사 기록', 3]]);
  const titleFor = id => [...ids].find(([, sheetId]) => sheetId === id)?.[0];
  const valueOf = entry => Object.values(entry.userEnteredValue)[0];
  const values = {
    async get({ range }) {
      if (range === "'플레이어'!A1:N1") return { data: { values: [tables['플레이어'][0]] } };
      if (range === "'설정'!A:B") return { data: { values: tables['설정'] } };
      if (range === "'조사 기록'!A1:J1") return { data: { values: [tables['조사 기록'][0]] } };
      if (range === "'조사 기록'!A:J") return { data: { values: tables['조사 기록'] } };
      if (range === "'플레이어'!A:A") return { data: { values: tables['플레이어'].map(row => [row[0]]) } };
      if (range === "'플레이어'!N2") return { data: { values: [[tables['플레이어'][1][13]]] } };
      throw new Error(`unexpected range ${range}`);
    },
    async update() { throw new Error('unexpected update'); },
    async append() { throw new Error('unexpected append'); },
    async batchUpdate({ requestBody }, options) {
      assert.equal(options.retry, false);
      assert.equal(requestBody.valueInputOption, 'RAW');
      for (const { range, values } of requestBody.data) {
        if (range.startsWith("'플레이어'!N2:N")) {
          values.forEach(([value], index) => {
            if (value !== null) tables['플레이어'][index + 1][13] = value;
          });
        } else {
          const match = /^'설정'!A(\d+):B\1$/.exec(range);
          assert.ok(match, range);
          tables['설정'][Number(match[1]) - 1] = values[0];
        }
      }
    }
  };
  const spreadsheets = {
    values,
    async batchUpdate({ requestBody }) {
      for (const request of requestBody.requests) {
        if (request.updateCells) {
          const { start, rows } = request.updateCells;
          const table = tables[titleFor(start.sheetId)];
          rows[0].values.forEach((entry, index) => {
            table[start.rowIndex][start.columnIndex + index] = valueOf(entry);
          });
        } else if (request.appendCells) {
          tables[titleFor(request.appendCells.sheetId)]
            .push(request.appendCells.rows[0].values.map(valueOf));
        }
      }
    }
  };
  const core = {
    sheets: { spreadsheets }, spreadsheetId: 'sheet', colors: ['red', 'blue', 'green', 'yellow', 'white'],
    async getSheetIds() { return new Map(ids); },
    async loadPlayer() {
      const row = tables['플레이어'][1];
      return { id: row[0], red: row[3], blue: row[4], green: row[5], yellow: row[6], white: row[7], _rowNumber: 2 };
    },
    invalidateSheetIdsCache() {}, invalidatePlayersCache() {}
  };
  const restart = () => createInvestigations(core, async () => [{ bandName: '참가자', playerId: 1 }], () => at);
  return { tables, investigations: restart(), restart, spreadsheets, setTime(iso) { at = new Date(iso); } };
}


test('investigation applies chip and consumes one daily chance only once', async () => {
  const { tables, investigations } = fixture();
  const packet = { key: 'a'.repeat(64), author: '참가자', place: '숲', keyword: '사과',
    reply: '발견했다', color: 'red', delta: 1 };
  const first = await investigations.handle(packet);
  assert.deepEqual(first, { reply: '발견했다', applied: true, duplicate: false, remainingChance: 2 });
  assert.equal(tables['플레이어'][1][3], 6);
  assert.equal(tables['플레이어'][1][13], 2);
  const duplicate = await investigations.handle(packet);
  assert.equal(duplicate.duplicate, true);
  assert.equal(tables['플레이어'][1][3], 6);
  assert.equal(tables['조사 기록'].length, 2);
});


test('investigation at zero chance changes neither chips nor chance', async () => {
  const { tables, investigations } = fixture({ chance: 0 });
  const result = await investigations.handle({ key: 'b'.repeat(64), author: '참가자', place: '숲',
    keyword: '사과', reply: '발견했다', color: 'red', delta: 1 });
  assert.equal(result.applied, false);
  assert.match(result.reply, /모두 사용/);
  assert.equal(tables['플레이어'][1][3], 5);
  assert.equal(tables['플레이어'][1][13], 0);
});

function packet(n, delta = 1) {
  return { key: n.toString(16).padStart(64, '0'), author: '참가자', place: '숲', keyword: '사과',
    reply: '결과', color: delta ? 'red' : null, delta };
}

test('midnight in Seoul restores all players once, including without any comments', async () => {
  const { tables, investigations, setTime, restart } = fixture({ chance: 1 });
  const player = tables['플레이어'][1];
  player[12] = 9;
  tables['플레이어'].push([], [2, 'B', 'A', 7]);
  assert.equal((await investigations.handle(packet(1))).remainingChance, 0);
  assert.equal((await investigations.ensureDailyReset()).reset, false);
  setTime('2026-12-13T15:00:00.000Z');
  assert.deepEqual(await investigations.ensureDailyReset(), { reset: true, date: '2026-12-14' });
  assert.equal(player[13], 3);
  assert.equal(player[12], 9);
  assert.deepEqual(tables['플레이어'][2], []);
  assert.equal(tables['플레이어'][3][13], 3);
  assert.equal(tables['설정'][1][1], '2026-12-14');
  assert.equal((await investigations.handle(packet(1))).duplicate, true);
  assert.equal(player[13], 3);
  assert.equal((await investigations.handle(packet(2))).remainingChance, 2);
  assert.equal((await restart().ensureDailyReset()).reset, false);
  assert.equal(player[13], 2);
  assert.equal(player[3], 7);
});

test('a late cron cannot refund a new-day settlement, and attempts share the player limit across places', async () => {
  const { tables, investigations, setTime, restart } = fixture({ chance: 0 });
  assert.equal((await investigations.handle(packet(1))).applied, false);
  setTime('2026-12-13T15:00:00Z');
  for (const n of [2, 3, 4, 5]) {
    const result = await investigations.handle({ ...packet(n), place: '장소' + n });
    assert.equal(result.remainingChance, Math.max(0, 4 - n));
    assert.equal(result.applied, n < 5);
  }
  assert.equal((await restart().ensureDailyReset()).reset, false);
  assert.deepEqual([tables['플레이어'][1][3], tables['플레이어'][1][13]], [8, 0]);
});

test('manual N changes are live, and zero delta and insufficient balance consume nothing', async () => {
  const { tables, investigations } = fixture();
  const player = tables['플레이어'][1];
  await investigations.handle(packet(1));
  player[13] = '0';
  assert.equal((await investigations.handle(packet(2))).applied, false);
  player[13] = 1;
  assert.equal((await investigations.handle(packet(3, 0))).remainingChance, 1);
  assert.equal((await investigations.handle(packet(4, -7))).remainingChance, 1);
  assert.equal((await investigations.handle(packet(5, -2))).remainingChance, 0);
  assert.equal(player[3], 4);
  for (const value of ['#REF!', ' ', -1, 1.5]) {
    player[13] = value;
    await assert.rejects(investigations.handle(packet(6)), /조사 횟수/);
  }
  assert.equal(player[3], 4);
  assert.equal(tables['조사 기록'].length, 6);
});

test('initial reset creates its marker once and survives a lost batch response', async () => {
  const { tables, investigations, spreadsheets } = fixture({ chance: 0 });
  tables['설정'][1] = ['lastGameLimitResetDate', '2026-12-10'];
  const update = spreadsheets.values.batchUpdate;
  spreadsheets.values.batchUpdate = async (...args) => {
    await update(...args);
    throw new Error('lost response');
  };
  await assert.rejects(investigations.ensureDailyReset(), /lost response/);
  assert.equal((await investigations.ensureDailyReset()).reset, false);
  assert.deepEqual(tables['설정'].slice(1), [
    ['lastGameLimitResetDate', '2026-12-10'], ['lastInvestigationResetDate', '2026-12-13']
  ]);
  assert.equal(tables['플레이어'][1][13], 3);
});

test('lost settlement response and duplicate request do not spend a second chance', async () => {
  const { tables, investigations, spreadsheets, restart } = fixture();
  const update = spreadsheets.batchUpdate;
  spreadsheets.batchUpdate = async (...args) => {
    await update(...args);
    throw new Error('lost response');
  };
  assert.equal((await investigations.handle(packet(1))).duplicate, true);
  assert.equal((await restart().handle(packet(1))).duplicate, true);
  assert.equal(tables['플레이어'][1][3], 6);
  assert.equal(tables['플레이어'][1][13], 2);
  assert.equal(tables['조사 기록'].length, 2);
});
