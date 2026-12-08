const { randomInt, randomUUID } = require('node:crypto');
const { settleRoulette } = require('./dealer-rules');

const TITLE = 'BAND 게임';
const RANGE = "'BAND 게임'!A:H";
const HEADER = ['key', 'kind', 'playerId', 'bandName', 'color', 'state', 'reply', 'createdAt'];
const GAME_NAMES = { roulette: '룰렛', baccarat: '바카라', blackjack: '블랙잭' };
const DEFAULT_COLOR = 'red';
const HELP = '각 원댓글 아래에서 입력하세요. 칩 색 생략 시 Red입니다. 룰렛: 블루 10 / 레드, 바카라: 10 / 플레이어, 블랙잭: 10, 환전: 레드, 5, 그린.';
const PRACTICE_NOTICE = '\n※ 미반영 모드 · Sheets 잔고/횟수/로그는 변경되지 않습니다.';
const MAX_PRACTICE_REPLIES = 5000;

function cell(value) {
  const type = typeof value === 'number' ? 'numberValue' : 'stringValue';
  return { userEnteredValue: { [type]: value } };
}

function append(sheetId, values) {
  return { appendCells: { sheetId, rows: [{ values: values.map(cell) }], fields: 'userEnteredValue' } };
}

function inputError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function readEvents(rows) {
  const bindings = new Map();
  const hands = new Map();
  const replies = new Map();
  for (const [key, kind, id, bandName, color, rawState, reply] of rows) {
    const playerId = Number(id);
    if (kind === 'bind') {
      bindings.set(bandName, { bandName, playerId, color: DEFAULT_COLOR });
      hands.delete(playerId);
    } else if (kind === 'unlink') {
      bindings.delete(bandName);
      hands.delete(playerId);
    } else if (kind === 'command') {
      hands.set(playerId, JSON.parse(rawState));
      replies.set(key, reply);
    } else {
      throw new Error('BAND 게임 시트에 알 수 없는 기록이 있습니다.');
    }
  }
  return { bindings, hands, replies };
}

function createBandGames(core, drawRouletteNumber = () => randomInt(37)) {
  const { sheets, spreadsheetId } = core;
  const api = sheets.spreadsheets;
  let gameSheetId;
  const practiceStates = new Map();
  const practiceReplies = new Map();
  const practiceStore = core.practiceStore;

  async function getPracticeState(playerId) {
    const stateKey = String(playerId);
    if (practiceStates.has(stateKey)) return practiceStates.get(stateKey);
    if (!practiceStore) return null;
    const entry = await practiceStore.get('band:player', stateKey);
    if (entry) practiceStates.set(stateKey, entry);
    return entry;
  }

  async function setPracticeState(playerId, entry) {
    const stateKey = String(playerId);
    if (practiceStore) await practiceStore.set('band:player', stateKey, entry);
    practiceStates.set(stateKey, entry);
  }

  async function deletePracticeState(playerId) {
    const stateKey = String(playerId);
    if (practiceStore) {
      try {
        await practiceStore.delete('band:player', stateKey);
      } catch (error) {
        console.error('BAND 미반영 상태 정리:', error.code || error.name);
      }
    }
    practiceStates.delete(stateKey);
  }

  async function getPracticeReply(key) {
    if (practiceReplies.has(key)) return practiceReplies.get(key);
    if (!practiceStore) return null;
    const reply = await practiceStore.get('band:reply', key);
    if (typeof reply === 'string') practiceReplies.set(key, reply);
    return typeof reply === 'string' ? reply : null;
  }

  async function rememberPracticeReply(key, reply) {
    if (practiceStore) await practiceStore.set('band:reply', key, reply);
    practiceReplies.set(key, reply);
    while (practiceReplies.size > MAX_PRACTICE_REPLIES) {
      practiceReplies.delete(practiceReplies.keys().next().value);
    }
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function batch(requests) {
    return api.batchUpdate({ spreadsheetId, requestBody: { requests } }, { retry: false });
  }

  async function sheetIds() {
    if (core.getSheetIds) {
      return core.getSheetIds();
    }

    const result = await api.get({ spreadsheetId, fields: 'sheets.properties(sheetId,title)' });
    return new Map(result.data.sheets.map(({ properties }) => [properties.title, properties.sheetId]));
  }

  async function events({ create = false } = {}) {
    if (gameSheetId === undefined) {
      gameSheetId = (await sheetIds()).get(TITLE);
    }
    if (gameSheetId === undefined && !create) return readEvents([]);
    if (gameSheetId === undefined) {
      const sheetId = 187920364;
      await batch([
        { addSheet: { properties: { sheetId, title: TITLE, gridProperties: { frozenRowCount: 1 } } } },
        append(sheetId, HEADER)
      ]);
      gameSheetId = sheetId;
      core.invalidateSheetIdsCache?.();
    }
    const result = await api.values.get({ spreadsheetId, range: RANGE });
    const [header, ...rows] = result.data.values || [];
    if (!HEADER.every((name, index) => header?.[index] === name)) {
      throw new Error('BAND 게임 시트 헤더를 확인해 주세요.');
    }
    return readEvents(rows);
  }

  async function list() {
    const { bindings, hands } = await events();
    return Promise.all([...bindings.values()].map(async (binding) => {
      const practice = (await getPracticeState(binding.playerId))?.state;
      const state = practice?.hand ? practice : hands.get(binding.playerId);
      const hand = state?.hand;
      return { ...binding, verified: true, playing: Boolean(hand),
        activeGame: hand ? hand.game || 'blackjack' : null };
    }));
  }

  async function bind({ bandName, playerId }) {
    bandName = typeof bandName === 'string' ? bandName.trim() : '';
    playerId = Number(playerId);
    if (!bandName || bandName.length > 80 || /[\r\n]/.test(bandName) ||
        !Number.isSafeInteger(playerId)) {
      throw inputError('BAND 표시 이름과 RLCM 참가자를 확인해 주세요.');
    }
    if (!await core.loadPlayer(playerId)) throw inputError('RLCM 참가자를 찾을 수 없습니다.');
    const { bindings } = await events({ create: true });
    const current = bindings.get(bandName);
    if (current?.playerId === playerId) return;
    if (current || [...bindings.values()].some(binding => binding.playerId === playerId)) {
      throw inputError('이미 연결된 이름 또는 참가자입니다. 연결을 해제한 뒤 다시 등록하세요.');
    }
    await batch([append(gameSheetId, [randomUUID(), 'bind', playerId, bandName, DEFAULT_COLOR, '', '', new Date().toISOString()])]);
  }

  async function unlink(bandName) {
    const { bindings, hands } = await events();
    const binding = bindings.get(bandName);
    if (!binding) return;
    const practiceEntry = await getPracticeState(binding.playerId);
    if (hands.get(binding.playerId)?.hand || practiceEntry?.state?.hand) {
      throw inputError('진행 중인 카드 게임을 마친 뒤 연결을 해제하세요.');
    }
    await batch([append(gameSheetId, [randomUUID(), 'unlink', binding.playerId, bandName, '', '', '', new Date().toISOString()])]);
    await deletePracticeState(binding.playerId);
  }

  function blackjackReply(hand) {
    const state = core.getBlackjackState(hand);
    const result = state.done
      ? `딜러 ${state.dealerCards.join(', ')} (${state.dealerValue})\n${state.result} · ${state.resultChipText}`
      : `딜러 ${state.openCard}, ?\n히트 또는 스탠드를 입력해 주세요.`;
    return `블랙잭 · 내 패 ${state.playerCards.join(', ')} (${state.playerValue})\n${result}`;
  }

  function cardReply(hand) {
    if (hand.game !== 'baccarat') return blackjackReply(hand);
    const state = core.getBaccaratState(hand);
    const cards = `PLAYER ${state.playerCards.join(', ')} (${state.playerTotal})\nBANKER ${state.bankerCards.join(', ')} (${state.bankerTotal})`;
    const verdict = state.push ? '베팅금 반환' : state.win ? '승리' : '패배';
    const result = state.done
      ? `${state.outcome} · ${verdict} · ${state.resultChipText}`
      : '히트 또는 스탠드를 입력해 주세요.';
    return `바카라 · ${state.side} 베팅\n${cards}\n${result}`;
  }

  function balanceReply(player) {
    const playerName = String(player.name || `#${player.id}`).replace(/[\r\n]+/g, ' ').trim();
    const balances = core.colors
      .map((color) => `${core.getChipLabel(color)} ${player[color] ?? 0}`)
      .join(' / ');
    return `잔고 안내\n플레이어: ${playerName}\n잔고: ${balances}`;
  }

  async function advance(player, color, state, command) {
    const { game, amount, side, numbers, action } = command;
    if (action === 'hit' || action === 'stand') {
      const hand = state.hand;
      if (!hand) throw inputError('진행 중인 바카라나 블랙잭이 없습니다.');
      if (game && game !== (hand.game || 'blackjack')) {
        throw inputError('진행 중인 게임의 원댓글에서 히트 또는 스탠드를 입력해 주세요.');
      }
      if (hand.game === 'baccarat') {
        player[color] += hand.bet;
        core.applyBaccaratAction(player, hand, action);
        state.hand = null;
        return { reply: cardReply(hand), type: 'baccarat', log: true };
      }
      if (action === 'hit') hand.playerCards.push(core.drawBlackjackCard(hand.deck));
      if (action === 'stand' || core.getBlackjackState(hand).playerValue >= 21) {
        // finishBlackjackSession expects a balance that still includes the original bet.
        player[color] += hand.bet;
        core.finishBlackjackSession(player, hand);
        state.hand = null;
      }
      return { reply: blackjackReply(hand), type: 'blackjack', log: hand.done };
    }
    const payouts = await core.loadGamePayouts();
    if (!Object.hasOwn(GAME_NAMES, game) || !Number.isSafeInteger(amount) || amount < 0) {
      throw inputError(HELP);
    }
    if (!core.validateColor(color)) throw inputError('칩 색이 올바르지 않습니다.');
    const balance = player[color];
    if (balance < amount) throw inputError('보유 칩이 부족합니다.');
    if (game === 'roulette') {
      const rouletteRates = {
        number: [0, 1, 2, 3, 4].map((count) => payouts[`roulette.number.${count}`] || 0),
        dozen: payouts['roulette.dozen'],
        column: payouts['roulette.column'],
        outside: payouts['roulette.outside']
      };
      const { result, delta } = settleRoulette(amount, numbers, drawRouletteNumber, rouletteRates);
      player[color] += delta;
      const settlement = core.makeChipResultText(color, delta, player[color]);
      return { reply: `룰렛 · 당첨 번호 ${result}\n${settlement}`, type: game, log: true };
    }
    if (state.hand) throw inputError('진행 중인 카드 게임을 먼저 마쳐 주세요.');
    if (game === 'baccarat') {
      const { session } = core.startBaccaratHand(
        player, color, amount, side, payouts[`baccarat.${String(side || '').toLowerCase()}`]
      );
      session.game = 'baccarat';
      if (session.done) return { reply: cardReply(session), type: game, log: true };
      state.hand = session;
    } else {
      const deck = core.createBlackjackDeck();
      const draw = () => core.drawBlackjackCard(deck);
      state.hand = {
        playerId: player.id, color, bet: amount, payout: payouts.blackjack, deck,
        playerCards: [draw(), draw()], dealerCards: [draw(), draw()]
      };
    }
    player[color] -= amount;
    if (game === 'blackjack') {
      const hand = state.hand;
      const opening = core.getBlackjackState(hand);
      if (opening.playerValue === 21 || opening.dealerValue === 21) {
        // Settlement expects the original wager to be present in the balance.
        player[color] += amount;
        core.finishBlackjackSession(player, hand);
        state.hand = null;
        return { reply: cardReply(hand), type: game, log: true };
      }
    }
    return { reply: `${cardReply(state.hand)}\n${color} ${amount}칩 베팅 · 가용 잔액 ${player[color]}` };
  }

  async function convert(player, { fromColor, toColor, amount }) {
    const received = await core.convertChips(player, fromColor, toColor, amount);
    const from = core.getChipLabel(fromColor);
    const to = core.getChipLabel(toColor);
    return {
      reply: `환전 완료 · ${from} ${amount} → ${to} ${received}\n잔액 · ${from} ${player[fromColor]} / ${to} ${player[toColor]}`,
      type: 'convert',
      log: true,
      publicText: core.makeConvertPublicLog(player, fromColor, toColor, amount, received)
    };
  }

  async function handle({ key, author, command }) {
    if (!/^[a-f0-9]{64}$/.test(key) || typeof author !== 'string' || !command || typeof command !== 'object') {
      throw inputError('BAND 요청이 올바르지 않습니다.');
    }
    const practiceReply = await getPracticeReply(key);
    if (practiceReply !== null) return { reply: practiceReply };
    const { bindings, hands, replies } = await events();
    if (replies.has(key)) return { reply: replies.get(key) };
    const binding = bindings.get(author);
    if (!binding) return { reply: '운영자에게 BAND 표시 이름과 RLCM 참가자 연결을 요청해 주세요.' };
    const { playerId, color: defaultColor } = binding;
    const sheetState = hands.get(playerId);
    const practiceEntry = await getPracticeState(playerId);
    const state = practiceEntry?.state?.hand
      ? practiceEntry.state
      : sheetState?.hand
        ? sheetState
        : practiceEntry?.state || sheetState;
    const current = await core.loadPlayer(playerId);
    if (!current) return { reply: '연결된 RLCM 참가자를 찾을 수 없습니다.' };
    const player = { ...current };
    const identity = `${player.name} · ${defaultColor} 잔액 ${player[defaultColor]}`;
    const next = state || { hand: null, lastReply: '' };
    if (command.action === 'balance') {
      return { reply: balanceReply(player) };
    }
    if (command.action === 'status') {
      const reply = next.hand ? cardReply(next.hand) : next.lastReply || identity;
      return { reply: practiceEntry?.state === next && next.hand ? `${reply}${PRACTICE_NOTICE}` : reply };
    }
    if (command.action === 'verify' && state) return { reply: identity };
    const turn = command.action === 'hit' || command.action === 'stand';
    let practice = false;
    if (turn) {
      practice = Boolean(practiceEntry?.state?.hand);
    } else if (!command.action) {
      if (practiceEntry?.state?.hand) practice = true;
      else if (!sheetState?.hand) practice = !await core.loadGameResultsEnabled();
    }
    const operationState = practice
      ? clone(practiceEntry?.state?.hand ? practiceEntry.state : { hand: null, lastReply: practiceEntry?.state?.lastReply || '' })
      : (sheetState || { hand: null, lastReply: '' });
    const operationPlayer = practice && practiceEntry?.state?.hand
      ? clone(practiceEntry.player)
      : player;
    const wagerColor = command.action ? defaultColor : command.color ?? defaultColor;
    const color = turn ? operationState.hand?.color ?? defaultColor : wagerColor;
    let result;
    try {
      if (command.action === 'verify') {
        result = { reply: `${identity}\n${HELP}` };
      } else if (command.action === 'convert') {
        result = await convert(operationPlayer, command);
      } else {
        if (!command.action) core.assertGameLimitAvailable(operationPlayer, command.game);
        result = await advance(operationPlayer, color, operationState, command);
        if (!command.action && !practice) core.consumeGameLimit(operationPlayer, command.game);
      }
    } catch (error) {
      if (error.status === 400) return { reply: error.message };
      throw error;
    }
    const changedColors = core.colors.filter(chip => operationPlayer[chip] !== current[chip]);
    const gameLimits = ['rouletteLimit', 'highlowLimit', 'baccaratLimit', 'blackjackLimit', 'redblackLimit'];
    const changedLimits = gameLimits.filter(limit => operationPlayer[limit] !== current[limit]);
    if ([...core.colors, ...gameLimits].some(field => operationPlayer[field] !== null
      && operationPlayer[field] !== undefined
      && (!Number.isSafeInteger(operationPlayer[field]) || operationPlayer[field] < 0))) {
      return { reply: '정산 가능한 칩 범위를 초과했습니다.' };
    }
    if (practice) {
      result.reply += PRACTICE_NOTICE;
      if (result.log) operationState.lastReply = result.reply;
      await setPracticeState(playerId, {
        state: operationState,
        player: operationState.hand ? operationPlayer : { ...current }
      });
      await rememberPracticeReply(key, result.reply);
      return { reply: result.reply };
    }
    if (result.log) operationState.lastReply = result.reply;
    const createdAt = new Date().toISOString();
    const marker = `band_${key}`;
    const requests = [
      { addNamedRange: { namedRange: {
        namedRangeId: marker, name: marker, range: {
          sheetId: gameSheetId, startRowIndex: 0, endRowIndex: 1,
          startColumnIndex: 0, endColumnIndex: 1
        }
      } } },
      append(gameSheetId, [key, 'command', playerId, author, color, JSON.stringify(operationState), result.reply, createdAt])
    ];
    if (changedColors.length || changedLimits.length || result.log) {
      if (result.log) await core.ensureLogSheetHeader();
      const ids = await sheetIds();
      for (const chip of changedColors) {
        requests.push({ updateCells: {
          start: { sheetId: ids.get(core.playerSheet), rowIndex: current._rowNumber - 1,
            columnIndex: 3 + core.colors.indexOf(chip) },
          rows: [{ values: [cell(operationPlayer[chip])] }], fields: 'userEnteredValue'
        } });
      }
      for (const limit of changedLimits) {
        requests.push({ updateCells: {
          start: { sheetId: ids.get(core.playerSheet), rowIndex: current._rowNumber - 1,
            columnIndex: 8 + gameLimits.indexOf(limit) },
          rows: [{ values: [cell(operationPlayer[limit])] }], fields: 'userEnteredValue'
        } });
      }
      if (result.log) {
        const text = `BAND · ${operationPlayer.name}\n${result.reply}`;
        requests.push(append(ids.get(core.logSheet),
          [Date.now(), result.type, text, result.publicText || text, createdAt, marker]));
      }
    }
    try {
      await batch(requests);
      if (!command.action || turn) await deletePracticeState(playerId);
    } finally {
      // A lost response can still mean that Sheets committed the change.
      if (changedColors.length || changedLimits.length) core.invalidatePlayersCache();
    }
    return { reply: result.reply };
  }

  return { list, bind, unlink, handle };
}

module.exports = { createBandGames };
