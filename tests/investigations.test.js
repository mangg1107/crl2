const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createInvestigations } = require('../lib/investigations');


function fixture({ chance = 3 } = {}) {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date());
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
    async batchUpdate() { throw new Error('unexpected values batchUpdate'); }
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
  const investigations = createInvestigations(core, async () => [{ bandName: '참가자', playerId: 1 }]);
  return { tables, investigations };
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
