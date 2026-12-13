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
    async get({ range, valueRenderOption }) {
      if (range === "'플레이어'!N1:N2") {
        assert.equal(valueRenderOption, 'FORMULA');
        return { data: { values: [[tables['플레이어'][0][13]], [values.anchor]] } };
      }
      if (range === "'조사 기록'!A1:J1") return { data: { values: [tables['조사 기록'][0]] } };
      if (range === "'조사 기록'!A:J") return { data: { values: tables['조사 기록'] } };
      throw new Error(`unexpected range ${range}`);
    },
    anchor: '=MAP(...)',
    async batchGet({ ranges, valueRenderOption }) {
      assert.deepEqual(ranges, ["'플레이어'!N2", "'설정'!A:B"]);
      assert.equal(valueRenderOption, 'UNFORMATTED_VALUE');
      return { data: { valueRanges: [
        { values: [[tables['플레이어'][1][13]]] }, { values: tables['설정'] }
      ] } };
    },
    async batchUpdate() { assert.fail('must not reset limits or dates'); }
  };
  // Simulate recalculation of N from the current sheet date and nonzero log entries.
  function recalculate(date) {
    tables['설정'][1][1] = date;
    const end = Date.parse(date + 'T15:00:00Z');
    const used = tables['조사 기록'].slice(1).filter(row => {
      const timestamp = Date.parse(row[9]);
      return row[1] === 1 && row[7] !== 0 && timestamp >= end - 86400000 && timestamp < end;
    }).length;
    tables['플레이어'][1][13] = Math.max(0, (date === today ? chance : 3) - used);
  }
  const spreadsheets = {
    values,
    async batchUpdate({ requestBody }) {
      for (const request of requestBody.requests) {
        if (request.updateCells) {
          const { start, rows } = request.updateCells;
          assert.equal(start.columnIndex, 3, 'only the red balance can be written');
          assert.equal(rows[0].values.length, 1);
          const table = tables[titleFor(start.sheetId)];
          rows[0].values.forEach((entry, index) => {
            table[start.rowIndex][start.columnIndex + index] = valueOf(entry);
          });
        } else if (request.appendCells) {
          tables[titleFor(request.appendCells.sheetId)]
            .push(request.appendCells.rows[0].values.map(valueOf));
          recalculate(tables['설정'][1][1]);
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
  return { tables, investigations: restart(), restart, spreadsheets, recalculate,
    setTime(iso) { at = new Date(iso); } };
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

test('Sheets rolls over at midnight even when no worker runs and retries keep their original day', async () => {
  const { tables, investigations, setTime, restart, recalculate } = fixture({ chance: 1 });
  const player = tables['플레이어'][1];
  assert.equal((await investigations.handle(packet(1))).remainingChance, 0);
  assert.equal(tables['조사 기록'][1][9], '2026-12-13T14:59:59.999Z');
  setTime('2026-12-13T15:00:00.000Z');
  recalculate('2026-12-14');
  assert.equal(player[13], 3);
  assert.equal((await investigations.handle(packet(1))).duplicate, true);
  assert.equal(player[13], 3);
  assert.equal((await restart().handle(packet(2))).remainingChance, 2);
  assert.equal(player[13], 2);
  assert.equal(player[3], 7);
});

test('a stale Sheets date pauses settlement until recalculation without overwriting any cells', async () => {
  const { tables, investigations, setTime, recalculate } = fixture({ chance: 0 });
  setTime('2026-12-13T15:00:00Z');
  const before = structuredClone(tables);
  await assert.rejects(investigations.handle(packet(1)), { status: 503 });
  assert.deepEqual(tables, before);
  recalculate('2026-12-14');
  for (const n of [1, 2, 3, 4]) {
    const result = await investigations.handle({ ...packet(n), place: '장소' + n });
    assert.equal(result.remainingChance, Math.max(0, 3 - n));
    assert.equal(result.applied, n <= 3);
  }
  assert.deepEqual([tables['플레이어'][1][3], tables['플레이어'][1][13]], [8, 0]);
});

test('zero delta and insufficient balance consume nothing, actual losses count once', async () => {
  const { tables, investigations } = fixture({ chance: 1 });
  assert.equal((await investigations.handle(packet(1, 0))).remainingChance, 1);
  assert.equal((await investigations.handle(packet(2, -7))).remainingChance, 1);
  assert.equal((await investigations.handle(packet(3, -2))).remainingChance, 0);
  assert.equal(tables['플레이어'][1][3], 3);
  assert.equal(tables['플레이어'][1][13], 0);
});

test('missing formulas or missing and invalid sheet results never grant new attempts', async () => {
  const { tables, investigations, spreadsheets } = fixture();
  spreadsheets.values.anchor = 3;
  await assert.rejects(investigations.handle(packet(1)), /N2/);
  spreadsheets.values.anchor = '=MAP(...)';
  for (const value of ['#REF!', ' ', '', undefined, -1, 1.5, 4]) {
    tables['플레이어'][1][13] = value;
    await assert.rejects(investigations.handle(packet(1)), /조사 횟수/);
  }
  assert.equal(tables['플레이어'][1][3], 5);
  assert.equal(tables['조사 기록'].length, 1);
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
