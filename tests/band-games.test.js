const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createBandGames } = require('../lib/band-games');
const { createApiApp } = require('../lib/rlcm');
const { payoutChips, rouletteNumbers, settleRoulette } = require('../lib/dealer-rules');

function fixture({ practiceStore, pocket = 17 } = {}) {
  const rows = [];
  const logs = [];
  const markers = new Set();
  const people = [
    { id: 1, name: 'A', red: 20, blue: 10, green: 2, _rowNumber: 2 },
    { id: 2, name: 'B', red: 40, blue: 10, green: 2, _rowNumber: 3 }
  ];
  const payoutRows = [
    ['key', 'payout', 'description'],
    ['roulette.number.1', 40, '룰렛 번호 1개'],
    ['roulette.number.2', 20, '룰렛 번호 2개'],
    ['roulette.number.3', 13, '룰렛 번호 3개'],
    ['roulette.number.4', 9, '룰렛 번호 4개'],
    ['roulette.dozen', 2.2, '룰렛 더즌'],
    ['roulette.column', 2.2, '룰렛 컬럼'],
    ['roulette.outside', 1.2, '룰렛 외부'],
    ['highlow', 1.2, '하이로우'],
    ['baccarat.player', 1.2, '바카라 플레이어'],
    ['baccarat.banker', 1, '바카라 뱅커'],
    ['baccarat.tie', 10, '바카라 타이'],
    ['blackjack', 1.2, '블랙잭'],
    ['redblack', 1.2, '레드블랙']
  ];
  let gameSheet;
  let loseResponse = false;
  let rejectWrite = false;
  let gameResultsEnabled = true;
  const sheets = {
    spreadsheets: {
      async get() {
        const properties = [{ title: '플레이어', sheetId: 1 }, { title: '로그', sheetId: 2 },
          { title: '칩가치', sheetId: 3 }, { title: '게임배율', sheetId: 4 }];
        if (gameSheet !== undefined) properties.push({ title: 'BAND 게임', sheetId: gameSheet });
        return { data: { sheets: properties.map(item => ({ properties: item })) } };
      },
      async batchUpdate({ requestBody }) {
        if (rejectWrite) {
          rejectWrite = false;
          throw new Error('batch rejected');
        }
        for (const request of requestBody.requests) {
          const key = request.addNamedRange?.namedRange.namedRangeId;
          if (key) {
            assert(!markers.has(key), 'a comment must be committed at most once');
            markers.add(key);
          }
          if (request.addSheet) gameSheet = request.addSheet.properties.sheetId;
          if (request.appendCells) {
            const target = request.appendCells.sheetId === gameSheet ? rows : logs;
            target.push(request.appendCells.rows[0].values.map(value => Object.values(value.userEnteredValue)[0]));
          }
          if (request.updateCells) {
            const { start, rows: updates } = request.updateCells;
            const chip = ['red', 'blue', 'green', 'yellow', 'white'][start.columnIndex - 3];
            assert(chip, 'the write targets a chip balance column');
            people[start.rowIndex - 1][chip] = updates[0].values[0].userEnteredValue.numberValue;
          }
        }
        if (loseResponse) {
          loseResponse = false;
          throw new Error('response lost');
        }
      },
      values: {
        async get({ range }) {
          if (range === "'칩가치'!A1:B1") return { data: { values: [['color', 'value']] } };
          if (range === "'칩가치'!A:B") {
            return { data: { values: [['color', 'value'], ['red', 1.5], ['blue', 3], ['green', 5]] } };
          }
          if (range === "'게임배율'!A:C") return { data: { values: structuredClone(payoutRows) } };
          assert.equal(range, "'BAND 게임'!A:H");
          return { data: { values: structuredClone(rows) } };
        }
      }
    }
  };
  const base = createApiApp({ sheets }).bandContext;
  const core = {
    ...base,
    practiceStore,
    async loadPlayer(id) { return people.find(player => player.id === id); },
    async loadGameResultsEnabled() { return gameResultsEnabled; },
    async ensureLogSheetHeader() {},
    createBlackjackDeck() {
      return ['H-7', 'D-Q', 'H-A', 'C-7', 'S-2', 'D-3', 'C-4', 'H-5'];
    },
    drawBlackjackCard(deck) { return deck.shift(); }
  };
  const slot = index => index.toString(16).padStart(64, '0');
  const command = (games, index, author, input) => games.handle({ key: slot(index), author, command: input });
  return { people, logs, gameRows: rows, markers, payoutRows,
    games: createBandGames(core, () => pocket), reopen: () => createBandGames(core, () => 0), command,
    setGameResultsEnabled: (enabled) => { gameResultsEnabled = enabled; },
    loseNextResponse: () => { loseResponse = true; },
    rejectNextWrite: () => { rejectWrite = true; } };
}

test('a stale operator cannot unlink a reassigned BAND name', async () => {
  const { games, reopen } = fixture();
  for (const playerId of [true, [1], '1.0', '1e0', null, '']) {
    await assert.rejects(games.bind({ bandName: '가', playerId }), /참가자/);
  }
  await games.bind({ bandName: '가', playerId: '1' });
  await games.unlink('가', 1);
  await games.bind({ bandName: '가', playerId: 2 });
  await assert.rejects(reopen().unlink('가', 1), { status: 409 });
  assert.deepEqual((await games.list()).map(b => b.playerId), [2]);
});

test('two players can interleave blackjack turns and settle independently after reopening', async () => {
  const { games, reopen, people, command, logs } = fixture();
  await games.bind({ bandName: '가', playerId: 1, color: 'red' });
  await games.bind({ bandName: '나', playerId: 2, color: 'red' });
  await command(games, 2, '가', { action: 'verify' });
  await command(games, 3, '나', { action: 'verify' });
  const first = await command(games, 4, '가', { game: 'blackjack', amount: 10 });
  assert.match(first.reply, /내 패 ♥-7, ♦-Q \(17\)\n딜러 ♥-A, \?/);
  await command(games, 5, '나', { game: 'blackjack', amount: 15 });
  await assert.rejects(games.unlink('나'), /진행 중/);
  assert.deepEqual(people.map(player => player.red), [10, 25]);
  const restored = reopen();
  await command(restored, 6, '나', { action: 'stand' });
  assert.deepEqual((await restored.list()).map(binding => binding.playing), [true, false]);
  assert.deepEqual(await command(restored, 4, '가', { game: 'blackjack', amount: 10 }), first);
  assert.equal(people[0].red, 10);
  await command(restored, 7, '가', { action: 'hit' });
  if ((await restored.list())[0].playing) await command(restored, 8, '가', { action: 'stand' });
  assert.deepEqual((await restored.list()).map(binding => binding.playing), [false, false]);
  assert.equal(logs.length, 2);
  assert.match((await command(restored, 9, '가', { action: 'status' })).reply, /현재 잔고/);
});

test('BAND replays old card replies with suit symbols without replaying the bet', async () => {
  const { games, command, gameRows } = fixture();
  await games.bind({ bandName: '가', playerId: 1 });
  const reply = '블랙잭 · 내 패 H-7, D-Q (17)\n딜러 H-A, C-7 (18)';
  gameRows.push(['1'.padStart(64, '0'), 'command', 1, '가', 'red', JSON.stringify({ lastReply: reply }), reply]);
  const expected = '블랙잭 · 내 패 ♥-7, ♦-Q (17)\n딜러 ♥-A, ♣-7 (18)';
  assert.equal((await command(games, 1, '가', { action: 'stand' })).reply, expected);
  assert.equal((await command(games, 2, '가', { action: 'status' })).reply, expected);
  assert.equal(gameRows.at(-1)[6], reply);
});

test('BAND balance comments return every current chip without writing game state', async () => {
  const { games, people, logs, gameRows, markers, command } = fixture();
  Object.assign(people[0], { yellow: 4, white: 1 });
  await games.bind({ bandName: '가', playerId: 1 });
  await command(games, 1, '가', { game: 'blackjack', amount: 0 });
  people[0].blackjackLimit = 2;
  const before = {
    balances: ['red', 'blue', 'green', 'yellow', 'white'].map(color => people[0][color]),
    limit: people[0].blackjackLimit,
    rows: gameRows.length,
    markers: markers.size,
    logs: logs.length
  };

  const result = await command(games, 2, '가', { action: 'balance' });

  assert.equal(result.reply,
    '잔고 안내\n플레이어: A\n잔고: Red 20 / Blue 10 / Green 2 / Yellow 4 / White 1');
  assert.equal((await games.list())[0].playing, true, 'a balance lookup must not replace an active hand');
  assert.deepEqual(['red', 'blue', 'green', 'yellow', 'white'].map(color => people[0][color]), before.balances);
  assert.equal(people[0].blackjackLimit, before.limit);
  assert.equal(gameRows.length, before.rows);
  assert.equal(markers.size, before.markers);
  assert.equal(logs.length, before.logs);

  const unbound = await command(games, 3, '연결 안 됨', { action: 'balance' });
  assert.match(unbound.reply, /BAND 표시 이름과 RLCM 참가자 연결/);
  assert.equal(gameRows.length, before.rows);
});

test('BAND games still return results without changing Sheets while recording is off', async () => {
  const { games, people, logs, gameRows, markers, command, setGameResultsEnabled } = fixture();
  people[0].blackjackLimit = 3;
  await games.bind({ bandName: '가', playerId: 1 });
  const before = {
    red: people[0].red,
    blackjackLimit: people[0].blackjackLimit,
    rows: gameRows.length,
    markers: markers.size,
    logs: logs.length
  };

  setGameResultsEnabled(false);
  const started = await command(games, 1, '가', { game: 'blackjack', amount: 5 });
  assert.match(started.reply, /딜러 .+, \?/,
    'an unrecorded BAND hand must still deal cards and return its current state');
  assert.doesNotMatch(started.reply, /미반영|Sheets/);
  assert.deepEqual(
    {
      red: people[0].red,
      blackjackLimit: people[0].blackjackLimit,
      rows: gameRows.length,
      markers: markers.size,
      logs: logs.length
    },
    before
  );
  assert.match((await command(games, 2, '가', { action: 'balance' })).reply, /잔고 안내/);

  // The mode is fixed when the hand starts. Enabling recording before stand
  // must not apply an originally unrecorded hand to Sheets.
  setGameResultsEnabled(true);
  const finished = await command(games, 3, '가', { action: 'stand' });
  assert.match(finished.reply, /승리|패배|무승부/,
    'an unrecorded BAND hand must still calculate and reply with its result');
  assert.doesNotMatch(finished.reply, /미반영|Sheets/);
  assert.deepEqual(
    {
      red: people[0].red,
      blackjackLimit: people[0].blackjackLimit,
      rows: gameRows.length,
      markers: markers.size,
      logs: logs.length
    },
    before,
    'an unrecorded BAND hand must never update balances, state rows, markers, or logs'
  );

  const afterFinish = await command(games, 4, '가', { action: 'stand' });
  assert.match(afterFinish.reply, /진행 중인 바카라나 블랙잭이 없/);
});

test('a new roulette spin uses the current setting without changing an open hand’s mode', async () => {
  for (const recordedHand of [false, true]) {
    const { games, people, logs, command, setGameResultsEnabled } = fixture();
    await games.bind({ bandName: '가', playerId: 1 });
    setGameResultsEnabled(recordedHand);
    await command(games, 1, '가', { game: 'blackjack', amount: 5 });
    const before = people[0].red;
    setGameResultsEnabled(!recordedHand);
    const spin = await command(games, 2, '가', { game: 'roulette', amount: 1, numbers: [17] });
    assert.match(spin.reply, /당첨 번호 17/);
    assert.equal(people[0].red, before + (recordedHand ? 0 : 40));
    assert.equal(logs.length, recordedHand ? 0 : 1);
    assert.equal((await games.list())[0].playing, true);
    const blocked = await command(games, 3, '가', { game: 'blackjack', amount: 1 });
    assert.match(blocked.reply, /먼저 마쳐/);
    const finished = await command(games, 4, '가', { action: 'stand' });
    assert.match(finished.reply, /승리|패배|무승부/);
    assert.equal((await games.list())[0].playing, false);
    assert.equal(logs.length, 1);
    assert.equal(logs[0][1], recordedHand ? 'blackjack' : 'roulette');
  }
});

test('BAND unrecorded card state stays consistent across active API instances', async () => {
  const stored = new Map();
  const practiceStore = {
    async get(namespace, key) { return stored.get(`${namespace}:${key}`) ?? null; },
    async setMany(entries) {
      assert.equal(entries.length, 2);
      for (const [namespace, key, value] of entries) stored.set(`${namespace}:${key}`, structuredClone(value));
    },
    async delete(namespace, key) { stored.delete(`${namespace}:${key}`); }
  };
  const setup = fixture({ practiceStore });
  await setup.games.bind({ bandName: '가', playerId: 1 });
  setup.setGameResultsEnabled(false);
  const started = await setup.command(setup.games, 1, '가', { game: 'blackjack', amount: 5 });
  assert.doesNotMatch(started.reply, /미반영|Sheets/);

  setup.setGameResultsEnabled(true);
  const reopened = setup.reopen();
  const finished = await setup.command(reopened, 2, '가', { action: 'stand' });
  assert.match(finished.reply, /승리|패배|무승부/);
  assert.doesNotMatch(finished.reply, /미반영|Sheets/);
  assert.equal(setup.people[0].red, 20);
  assert.equal(setup.logs.length, 0);
  assert.equal((await setup.games.list())[0].playing, false);
  assert.deepEqual(await setup.command(setup.games, 2, '가', { action: 'stand' }), finished);
  const afterFinish = await setup.command(setup.games, 3, '가', { action: 'stand' });
  assert.match(afterFinish.reply, /진행 중인 바카라나 블랙잭이 없/);
  stored.clear();
  const afterExpiry = await setup.command(setup.games, 1, '가', { action: 'balance' });
  assert.match(afterExpiry.reply, /잔고 안내/);
});

test('duplicate roulette after a lost response returns original result and applies coins once', async () => {
  const { games, reopen, people, command, logs, loseNextResponse, rejectNextWrite } = fixture();
  await games.bind({ bandName: '가', playerId: 1, color: 'red' });
  await command(games, 1, '가', { action: 'verify' });
  const bet = { game: 'roulette', amount: 10, numbers: [17], profit: 450 };
  rejectNextWrite();
  await assert.rejects(command(games, 2, '가', bet), /batch rejected/);
  assert.equal(people[0].red, 20);
  assert.equal(logs.length, 0);
  loseNextResponse();
  await assert.rejects(command(games, 2, '가', bet), /response lost/);
  const restored = reopen();
  const duplicate = await command(restored, 2, '가', bet);
  assert.match(duplicate.reply, /당첨 번호 17/);
  assert.equal(people[0].red, 420);
  assert.equal(logs.length, 1);
  const insufficient = await command(games, 3, '가', { game: 'baccarat', amount: 421, side: 'PLAYER' });
  assert.match(insufficient.reply, /보유 칩이 부족/);
});

test('BAND conversion uses current web rates and transfers both balances once after a lost response', async () => {
  const { games, reopen, people, command, logs, loseNextResponse, rejectNextWrite } = fixture();
  await games.bind({ bandName: '가', playerId: 1, color: 'blue' });
  const exchange = { action: 'convert', fromColor: 'red', toColor: 'green', amount: 5 };
  await command(games, 2, '가', { action: 'verify' });
  for (const [index, invalid, error] of [
    [3, { amount: 0 }, /1 이상/],
    [4, { toColor: 'red' }, /같은 색/],
    [5, { amount: 21 }, /보유 칩/],
    [6, { amount: 1 }, /결과가 0/]
  ]) {
    assert.match((await command(games, index, '가', { ...exchange, ...invalid })).reply, error);
  }
  const balances = () => [people[0].red, people[0].green, people[0].blue];
  assert.deepEqual(balances(), [20, 2, 10]);
  rejectNextWrite();
  await assert.rejects(command(games, 7, '가', exchange), /batch rejected/);
  assert.deepEqual(balances(), [20, 2, 10]);
  loseNextResponse();
  await assert.rejects(command(games, 7, '가', exchange), /response lost/);
  const response = await command(reopen(), 7, '가', exchange);
  assert.match(response.reply, /Red 5 → Green 1/);
  assert.deepEqual(balances(), [15, 3, 10]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1], 'convert');
  assert.doesNotMatch(logs[0][3], /잔액/);
});

test('double zero stays separate from zero in bets, replies and replayed BAND results', async () => {
  const { games, command, reopen, people } = fixture({ pocket: '00' });
  await games.bind({ bandName: '가', playerId: 1 });
  const bet = { game: 'roulette', amount: 1, numbers: ['00'] };
  const result = await command(games, 1, '가', bet);
  assert.match(result.reply, /당첨 번호 00/);
  assert.deepEqual(await command(reopen(), 1, '가', bet), result);
  assert.equal(people[0].red, 60);
  assert.deepEqual(rouletteNumbers('number', '0, 00'), [0, '00']);
  assert.equal(settleRoulette(1, [0, '00'], () => '00').delta, 20);
  assert.equal(settleRoulette(1, ['00'], () => 0).delta, -1);
  for (const pick of ['red', 'black', 'even', 'odd', 'high', 'low', 'column', 'dozen', 'number']) {
    assert.equal(settleRoulette(1, rouletteNumbers(pick, pick === 'number' ? '0' : '1'), () => '00').delta, -1);
  }
});

test('roulette draws once and settles every numeric pocket including zero', () => {
  for (let n = 0; n < 37; n++) {
    let draws = 0;
    const spin = settleRoulette(2, [0, 36], () => { draws++; return n; });
    assert.equal(draws, 1);
    assert.equal(spin.result, n);
    assert.equal(spin.delta, n === 0 || n === 36 ? 40 : -2);
  }
  for (const n of [-1, 37, 0.5, NaN]) assert.throws(() => settleRoulette(2, [1], () => n), /결과 범위/);
  for (const bet of [-1, 1.5, Infinity]) assert.throws(() => settleRoulette(bet, [1], () => 2), /정수/);
});

test('roulette accepts up to four distinct numbers and uses exact truncated payouts', () => {
  const numbers = [0, 5, 8, 17];
  for (const [index, payout] of [40, 20, 13, 9].entries()) {
    const selection = rouletteNumbers('number', numbers.slice(0, index + 1).join(', '));
    assert.equal(settleRoulette(1, selection, () => 0).delta, payout);
  }
  assert.equal(settleRoulette(3, rouletteNumbers('dozen', '2'), () => 13).delta, 6);
  assert.equal(settleRoulette(3, rouletteNumbers('column', '3'), () => 36).delta, 6);
  assert.equal(settleRoulette(4, rouletteNumbers('red'), () => 7).delta, 4);
  assert.equal(settleRoulette(4, rouletteNumbers('even'), () => 0).delta, -4);
  assert.deepEqual(rouletteNumbers('루즈'), rouletteNumbers('red'));
  assert.deepEqual(rouletteNumbers('느와르'), rouletteNumbers('black'));
  assert.deepEqual(rouletteNumbers('이븐'), rouletteNumbers('even'));
  assert.deepEqual(rouletteNumbers('짝수'), rouletteNumbers('even'));
  assert.deepEqual(rouletteNumbers('짝'), rouletteNumbers('even'));
  assert.deepEqual(rouletteNumbers('오드'), rouletteNumbers('odd'));
  assert.deepEqual(rouletteNumbers('홀수'), rouletteNumbers('odd'));
  assert.deepEqual(rouletteNumbers('홀'), rouletteNumbers('odd'));
  assert.equal(settleRoulette(0, [17], () => 17).delta, 0);
  assert.throws(() => rouletteNumbers('number', '1, 2, 3, 4, 5'), /1~4개/);
  assert.throws(() => rouletteNumbers('number', '000'), /0~36/);
  assert.throws(() => rouletteNumbers('number', '00, 00'), /중복/);
  assert.throws(() => settleRoulette(1, [5, 5], () => 5), /중복 없이/);
  assert.equal(payoutChips(7, 1.2), 8);
});

test('BAND roulette reads its payout from the game payout sheet', async () => {
  const { games, people, payoutRows, command } = fixture();
  payoutRows.find((row) => row[0] === 'roulette.number.1')[1] = 7;
  await games.bind({ bandName: '가', playerId: 1 });
  const result = await command(games, 1, '가', { game: 'roulette', amount: 2, numbers: [17] });
  assert.match(result.reply, /당첨 번호 17/);
  assert.equal(people[0].red, 34);
  payoutRows.find((row) => row[0] === 'roulette.number.1')[1] = 1.25;
  await command(games, 2, '가', { game: 'roulette', amount: 2, numbers: [17] });
  assert.equal(people[0].red, 114, 'invalid payout values fall back to the server default');
});

test('BAND baccarat stays pending for 0–7 and pays once when the player makes a choice', async t => {
  t.mock.method(Math, 'random', () => 0);
  const { games, reopen, people, command, logs } = fixture();
  await games.bind({ bandName: '가', playerId: 1, color: 'red' });
  await command(games, 1, '가', { action: 'verify' });
  const start = await command(games, 2, '가', { game: 'baccarat', amount: 7, side: 'PLAYER' });
  assert.match(start.reply, /PLAYER ♠-A, ♠-2 \(3\)\nBANKER ♠-3, ♠-4 \(7\)\n히트 또는 스탠드/);
  assert.equal((await games.list())[0].activeGame, 'baccarat');
  assert.equal(people[0].red, 13);
  const restored = reopen();
  const wrongThread = await command(restored, 5, '가', { action: 'hit', game: 'blackjack' });
  assert.match(wrongThread.reply, /진행 중인 게임의 원댓글/);
  assert.equal(people[0].red, 13);
  const finished = await command(restored, 3, '가', { action: 'hit' });
  assert.match(finished.reply, /PLAYER.*\(8\)[\s\S]+승리 · Red \+8/);
  assert.equal(people[0].red, 28);
  assert.equal((await restored.list())[0].playing, false);
  assert.deepEqual(await command(restored, 3, '가', { action: 'hit' }), finished);
  assert.equal(logs.length, 1);
  const free = await command(restored, 4, '가', { game: 'blackjack', amount: 0 });
  assert.match(free.reply, /0칩 베팅/);
});

test('an explicitly chosen chip color stays with the wager through card settlement', async t => {
  t.mock.method(Math, 'random', () => 0);
  const { games, reopen, command, people } = fixture();
  await games.bind({ bandName: '가', playerId: 1, color: 'red' });
  await command(games, 1, '가', { action: 'verify' });
  const rejected = await command(games, 2, '가', { game: 'blackjack', color: 'black', amount: 5 });
  assert.match(rejected.reply, /칩 색이 올바르지/);
  const opened = await command(games, 3, '가', { game: 'blackjack', color: 'blue', amount: 5 });
  assert.match(opened.reply, /blue 5칩 베팅/);
  assert.deepEqual([people[0].red, people[0].blue], [20, 5]);
  const finished = await command(reopen(), 4, '가', { action: 'stand', game: 'blackjack' });
  assert.match(finished.reply, /Blue -5/);
  assert.deepEqual([people[0].red, people[0].blue], [20, 5]);
});

test('baccarat uses the first two cards for naturals and returns a tied PLAYER stake', t => {
  let random = () => 0;
  t.mock.method(Math, 'random', () => random());
  const core = createApiApp({ sheets: {} }).bandContext;
  const player = { id: 1, red: 30 };
  const hand = { playerId: 1, side: 'PLAYER', color: 'red', bet: 7,
    playerCards: ['1S-3', '1H-3'], bankerCards: ['1S-A', '1H-2'],
    shoe: ['1S-2', '1S-5'] };
  assert.match(core.applyBaccaratAction(player, hand, 'hit'), /무승부/);
  assert.equal(hand.bankerCards.length, 3);
  const state = core.getBaccaratState(hand);
  assert.equal(state.playerThirdCard, '♠-2');
  assert.equal(state.bankerThirdCard, '♠-5');
  assert.deepEqual(hand.playerCards, ['1S-3', '1H-3', '1S-2']);
  assert.equal(player.red, 30);
  const zero = { playerId: 1, side: 'TIE', color: 'red', bet: 1,
    playerCards: ['1S-10', '1H-K'], bankerCards: ['1S-A', '1H-2'],
    shoe: ['1S-7', '1S-4'] };
  assert.equal(core.applyBaccaratAction(player, zero, 'hit'), '승리');
  assert.equal(player.red, 40);
  let draw = 0;
  random = () => {
    const index = draw++ === 0 ? 6 : 0;
    return (index + .5) / (417 - draw);
  };
  const { session } = core.startBaccaratHand(player, 'red', 2, 'BANKER');
  assert.equal(session.playerAction, 'natural');
  assert.equal(session.done, true);
  assert.equal(draw, 4);
  assert.equal(player.red, 38);
});
