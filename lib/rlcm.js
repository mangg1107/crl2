const express = require('express');
const path = require('path');
const { google } = require('googleapis');
const { payoutChips, rouletteNumbers, roulettePayouts, settleRoulette } = require('./dealer-rules');
const { wrapSheetsReadRetries } = require('./sheets-retry');
const { createPracticeStore } = require('./practice-store');
const { convertedChips } = require('../public/chip-math');

function createApiApp(options = {}) {
  const app = express();
  const io = options.io || null;
  const runExclusive = options.runExclusive;
  const disablePlayerReadCache = options.disablePlayerReadCache === true;
  function register(method, route, handler) {
    const wrapped = runExclusive ? async (req, res, next) => {
      const end = res.end;
      let ending;
      // Finish the database transaction before completing a hosted request.
      res.end = (...args) => {
        ending = args;
        return res;
      };
      try {
        await runExclusive(() => handler(req, res, next));
      } catch (error) {
        res.end = end;
        return next(error);
      }
      res.end = end;
      if (ending) return res.end(...ending);
    } : handler;
    app[method](route, wrapped);
  }
  const get = (route, handler) => register('get', route, handler);
  const post = (route, handler) => register('post', route, handler);

  async function waitForAll(operations) {
    const results = await Promise.allSettled(operations);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    return results.map(result => result.value);
  }

  app.use(express.json());
  app.post('*', (req, res, next) => {
    const { amount, participantIds, participantCount } = req.body;
    if (amount !== undefined && !isChipInteger(amount)) {
      return res.status(400).json({ error: '칩 수량은 0 이상의 정수여야 합니다.' });
    }
    const ids = ['playerId', 'opponentId', 'fromId', 'toId', 'firstId', 'secondId'];
    if (ids.some(key => req.body[key] !== undefined && !isChipInteger(req.body[key]))) {
      return res.status(400).json({ error: '참가자 정보가 올바르지 않습니다.' });
    }
    if (participantIds !== undefined && (!Array.isArray(participantIds)
        || !participantIds.every(isChipInteger)
        || new Set(participantIds.map(Number)).size !== participantIds.length)) {
      return res.status(400).json({ error: '서로 다른 참가자를 선택해 주세요.' });
    }
    if (participantCount !== undefined && (!isChipInteger(participantCount) || Number(participantCount) < 2)) {
      return res.status(400).json({ error: '참가 인원을 2 이상의 정수로 입력해 주세요.' });
    }
    next();
  });
  app.use((req, res, next) => {
    if (req.url === '/api') {
      req.url = '/';
    } else if (req.url.startsWith('/api/')) {
      req.url = req.url.slice(4);
    }

    next();
  });

  function emitRealtime(eventName, payload) {
    if (io) {
      io.emit(eventName, payload);
    }
  }

let players = [];
let lastLogText = '';
let logHistory = [];
const logReadCache = new Map();
const logReadPromises = new Map();
let logReadVersion = 0;
let playerSheetReady = false;
let playerSheetReadyPromise = null;
let gamePayoutSheetReady = false;
const COLORS = ['red', 'blue', 'green', 'yellow', 'white'];
const CHIP_LABELS = {
  red: 'Red',
  blue: 'Blue',
  green: 'Green',
  yellow: 'Yellow',
  white: 'White'
};
const GAME_LIMITS = [
  { type: 'roulette', key: 'rouletteLimit', label: 'Roulette' },
  { type: 'highlow', key: 'highlowLimit', label: 'High Low' },
  { type: 'baccarat', key: 'baccaratLimit', label: 'Baccarat' },
  { type: 'blackjack', key: 'blackjackLimit', label: 'Blackjack' },
  { type: 'redblack', key: 'redblackLimit', label: 'Red Black' }
];
const GAME_LIMIT_BY_TYPE = new Map(GAME_LIMITS.map((config) => [config.type, config]));
const DEFAULT_DAILY_GAME_LIMIT = 10;
const GAME_LIMIT_RESET_TIME_ZONE = 'Asia/Seoul';
const GAME_LIMIT_RESET_KEY = 'lastGameLimitResetDate';
const GAME_RESULTS_ENABLED_KEY = 'gameResultsEnabled';
const DEFAULT_RATES = { red: 1, blue: 3, green: 5, yellow: 10, white: 15 };
const READ_CACHE_TTL_MS = 3000;
const ROW_NUMBER_CACHE_TTL_MS = 60000;

let rates = { ...DEFAULT_RATES };
let playersLoadedAt = 0;
let playersCacheComplete = false;
let playersCacheInvalidatedAt = 0;
let playersLoadPromise = null;
let playerRowNumbers = new Map();
let playerRowNumbersLoadedAt = 0;
let ratesLoadedAt = 0;
let ratesLoadPromise = null;
let dailyGameLimitResetDate = '';
let dailyGameLimitResetPromise = null;

// =========================
// 🔑 Google Sheets 설정
// =========================
function normalizePrivateKey(value) {
  let key = String(value || '').trim();

  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1);
  }

  return key.replace(/\\n/g, '\n');
}

function getGoogleAuthConfig() {
  const scopes = ['https://www.googleapis.com/auth/spreadsheets'];
  const serviceAccountJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const clientEmail = process.env.GOOGLE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.GOOGLE_PRIVATE_KEY?.trim();

  if (serviceAccountJson) {
    return {
      credentials: JSON.parse(serviceAccountJson),
      scopes
    };
  }

  if (clientEmail && privateKey) {
    return {
      credentials: {
        client_email: clientEmail,
        private_key: normalizePrivateKey(privateKey)
      },
      scopes
    };
  }

  if (process.env.VERCEL) {
    throw new Error('Google Sheets 인증 환경변수가 없습니다. Vercel에 GOOGLE_SERVICE_ACCOUNT_JSON 또는 GOOGLE_CLIENT_EMAIL/GOOGLE_PRIVATE_KEY를 설정하세요.');
  }

  return {
    keyFile: path.join(__dirname, '..', 'key.json'),
    scopes
  };
}

const rawSheets = options.sheets || google.sheets({
  version: 'v4',
  auth: new google.auth.GoogleAuth(getGoogleAuthConfig())
});
const sheets = wrapSheetsReadRetries(rawSheets, options.sheetsRetry);
let sheetIdsCache = null;
let sheetIdsPromise = null;

function invalidateSheetIdsCache() {
  sheetIdsCache = null;
}

async function getSheetIds(options = {}) {
  if (!options.forceRefresh && sheetIdsCache) {
    return sheetIdsCache;
  }

  if (sheetIdsPromise) {
    return sheetIdsPromise;
  }

  sheetIdsPromise = sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    fields: 'sheets.properties(sheetId,title)'
  }).then((spreadsheet) => {
    sheetIdsCache = new Map((spreadsheet.data.sheets || [])
      .map(({ properties }) => [properties.title, properties.sheetId]));
    return sheetIdsCache;
  }).finally(() => {
    sheetIdsPromise = null;
  });

  return sheetIdsPromise;
}

// 네 시트 ID
const SPREADSHEET_ID = options.spreadsheetId || '1d9s84o9LrVdncnWCNC85Vjnml4uyjp-rkMgqXkfesls';
const practiceStore = options.practiceStore === undefined
  ? createPracticeStore({
    connectionString: process.env.VERCEL && !options.sheets ? process.env.DATABASE_URL : '',
    scope: SPREADSHEET_ID
  })
  : options.practiceStore;

const PLAYER_SHEET_NAME = '플레이어';
const PLAYER_SHEET_REF = `'${PLAYER_SHEET_NAME}'`;
const PLAYER_END_COLUMN = 'M';
const PLAYER_RANGE = `${PLAYER_SHEET_REF}!A:${PLAYER_END_COLUMN}`;
const PLAYER_MIGRATION_RANGE = `${PLAYER_SHEET_REF}!A:N`;
const PLAYER_WRITE_RANGE = `${PLAYER_SHEET_REF}!A1`;
const PLAYER_ID_RANGE = `${PLAYER_SHEET_REF}!A:A`;
const PLAYER_GAME_LIMIT_RESET_RANGE_START_COLUMN = 'I';
const PLAYER_GAME_LIMIT_RESET_RANGE_END_COLUMN = 'M';
const PLAYER_HEADER = ['id', 'name', 'team', ...COLORS, ...GAME_LIMITS.map((game) => game.key)];
const SETTINGS_SHEET_NAME = '설정';
const SETTINGS_SHEET_REF = `'${SETTINGS_SHEET_NAME}'`;
const SETTINGS_HEADER_RANGE = `${SETTINGS_SHEET_REF}!A1:B1`;
const SETTINGS_RANGE = `${SETTINGS_SHEET_REF}!A:B`;
const SETTINGS_HEADER = ['key', 'value'];
const RATE_SHEET_NAME = '칩가치';
const RATE_SHEET_REF = `'${RATE_SHEET_NAME}'`;
const RATE_HEADER_RANGE = `${RATE_SHEET_REF}!A1:B1`;
const RATE_RANGE = `${RATE_SHEET_REF}!A:B`;
const RATE_WRITE_RANGE = `${RATE_SHEET_REF}!A1`;
const RATE_HEADER = ['color', 'value'];
const GAME_PAYOUT_SHEET_NAME = '게임배율';
const GAME_PAYOUT_SHEET_REF = `'${GAME_PAYOUT_SHEET_NAME}'`;
const GAME_PAYOUT_RANGE = `${GAME_PAYOUT_SHEET_REF}!A:C`;
const GAME_PAYOUT_WRITE_RANGE = `${GAME_PAYOUT_SHEET_REF}!A1`;
const GAME_PAYOUT_HEADER = ['key', 'payout', 'description'];
const GAME_PAYOUT_DEFINITIONS = [
  ['roulette.number.1', 40, '룰렛 번호 1개'],
  ['roulette.number.2', 20, '룰렛 번호 2개'],
  ['roulette.number.3', 13, '룰렛 번호 3개'],
  ['roulette.number.4', 9, '룰렛 번호 4개'],
  ['roulette.dozen', 2.2, '룰렛 더즌'],
  ['roulette.column', 2.2, '룰렛 컬럼'],
  ['roulette.outside', 1.2, '룰렛 레드/블랙/짝/홀/빅/스몰'],
  ['highlow', 1.2, '하이 앤 로우'],
  ['baccarat.player', 1.2, '바카라 PLAYER'],
  ['baccarat.banker', 1, '바카라 BANKER'],
  ['baccarat.tie', 10, '바카라 TIE'],
  ['blackjack', 1.2, '블랙잭'],
  ['redblack', 1.2, '레드 앤 블랙']
];
const DEFAULT_GAME_PAYOUTS = Object.fromEntries(
  GAME_PAYOUT_DEFINITIONS.map(([key, payout]) => [key, payout])
);
const LOG_SHEET_NAME = '로그';
const LOG_SHEET_REF = `'${LOG_SHEET_NAME}'`;
const LOG_HEADER_RANGE = `${LOG_SHEET_REF}!A1:F1`;
const LOG_RANGE = `${LOG_SHEET_REF}!A:F`;
const LOG_ID_RANGE = `${LOG_SHEET_REF}!A:A`;
const LOG_GROUP_ID_RANGE = `${LOG_SHEET_REF}!F:F`;
const LOG_APPEND_RANGE = `${LOG_SHEET_REF}!A:F`;
const LOG_HEADER = ['id', 'type', 'text', 'publicText', 'createdAt', 'groupId'];
const DEFAULT_LOG_LIMIT = 100;
const MAX_LOG_LIMIT = 1000;
const BLACKJACK_SESSION_SHEET_NAME = '블랙잭세션';
const BLACKJACK_SESSION_SHEET_REF = `'${BLACKJACK_SESSION_SHEET_NAME}'`;
const BLACKJACK_SESSION_HEADER_RANGE = `${BLACKJACK_SESSION_SHEET_REF}!A1:M1`;
const BLACKJACK_SESSION_RANGE = `${BLACKJACK_SESSION_SHEET_REF}!A:M`;
const BLACKJACK_SESSION_HEADER = [
  'playerId',
  'color',
  'bet',
  'deck',
  'playerCards',
  'dealerCards',
  'lastDraw',
  'dealerDraws',
  'done',
  'result',
  'updatedAt',
  'logGroupId',
  'payout'
];
const BACCARAT_SESSION_SHEET_NAME = '바카라세션';
const BACCARAT_SESSION_SHEET_REF = `'${BACCARAT_SESSION_SHEET_NAME}'`;
const BACCARAT_SESSION_HEADER_RANGE = `${BACCARAT_SESSION_SHEET_REF}!A1:O1`;
const BACCARAT_SESSION_RANGE = `${BACCARAT_SESSION_SHEET_REF}!A:O`;
const BACCARAT_SESSION_HEADER = [
  'playerId',
  'side',
  'color',
  'bet',
  'shoe',
  'playerCards',
  'bankerCards',
  'playerThirdCard',
  'bankerThirdCard',
  'playerAction',
  'done',
  'outcome',
  'updatedAt',
  'logGroupId',
  'payout'
];
const RUSSIAN_ROULETTE_SESSION_SHEET_NAME = '러시안룰렛세션';
const RUSSIAN_ROULETTE_SESSION_SHEET_REF = `'${RUSSIAN_ROULETTE_SESSION_SHEET_NAME}'`;
const RUSSIAN_ROULETTE_SESSION_HEADER_RANGE = `${RUSSIAN_ROULETTE_SESSION_SHEET_REF}!A1:M1`;
const RUSSIAN_ROULETTE_SESSION_RANGE = `${RUSSIAN_ROULETTE_SESSION_SHEET_REF}!A:M`;
const RUSSIAN_ROULETTE_SESSION_HEADER = [
  'id',
  'participantIds',
  'activeIds',
  'eliminated',
  'color',
  'bet',
  'pot',
  'round',
  'done',
  'winnerId',
  'result',
  'lastAction',
  'updatedAt'
];
const PVP_SESSION_SHEET_NAME = 'PVP세션';
const PVP_SESSION_SHEET_REF = `'${PVP_SESSION_SHEET_NAME}'`;
const PVP_SESSION_HEADER_RANGE = `${PVP_SESSION_SHEET_REF}!A1:Q1`;
const PVP_SESSION_RANGE = `${PVP_SESSION_SHEET_REF}!A:Q`;
const PVP_SESSION_HEADER = [
  'id',
  'gameType',
  'playerOneId',
  'playerTwoId',
  'color',
  'bet',
  'deck',
  'shoe',
  'playerOneCards',
  'playerTwoCards',
  'playerOneAction',
  'playerTwoAction',
  'turn',
  'done',
  'winnerKey',
  'result',
  'updatedAt'
];
const FORMULA_HIGH_LOW_SESSION_SHEET_NAME = '콤비네이션베팅세션';
const FORMULA_HIGH_LOW_SESSION_SHEET_REF = `'${FORMULA_HIGH_LOW_SESSION_SHEET_NAME}'`;
const FORMULA_HIGH_LOW_SESSION_HEADER_RANGE = `${FORMULA_HIGH_LOW_SESSION_SHEET_REF}!A1:N1`;
const FORMULA_HIGH_LOW_SESSION_RANGE = `${FORMULA_HIGH_LOW_SESSION_SHEET_REF}!A:N`;
const FORMULA_HIGH_LOW_SESSION_HEADER = [
  'id',
  'participantIds',
  'color',
  'bet',
  'target',
  'operatorCards',
  'participantStates',
  'stage',
  'winnerIds',
  'result',
  'memo',
  'pot',
  'roundNumber',
  'updatedAt'
];

// =========================
// 📥 시트 → 서버
// =========================
function withPlayerRowNumber(player, rowNumber) {
  Object.defineProperty(player, '_rowNumber', {
    value: rowNumber,
    enumerable: false,
    writable: true
  });
  return player;
}

function normalizeHeaderCell(value) {
  return String(value ?? '').trim();
}

function headerMatches(header, expectedHeader, normalize = value => value) {
  return expectedHeader.every((name, index) => normalize(header[index]) === name);
}

function getRowValueByHeader(row, header, name) {
  const index = header.findIndex((cell) => normalizeHeaderCell(cell) === name);
  return index >= 0 ? row[index] : undefined;
}

function parsePlayerRowByHeader(row, header, rowNumber) {
  const normalizedHeader = header.map(normalizeHeaderCell);
  const hasNamedHeader = ['id', 'name'].every((name) => normalizedHeader.includes(name));

  if (hasNamedHeader) {
    const limitValues = Object.fromEntries(
      GAME_LIMITS.map((game) => [game.key, readGameLimitValue(getRowValueByHeader(row, header, game.key))])
    );

    return withPlayerRowNumber({
      id: Number(getRowValueByHeader(row, header, 'id') || 0),
      name: getRowValueByHeader(row, header, 'name') || '',
      team: getRowValueByHeader(row, header, 'team') || '',
      ...Object.fromEntries(COLORS.map((color) => [color, readChipValue(getRowValueByHeader(row, header, color))])),
      ...limitValues
    }, rowNumber);
  }

  return withPlayerRowNumber({
    id: Number(row[0] || 0),
    name: row[1] || '',
    team: '',
    red: readChipValue(row[2]),
    blue: readChipValue(row[3]),
    green: readChipValue(row[4]),
    yellow: readChipValue(row[5]),
    white: readChipValue(row[6]),
    ...Object.fromEntries(GAME_LIMITS.map((game) => [game.key, null]))
  }, rowNumber);
}

function parsePlayerRow(row, rowNumber) {
  const limitValues = Object.fromEntries(
    GAME_LIMITS.map((game, index) => [game.key, readGameLimitValue(row[8 + index])])
  );

  return withPlayerRowNumber({
    id: Number(row[0] || 0),
    name: row[1] || '',
    team: row[2] || '',
    red: readChipValue(row[3]),
    blue: readChipValue(row[4]),
    green: readChipValue(row[5]),
    yellow: readChipValue(row[6]),
    white: readChipValue(row[7]),
    ...limitValues
  }, rowNumber);
}

function playerToRow(player) {
  return [
    player.id,
    player.name,
    player.team || '',
    ...COLORS.map((color) => player[color] || 0),
    ...GAME_LIMITS.map((game) => formatGameLimitValue(player[game.key]))
  ];
}

function uniquePlayerIds(playerIds) {
  return [...new Set(playerIds.map(Number))]
    .filter((id) => Number.isFinite(id));
}

function isReadCacheFresh(loadedAt, disabled = false) {
  return !disabled && loadedAt > 0 && Date.now() - loadedAt < READ_CACHE_TTL_MS;
}

function isRowNumberCacheFresh() {
  return playerRowNumbersLoadedAt > 0 && Date.now() - playerRowNumbersLoadedAt < ROW_NUMBER_CACHE_TTL_MS;
}

function rememberPlayerRowNumber(id, rowNumber) {
  const playerId = Number(id);
  const row = Number(rowNumber);

  if (Number.isFinite(playerId) && Number.isFinite(row) && row > 1) {
    playerRowNumbers.set(playerId, row);
  }
}

function rememberPlayerRowNumbers(nextPlayers, options = {}) {
  if (options.replace) {
    playerRowNumbers = new Map();
  }

  nextPlayers.forEach((player) => {
    rememberPlayerRowNumber(player.id, player._rowNumber);
  });
  playerRowNumbersLoadedAt = Date.now();
}

function invalidatePlayersCache() {
  playersLoadedAt = 0;
  playersCacheInvalidatedAt = Date.now();
}

function markPlayersCacheFresh() {
  playersLoadedAt = Date.now();
  playersCacheComplete = true;
}

function markRatesCacheFresh() {
  ratesLoadedAt = Date.now();
}

async function ensureSheetExists(title) {
  if ((await getSheetIds()).has(title)) return;

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: { requests: [{ addSheet: { properties: { title } } }] }
  });
  invalidateSheetIdsCache();
}

function createHeaderInitializer(title, range, expectedHeader, normalize) {
  let ready = false;
  return async () => {
    if (ready) return;

    await ensureSheetExists(title);
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range });
    const header = res.data.values?.[0] || [];
    if (!headerMatches(header, expectedHeader, normalize)) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range,
        valueInputOption: 'RAW',
        requestBody: { values: [expectedHeader] }
      });
    }
    ready = true;
  };
}

const ensureSettingsSheetHeader = createHeaderInitializer(
  SETTINGS_SHEET_NAME, SETTINGS_HEADER_RANGE, SETTINGS_HEADER, normalizeHeaderCell
);
const ensureLogSheetHeader = createHeaderInitializer(
  LOG_SHEET_NAME, LOG_HEADER_RANGE, LOG_HEADER
);
const ensureRateSheetHeader = createHeaderInitializer(
  RATE_SHEET_NAME, RATE_HEADER_RANGE, RATE_HEADER
);
const ensureBlackjackSessionSheetHeader = createHeaderInitializer(
  BLACKJACK_SESSION_SHEET_NAME, BLACKJACK_SESSION_HEADER_RANGE, BLACKJACK_SESSION_HEADER
);
const ensureBaccaratSessionSheetHeader = createHeaderInitializer(
  BACCARAT_SESSION_SHEET_NAME, BACCARAT_SESSION_HEADER_RANGE, BACCARAT_SESSION_HEADER
);
const ensureRussianRouletteSessionSheetHeader = createHeaderInitializer(
  RUSSIAN_ROULETTE_SESSION_SHEET_NAME, RUSSIAN_ROULETTE_SESSION_HEADER_RANGE, RUSSIAN_ROULETTE_SESSION_HEADER
);
const ensurePvpSessionSheetHeader = createHeaderInitializer(
  PVP_SESSION_SHEET_NAME, PVP_SESSION_HEADER_RANGE, PVP_SESSION_HEADER
);
const ensureFormulaHighLowSessionSheetHeader = createHeaderInitializer(
  FORMULA_HIGH_LOW_SESSION_SHEET_NAME, FORMULA_HIGH_LOW_SESSION_HEADER_RANGE, FORMULA_HIGH_LOW_SESSION_HEADER
);

async function ensurePlayerSheetHeader() {
  if (playerSheetReady) {
    return;
  }

  if (playerSheetReadyPromise) {
    return playerSheetReadyPromise;
  }

  playerSheetReadyPromise = (async () => {
    await ensureSheetExists(PLAYER_SHEET_NAME);

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: PLAYER_MIGRATION_RANGE,
      valueRenderOption: 'UNFORMATTED_VALUE'
    });
    const values = res.data.values || [];
    const header = values[0] || [];
    const hasHeader = headerMatches(header, PLAYER_HEADER, normalizeHeaderCell);

    if (!hasHeader) {
      // Keep every player on the same row as their investigation balance in N.
      const migratedRows = [
        PLAYER_HEADER,
        ...values
          .slice(1)
          .map((row, index) => row.slice(0, 13).some((cell) => normalizeHeaderCell(cell))
            ? playerToRow(parsePlayerRowByHeader(row, header, index + 2)) : [])
      ];

      await sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: PLAYER_WRITE_RANGE,
        valueInputOption: 'RAW',
        requestBody: { values: migratedRows }
      });
    }
    if (normalizeHeaderCell(header[13]) === 'russianrouletteLimit') {
      await sheets.spreadsheets.values.clear({
        spreadsheetId: SPREADSHEET_ID,
        range: `${PLAYER_SHEET_REF}!N:N`
      });
    }

    playerSheetReady = true;
  })();

  try {
    await playerSheetReadyPromise;
  } finally {
    playerSheetReadyPromise = null;
  }
}

async function readSettingValue(key) {
  await ensureSettingsSheetHeader();

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: SETTINGS_RANGE
  });
  const rows = res.data.values || [];
  const match = rows.find((row, index) => index > 0 && normalizeHeaderCell(row[0]) === key);

  return match?.[1] ?? '';
}

async function saveSettingValue(key, value) {
  await ensureSettingsSheetHeader();

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: SETTINGS_RANGE
  });
  const rows = res.data.values || [];
  const rowIndex = rows.findIndex((row, index) => index > 0 && normalizeHeaderCell(row[0]) === key);

  if (rowIndex >= 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${SETTINGS_SHEET_REF}!A${rowIndex + 1}:B${rowIndex + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[key, value]] }
    });
    return;
  }

  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: SETTINGS_RANGE,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[key, value]] }
  });
}

function parseGameResultsEnabled(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized !== 'false';
}

async function loadGameResultsEnabled(expectedRecorded) {
  const enabled = parseGameResultsEnabled(await readSettingValue(GAME_RESULTS_ENABLED_KEY));
  if (expectedRecorded !== undefined && enabled !== expectedRecorded) {
    throw createHttpError(409, '저장 설정이 변경되었습니다. 새로고침 후 확인해 주세요.');
  }
  return enabled;
}

async function getLastPlayerDataRowNumber() {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: PLAYER_ID_RANGE
  });
  let lastRowNumber = 1;

  (res.data.values || []).forEach((row, index) => {
    if (index > 0 && normalizeHeaderCell(row[0])) {
      lastRowNumber = index + 1;
    }
  });

  return lastRowNumber;
}

async function resetDailyGameLimitRange() {
  const lastRowNumber = await getLastPlayerDataRowNumber();

  if (lastRowNumber < 2) {
    return false;
  }

  const rowCount = lastRowNumber - 1;
  const values = Array.from(
    { length: rowCount },
    () => GAME_LIMITS.map(() => DEFAULT_DAILY_GAME_LIMIT)
  );

  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `${PLAYER_SHEET_REF}!${PLAYER_GAME_LIMIT_RESET_RANGE_START_COLUMN}2:${PLAYER_GAME_LIMIT_RESET_RANGE_END_COLUMN}${lastRowNumber}`,
    valueInputOption: 'RAW',
    requestBody: { values }
  });

  players.forEach((player) => {
    GAME_LIMITS.forEach((game) => {
      player[game.key] = DEFAULT_DAILY_GAME_LIMIT;
    });
  });

  invalidatePlayersCache();
  return true;
}

async function ensureDailyGameLimitReset() {
  const today = getKoreaDateKey();

  if (dailyGameLimitResetDate === today) {
    return false;
  }

  if (dailyGameLimitResetPromise) {
    return dailyGameLimitResetPromise;
  }

  dailyGameLimitResetPromise = (async () => {
    const [lastResetDate] = await waitForAll([
      readSettingValue(GAME_LIMIT_RESET_KEY),
      ensurePlayerSheetHeader()
    ]);

    if (lastResetDate === today) {
      dailyGameLimitResetDate = today;
      return false;
    }

    await resetDailyGameLimitRange();
    await saveSettingValue(GAME_LIMIT_RESET_KEY, today);
    dailyGameLimitResetDate = today;
    return true;
  })()
    .finally(() => {
      dailyGameLimitResetPromise = null;
    });

  return dailyGameLimitResetPromise;
}

async function loadSheet() {
  await ensurePlayerSheetHeader();
  await ensureDailyGameLimitReset();

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: PLAYER_RANGE,
    valueRenderOption: 'UNFORMATTED_VALUE'
  });

  const rows = res.data.values || [];

  if (rows.length <= 1) {
    players = [];
    rememberPlayerRowNumbers(players, { replace: true });
    playersCacheComplete = true;
    playersLoadedAt = Date.now();
    return;
  }

  const seen = new Set();
  const nextPlayers = [];
  rows.slice(1).forEach((row, index) => {
    if (!normalizeHeaderCell(row[0])) return;
    const id = readPlayerId(row[0], seen);
    seen.add(id);
    nextPlayers.push(parsePlayerRow(row, index + 2));
  });
  players = nextPlayers;
  rememberPlayerRowNumbers(players, { replace: true });
  playersCacheComplete = true;
  playersLoadedAt = Date.now();
}

async function loadSheetCached() {
  if (isReadCacheFresh(playersLoadedAt, disablePlayerReadCache)) {
    return players;
  }

  if (playersLoadPromise) {
    return playersLoadPromise;
  }

  const loadStartedAt = Date.now();

  playersLoadPromise = loadSheet()
    .then(() => {
      if (playersCacheInvalidatedAt <= loadStartedAt) {
        markPlayersCacheFresh();
      }

      return players;
    })
    .finally(() => {
      playersLoadPromise = null;
    });

  return playersLoadPromise;
}

function readPlayerId(value, seen) {
  if (!isChipInteger(value) || seen.has(Number(value))) {
    throw createHttpError(409, '플레이어 시트의 참가자 ID가 중복되었거나 올바르지 않습니다.');
  }
  return Number(value);
}

async function getPlayerRowNumbers(playerIds, options = {}) {
  await ensurePlayerSheetHeader();

  const ids = uniquePlayerIds(playerIds);
  const idSet = new Set(ids);
  const rowNumbers = new Map();

  if (!ids.length) {
    return rowNumbers;
  }

  if (!options.forceRefresh && isRowNumberCacheFresh()) {
    ids.forEach((id) => {
      const rowNumber = playerRowNumbers.get(id);

      if (rowNumber) {
        rowNumbers.set(id, rowNumber);
      }
    });

    if (rowNumbers.size === ids.length) {
      return rowNumbers;
    }
  }

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: PLAYER_ID_RANGE,
    valueRenderOption: 'UNFORMATTED_VALUE'
  });

  const nextRowNumbers = new Map();
  rowNumbers.clear();
  (res.data.values || []).forEach((row, index) => {
    if (!index || !normalizeHeaderCell(row[0])) return;
    const id = readPlayerId(row[0], nextRowNumbers);
    nextRowNumbers.set(id, index + 1);
    if (idSet.has(id)) rowNumbers.set(id, index + 1);
  });
  playerRowNumbers = nextRowNumbers;
  playerRowNumbersLoadedAt = Date.now();

  return rowNumbers;
}

async function loadPlayersByIds(playerIds) {
  const ids = uniquePlayerIds(playerIds);

  if (!ids.length) {
    players = [];
    playersCacheComplete = false;
    return players;
  }

  if (playersCacheComplete && isReadCacheFresh(playersLoadedAt, disablePlayerReadCache)) {
    const cachedPlayersById = new Map(players.map((player) => [Number(player.id), player]));

    if (ids.every((id) => cachedPlayersById.has(id))) {
      return ids.map((id) => cachedPlayersById.get(id));
    }
  }

  await ensureDailyGameLimitReset();

  const canUseCachedRowNumbers = isRowNumberCacheFresh() && ids.every((id) => playerRowNumbers.get(id));
  let rowNumbers = await getPlayerRowNumbers(ids);
  let targets = ids
    .map((id) => ({ id, rowNumber: rowNumbers.get(id) }))
    .filter((target) => target.rowNumber);

  if (!targets.length) {
    players = [];
    playersCacheComplete = false;
    return players;
  }

  async function readTargetPlayers() {
    const res = await sheets.spreadsheets.values.batchGet({
      spreadsheetId: SPREADSHEET_ID,
      valueRenderOption: 'UNFORMATTED_VALUE',
      ranges: targets.map((target) => sheetRowRange(PLAYER_SHEET_REF, PLAYER_END_COLUMN, target.rowNumber))
    });

    return (res.data.valueRanges || [])
      .map((valueRange, index) => {
        const row = valueRange.values?.[0];
        if (!isChipInteger(row?.[0]) || Number(row[0]) !== targets[index].id) return null;
        return parsePlayerRow(row, targets[index].rowNumber);
      })
      .filter(Boolean);
  }

  players = await readTargetPlayers();
  playersCacheComplete = false;

  if (canUseCachedRowNumbers && players.length < targets.length) {
    rowNumbers = await getPlayerRowNumbers(ids, { forceRefresh: true });
    targets = ids
      .map((id) => ({ id, rowNumber: rowNumbers.get(id) }))
      .filter((target) => target.rowNumber);
    players = targets.length ? await readTargetPlayers() : [];
    playersCacheComplete = false;
  }

  rememberPlayerRowNumbers(players);

  return players;
}

async function loadRates() {
  await ensureRateSheetHeader();

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: RATE_RANGE,
    valueRenderOption: 'UNFORMATTED_VALUE'
  });
  const rows = res.data.values || [];

  if (rows.length <= 1) {
    await saveRates(DEFAULT_RATES);
    return rates;
  }

  const nextRates = { ...DEFAULT_RATES };

  rows.slice(1).forEach((row) => {
    const color = String(row[0] || '').trim().toLowerCase();
    const value = Number(row[1]);

    if (COLORS.includes(color) && Number.isFinite(value) && value > 0) {
      nextRates[color] = value;
    }
  });

  rates = nextRates;
  markRatesCacheFresh();
  return rates;
}

async function loadRatesCached() {
  if (isReadCacheFresh(ratesLoadedAt)) {
    return rates;
  }

  if (ratesLoadPromise) {
    return ratesLoadPromise;
  }

  ratesLoadPromise = loadRates()
    .finally(() => {
      ratesLoadPromise = null;
    });

  return ratesLoadPromise;
}

async function saveRates(nextRates) {
  await ensureRateSheetHeader();

  const values = Object.fromEntries(
    COLORS.map((color) => [color, Number(nextRates[color])])
  );

  ratesLoadedAt = 0;
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: RATE_WRITE_RANGE,
    valueInputOption: 'RAW',
    requestBody: {
      values: [
        RATE_HEADER,
        ...COLORS.map((color) => [color, values[color]])
      ]
    }
  });

  rates = values;
  markRatesCacheFresh();
  return rates;
}

async function ensureGamePayoutSheet() {
  if (gamePayoutSheetReady) return null;
  await ensureSheetExists(GAME_PAYOUT_SHEET_NAME);
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: GAME_PAYOUT_RANGE
  });
  let rows = response.data.values || [];
  const hasHeader = headerMatches(rows[0] || [], GAME_PAYOUT_HEADER);
  if (!hasHeader || rows.length <= 1) {
    rows = [GAME_PAYOUT_HEADER, ...GAME_PAYOUT_DEFINITIONS];
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: GAME_PAYOUT_WRITE_RANGE,
      valueInputOption: 'RAW',
      requestBody: { values: rows }
    });
  }
  gamePayoutSheetReady = true;
  return rows;
}

async function loadGamePayouts() {
  const preparedRows = await ensureGamePayoutSheet();
  const rows = preparedRows || (await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: GAME_PAYOUT_RANGE
  })).data.values || [];
  const payouts = { ...DEFAULT_GAME_PAYOUTS };
  for (const [key, rawPayout] of rows.slice(1)) {
    const payout = Number(rawPayout);
    if (Object.hasOwn(DEFAULT_GAME_PAYOUTS, key) && Number.isFinite(payout)
        && payout > 0 && payout <= 1000
        && Math.abs(payout * 10 - Math.round(payout * 10)) < 1e-9) {
      payouts[key] = payout;
    }
  }
  return payouts;
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function parseIdArray(value) {
  return parseJsonArray(value)
    .map(Number)
    .filter((id) => Number.isFinite(id));
}

function parseEliminatedPlayers(value) {
  return parseJsonArray(value)
    .map((entry) => ({
      id: Number(entry?.id),
      round: Number(entry?.round)
    }))
    .filter((entry) => Number.isFinite(entry.id) && Number.isFinite(entry.round));
}

function sheetRowRange(sheetRef, endColumn, rowNumber) {
  return `${sheetRef}!A${rowNumber}:${endColumn}${rowNumber}`;
}

async function findSessionRecord(config, id) {
  const byPlayer = config.key === 'playerId';
  const target = byPlayer ? Number(id) : String(id || '');
  if (byPlayer ? !Number.isFinite(target) : !target) return null;

  const { data } = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: config.range
  });
  const rows = data.values || [];
  for (let index = 1; index < rows.length; index++) {
    if (!normalizeHeaderCell(rows[index][0])) continue;
    const session = config.parse(rows[index]);
    const key = byPlayer ? session.playerId : String(session.id);
    if (key === target) return { session, rowNumber: index + 1 };
  }
  return null;
}

async function loadSession(kind, id, { practiceOnly = false } = {}) {
  const config = settlementSessionConfig(kind);
  if (config.key === 'playerId') {
    if (!isChipInteger(id)) throw createHttpError(400, '참가자 정보를 확인해 주세요.');
    id = Number(id);
  }
  const practice = await loadUnrecordedSession(kind, id, config.cache);
  if (practice || practiceOnly) return practice;

  await config.ensure();
  const record = await findSessionRecord(config, id);
  if (!record) {
    config.cache.delete(String(id));
    return null;
  }
  const { session, rowNumber } = record;
  withSessionRowNumber(session, rowNumber);
  config.cache.set(String(session[config.key]), session);
  return session;
}

// Only for already loaded multiplayer sessions that cannot be settled.
async function discardSession(kind, session) {
  const config = settlementSessionConfig(kind);
  if (session.recordResults === false) {
    return deleteUnrecordedSession(kind, session.id, config.cache);
  }
  await clearSingleRow(config.rowRange(session._rowNumber));
  config.cache.delete(String(session.id));
}

async function clearSingleRow(range) {
  await sheets.spreadsheets.values.clear({
    spreadsheetId: SPREADSHEET_ID,
    range
  });
}

function enteredCell(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { userEnteredValue: { numberValue: value } };
  }
  if (typeof value === 'boolean') {
    return { userEnteredValue: { boolValue: value } };
  }
  return { userEnteredValue: { stringValue: value == null ? '' : String(value) } };
}

function updateRowRequest(sheetId, rowNumber, row) {
  return {
    updateCells: {
      start: { sheetId, rowIndex: rowNumber - 1, columnIndex: 0 },
      rows: [{ values: row.map(enteredCell) }],
      fields: 'userEnteredValue'
    }
  };
}

function appendRowRequest(sheetId, row) {
  return {
    appendCells: {
      sheetId,
      rows: [{ values: row.map(enteredCell) }],
      fields: 'userEnteredValue'
    }
  };
}

function clearRowRequest(sheetId, rowNumber, columnCount) {
  return {
    updateCells: {
      start: { sheetId, rowIndex: rowNumber - 1, columnIndex: 0 },
      rows: [{ values: Array.from({ length: columnCount }, () => ({})) }],
      fields: 'userEnteredValue'
    }
  };
}

function withSessionRowNumber(session, rowNumber) {
  Object.defineProperty(session, '_rowNumber', {
    value: rowNumber,
    enumerable: false,
    writable: true
  });
  return session;
}

function practiceSessionNamespace(kind) {
  return `web:${kind}`;
}

async function loadUnrecordedSession(kind, key, cache) {
  const sessionKey = String(key);
  if (!practiceStore) {
    const cached = cache.get(sessionKey);
    return cached?.recordResults === false ? cached : null;
  }

  const stored = await practiceStore.get(practiceSessionNamespace(kind), sessionKey);
  return stored?.recordResults === false ? stored : null;
}

async function saveUnrecordedSession(kind, key, session, cache) {
  const sessionKey = String(key);
  if (practiceStore) {
    return practiceStore.set(practiceSessionNamespace(kind), sessionKey, session);
  }
  cache.set(sessionKey, session);
}

async function deleteUnrecordedSession(kind, key, cache) {
  const sessionKey = String(key);
  if (practiceStore) {
    await practiceStore.delete(practiceSessionNamespace(kind), sessionKey);
  }
  cache.delete(sessionKey);
}

function parseBlackjackSessionRow(row) {
  return {
    playerId: Number(row[0]),
    color: row[1] || '',
    bet: toChipAmount(row[2]),
    deck: parseJsonArray(row[3]),
    playerCards: parseJsonArray(row[4]),
    dealerCards: parseJsonArray(row[5]),
    lastDraw: row[6] || '',
    dealerDraws: parseJsonArray(row[7]),
    done: row[8] === 'true',
    result: row[9] || '',
    logGroupId: row[11] || '',
    payout: Number(row[12]) || DEFAULT_GAME_PAYOUTS.blackjack
  };
}

function blackjackSessionToRow(session) {
  return [
    session.playerId,
    session.color,
    session.bet,
    JSON.stringify(session.deck || []),
    JSON.stringify(session.playerCards || []),
    JSON.stringify(session.dealerCards || []),
    session.lastDraw || '',
    JSON.stringify(session.dealerDraws || []),
    session.done ? 'true' : 'false',
    session.result || '',
    new Date().toISOString(),
    session.logGroupId || '',
    session.payout || DEFAULT_GAME_PAYOUTS.blackjack
  ];
}

function parseBaccaratSessionRow(row) {
  return {
    playerId: Number(row[0]),
    side: row[1] || '',
    color: row[2] || '',
    bet: toChipAmount(row[3]),
    shoe: parseJsonArray(row[4]),
    playerCards: parseJsonArray(row[5]),
    bankerCards: parseJsonArray(row[6]),
    playerThirdCard: row[7] || '',
    bankerThirdCard: row[8] || '',
    playerAction: row[9] || '',
    done: row[10] === 'true',
    outcome: row[11] || '',
    logGroupId: row[13] || '',
    payout: Number(row[14]) || DEFAULT_GAME_PAYOUTS[`baccarat.${String(row[1] || '').toLowerCase()}`]
  };
}

function baccaratSessionToRow(session) {
  return [
    session.playerId,
    session.side,
    session.color,
    session.bet,
    JSON.stringify(session.shoe || []),
    JSON.stringify(session.playerCards || []),
    JSON.stringify(session.bankerCards || []),
    session.playerThirdCard || '',
    session.bankerThirdCard || '',
    session.playerAction || '',
    session.done ? 'true' : 'false',
    session.outcome || '',
    new Date().toISOString(),
    session.logGroupId || '',
    session.payout || DEFAULT_GAME_PAYOUTS[`baccarat.${String(session.side || '').toLowerCase()}`]
  ];
}

function parseRussianRouletteSessionRow(row) {
  const winnerId = Number(row[9]);

  return {
    id: row[0] || '',
    participantIds: parseIdArray(row[1]),
    activeIds: parseIdArray(row[2]),
    eliminated: parseEliminatedPlayers(row[3]),
    color: row[4] || '',
    bet: toChipAmount(row[5]),
    pot: toChipAmount(row[6]),
    round: toChipAmount(row[7]),
    done: row[8] === 'true',
    winnerId: Number.isFinite(winnerId) ? winnerId : null,
    result: row[10] || '',
    lastAction: row[11] || ''
  };
}

function russianRouletteSessionToRow(session) {
  return [
    session.id,
    JSON.stringify(session.participantIds || []),
    JSON.stringify(session.activeIds || []),
    JSON.stringify(session.eliminated || []),
    session.color,
    session.bet,
    session.pot,
    session.round,
    session.done ? 'true' : 'false',
    session.winnerId || '',
    session.result || '',
    session.lastAction || '',
    new Date().toISOString()
  ];
}

function parsePvpSessionRow(row) {
  return {
    id: row[0] || '',
    gameType: row[1] || '',
    playerOneId: Number(row[2]),
    playerTwoId: Number(row[3]),
    color: row[4] || '',
    bet: toChipAmount(row[5]),
    deck: parseJsonArray(row[6]),
    shoe: parseJsonArray(row[7]),
    playerOneCards: parseJsonArray(row[8]),
    playerTwoCards: parseJsonArray(row[9]),
    playerOneAction: row[10] || '',
    playerTwoAction: row[11] || '',
    turn: row[12] || 'playerOne',
    done: row[13] === 'true',
    winnerKey: row[14] || '',
    result: row[15] || ''
  };
}

function pvpSessionToRow(session) {
  return [
    session.id,
    session.gameType,
    session.playerOneId,
    session.playerTwoId,
    session.color,
    session.bet,
    JSON.stringify(session.deck || []),
    JSON.stringify(session.shoe || []),
    JSON.stringify(session.playerOneCards || []),
    JSON.stringify(session.playerTwoCards || []),
    session.playerOneAction || '',
    session.playerTwoAction || '',
    session.turn || '',
    session.done ? 'true' : 'false',
    session.winnerKey || '',
    session.result || '',
    new Date().toISOString()
  ];
}

function parseFormulaHighLowSessionRow(row) {
  return {
    id: row[0] || '',
    participantIds: parseIdArray(row[1]),
    color: row[2] || '',
    bet: toChipAmount(row[3]),
    target: Number(row[4]),
    operatorCards: parseJsonArray(row[5]),
    participantStates: parseJsonArray(row[6]),
    stage: row[7] || 'input',
    winnerIds: parseIdArray(row[8]),
    result: row[9] || '',
    memo: row[10] || '',
    pot: toChipAmount(row[11]),
    roundNumber: readGameLimitValue(row[12])
  };
}

function formulaHighLowSessionToRow(session) {
  return [
    session.id,
    JSON.stringify(session.participantIds || []),
    session.color,
    session.bet,
    Number.isFinite(Number(session.target)) ? session.target : '',
    JSON.stringify(session.operatorCards || []),
    JSON.stringify(session.participantStates || []),
    session.stage || '',
    JSON.stringify(session.winnerIds || []),
    session.result || '',
    session.memo || '',
    session.pot || 0,
    Number.isFinite(Number(session.roundNumber)) ? session.roundNumber : '',
    new Date().toISOString()
  ];
}

function parseLogRow(row) {
  // Apply current display rules without rewriting historical rows.
  const displayText = (text) => {
    if (row[1] === 'groupblackjack') return text.replace(/ \/ 현재 잔고 \w+ -?\d+$/gm, '');
    if (['blackjack', 'baccarat', 'pvpblackjack', 'pvpbaccarat'].includes(row[1])) {
      return formatStoredCardText(text);
    }
    return text;
  };
  return {
    id: Number(row[0]) || Date.parse(row[4]) || 0,
    type: row[1] || '',
    text: displayText(row[2] || ''),
    publicText: displayText(row[3] || row[2] || ''),
    createdAt: row[4] || new Date(Number(row[0]) || Date.now()).toISOString(),
    groupId: row[5] || ''
  };
}

function normalizeLogLimit(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const limit = Math.floor(Number(value));
  return Number.isFinite(limit) && limit > 0
    ? Math.min(limit, MAX_LOG_LIMIT)
    : null;
}

async function loadLimitedLogRows(limit) {
  const idRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: LOG_ID_RANGE
  });
  const rowCount = (idRes.data.values || []).length;

  if (rowCount <= 1) {
    return [];
  }

  const endRow = rowCount;
  const startRow = Math.max(2, endRow - limit + 1);
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${LOG_SHEET_REF}!A${startRow}:F${endRow}`
  });

  return res.data.values || [];
}

async function hasLogGroupId(groupId) {
  const target = String(groupId || '');

  if (!target) {
    return false;
  }

  if (logHistory.some((log) => log.groupId === target)) {
    return true;
  }

  await ensureLogSheetHeader();
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: LOG_GROUP_ID_RANGE
  });

  return (response.data.values || []).slice(1)
    .some((row) => String(row[0] || '') === target);
}

async function loadLogHistory(limitValue) {
  await ensureLogSheetHeader();

  const limit = normalizeLogLimit(limitValue);
  const cacheKey = limit ? `limit:${limit}` : 'all';
  const cached = logReadCache.get(cacheKey);

  if (cached && isReadCacheFresh(cached.loadedAt)) {
    logHistory = cached.logs;
    lastLogText = logHistory[0]?.text || '';
    return logHistory;
  }

  if (logReadPromises.has(cacheKey)) {
    return logReadPromises.get(cacheKey);
  }

  const loadVersion = logReadVersion;
  const loadPromise = (async () => {
    let rows;

    if (limit) {
      rows = await loadLimitedLogRows(limit);
    } else {
      const res = await sheets.spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range: LOG_RANGE
      });
      rows = (res.data.values || []).slice(1);
    }

    const logs = rows
      .filter((row) => row.length)
      .map(parseLogRow)
      .reverse();

    if (loadVersion === logReadVersion) {
      logReadCache.set(cacheKey, { logs, loadedAt: Date.now() });
      logHistory = logs;
      lastLogText = logs[0]?.text || '';
    }
    return logs;
  })().finally(() => {
    if (logReadPromises.get(cacheKey) === loadPromise) {
      logReadPromises.delete(cacheKey);
    }
  });

  logReadPromises.set(cacheKey, loadPromise);
  return loadPromise;
}

async function appendLogToSheet(log) {
  await ensureLogSheetHeader();

  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: LOG_APPEND_RANGE,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: {
      values: [[log.id, log.type, log.text, log.publicText, log.createdAt, log.groupId || '']]
    }
  });
}

function getErrorDetail(err) {
  return err.response?.data?.error?.message || err.message || String(err);
}

function getEnvDebugInfo() {
  const serviceAccountJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  const clientEmail = process.env.GOOGLE_CLIENT_EMAIL || '';
  const privateKey = process.env.GOOGLE_PRIVATE_KEY || '';
  const normalizedPrivateKey = normalizePrivateKey(privateKey);

  return {
    vercel: Boolean(process.env.VERCEL),
    hasServiceAccountJson: Boolean(serviceAccountJson.trim()),
    serviceAccountJsonLength: serviceAccountJson.length,
    serviceAccountJsonLooksJson: serviceAccountJson.trim().startsWith('{'),
    hasClientEmail: Boolean(clientEmail.trim()),
    clientEmailLength: clientEmail.length,
    clientEmailLooksLikeServiceAccount: clientEmail.includes('iam.gserviceaccount.com'),
    hasPrivateKey: Boolean(privateKey.trim()),
    privateKeyLength: privateKey.length,
    privateKeyHasBegin: normalizedPrivateKey.includes('-----BEGIN PRIVATE KEY-----'),
    privateKeyHasEnd: normalizedPrivateKey.includes('-----END PRIVATE KEY-----'),
    privateKeyHasRealNewlines: normalizedPrivateKey.includes('\n'),
    usingCredentialMode: serviceAccountJson.trim()
      ? 'GOOGLE_SERVICE_ACCOUNT_JSON'
      : clientEmail.trim() && privateKey.trim()
        ? 'GOOGLE_CLIENT_EMAIL/GOOGLE_PRIVATE_KEY'
        : 'none'
  };
}

// =========================
// 🧰 공통 함수
// =========================
function chipStr(p) {
  return COLORS.map((color) => `${CHIP_LABELS[color]}:${p[color] || 0}`).join(' ');
}

function validateColor(color) {
  return COLORS.includes(color);
}

function toChipAmount(value) {
  return Math.floor(Number(value));
}

function readChipValue(value) {
  if (value == null || value === '') return 0;
  if (!isChipInteger(value)) throw createHttpError(409, '플레이어 시트의 칩 잔액을 확인해 주세요.');
  return Number(value);
}

function readGameLimitValue(value) {
  const text = String(value ?? '').trim();

  if (!text) {
    return null;
  }

  if (!isChipInteger(text)) throw createHttpError(409, '플레이어 시트의 게임 횟수를 확인해 주세요.');
  return Number(text);
}

function formatGameLimitValue(value) {
  return Number.isFinite(value) ? Math.max(0, value) : '';
}

function getKoreaDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: GAME_LIMIT_RESET_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));

  return `${byType.year}-${byType.month}-${byType.day}`;
}

function getPlayerById(playerId) {
  return players.find((p) => p.id === Number(playerId));
}

function getPlayerTeam(player) {
  const team = String(player?.team || '').trim();
  return team || '팀 없음';
}

function getPlayerChipValue(player, rateMap = rates) {
  return COLORS.reduce((total, color) => total + ((player?.[color] || 0) * (rateMap[color] || 0)), 0);
}

function getLimitGameType(gameType) {
  return String(gameType || '').toLowerCase();
}

function getGameLimitConfig(gameType) {
  return GAME_LIMIT_BY_TYPE.get(getLimitGameType(gameType)) || null;
}

function getGameLimitValue(player, gameType) {
  const config = getGameLimitConfig(gameType);
  return config ? player?.[config.key] : null;
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function assertGameLimitAvailable(player, gameType) {
  const config = getGameLimitConfig(gameType);

  if (!config) {
    return;
  }

  const limit = getGameLimitValue(player, gameType);

  if (Number.isFinite(limit) && limit <= 0) {
    throw createHttpError(400, `${player.name}의 ${config.label} 플레이 가능 횟수가 없습니다.`);
  }
}

function consumeGameLimit(player, gameType) {
  const config = getGameLimitConfig(gameType);

  if (!config) {
    return;
  }

  const limit = getGameLimitValue(player, gameType);

  if (Number.isFinite(limit)) {
    player[config.key] = Math.max(0, limit - 1);
  }
}

function getGameLimits(player) {
  return Object.fromEntries(
    GAME_LIMITS.map((game) => [game.type, player?.[game.key] ?? null])
  );
}

function buildTeamTotals(playerList = players, rateMap = rates) {
  const teams = new Map();

  playerList.filter(Boolean).forEach((player) => {
    const teamName = getPlayerTeam(player);

    if (!teams.has(teamName)) {
      teams.set(teamName, {
        team: teamName,
        playerCount: 0,
        chipTotals: Object.fromEntries(COLORS.map((color) => [color, 0])),
        totalValue: 0
      });
    }

    const team = teams.get(teamName);
    team.playerCount += 1;

    COLORS.forEach((color) => {
      const amount = player[color] || 0;
      team.chipTotals[color] += amount;
      team.totalValue += amount * (rateMap[color] || 0);
    });
  });

  return [...teams.values()].sort((a, b) => b.totalValue - a.totalValue || a.team.localeCompare(b.team));
}

function serializePlayers(playerList = players) {
  return playerList
    .filter(Boolean)
    .map((player) => ({
      id: player.id,
      name: player.name,
      team: player.team || '',
      ...Object.fromEntries(COLORS.map((color) => [color, player[color] || 0])),
      totalValue: getPlayerChipValue(player),
      gameLimits: getGameLimits(player),
      ...Object.fromEntries(GAME_LIMITS.map((game) => [game.key, player[game.key] ?? null]))
    }));
}

function getGamePlayersForMode(playerList, recordResults) {
  return recordResults
    ? playerList
    : playerList.map((player) => (player ? { ...player } : player));
}

function rememberUnrecordedSessionPlayers(session, playerList) {
  if (session?.recordResults !== false) {
    return session;
  }

  session.unrecordedPlayers = Object.fromEntries(
    playerList
      .filter(Boolean)
      .map((player) => [String(player.id), player])
  );
  return session;
}

function getSessionGamePlayer(session, playerId, fallbackPlayer = null) {
  if (session?.recordResults !== false) {
    return fallbackPlayer;
  }

  return session.unrecordedPlayers?.[String(playerId)] || (fallbackPlayer ? { ...fallbackPlayer } : null);
}

function getSessionGamePlayers(session, fallbackPlayers) {
  return fallbackPlayers.map((player) => (
    player ? getSessionGamePlayer(session, player.id, player) : player
  ));
}

function createLogGroupId(type, key = '') {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return [type, key, suffix].filter(Boolean).join(':');
}

function ensureLogGroupId(session, type, key = '') {
  if (!session.logGroupId) {
    session.logGroupId = createLogGroupId(type, key || session.id || session.playerId);
  }

  return session.logGroupId;
}

async function addLog(type, text, publicText = text, options = {}) {
  const log = createLog(type, text, publicText, options);

  await appendLogToSheet(log);
  rememberLog(log);
  return log;
}

function createLog(type, text, publicText = text, options = {}) {
  return {
    id: Date.now(),
    type,
    text,
    publicText,
    createdAt: new Date().toISOString(),
    groupId: options.groupId || ''
  };
}

function rememberLog(log) {
  lastLogText = log.text;
  logHistory = [log, ...logHistory].slice(0, DEFAULT_LOG_LIMIT);
  logReadVersion += 1;
  logReadCache.clear();
  logReadPromises.clear();
}

const sessionConfigs = {
  blackjack: {
    sheetName: BLACKJACK_SESSION_SHEET_NAME,
    columnCount: BLACKJACK_SESSION_HEADER.length,
    ensure: ensureBlackjackSessionSheetHeader,
    row: blackjackSessionToRow,
    range: BLACKJACK_SESSION_RANGE,
    parse: parseBlackjackSessionRow,
    cache: new Map(),
    key: 'playerId'
  },
  baccarat: {
    sheetName: BACCARAT_SESSION_SHEET_NAME,
    columnCount: BACCARAT_SESSION_HEADER.length,
    ensure: ensureBaccaratSessionSheetHeader,
    row: baccaratSessionToRow,
    range: BACCARAT_SESSION_RANGE,
    parse: parseBaccaratSessionRow,
    cache: new Map(),
    key: 'playerId'
  },
  russianRoulette: {
    sheetName: RUSSIAN_ROULETTE_SESSION_SHEET_NAME,
    columnCount: RUSSIAN_ROULETTE_SESSION_HEADER.length,
    ensure: ensureRussianRouletteSessionSheetHeader,
    row: russianRouletteSessionToRow,
    range: RUSSIAN_ROULETTE_SESSION_RANGE,
    parse: parseRussianRouletteSessionRow,
    rowRange: n => sheetRowRange(RUSSIAN_ROULETTE_SESSION_SHEET_REF, 'M', n),
    cache: new Map(),
    key: 'id'
  },
  pvp: {
    sheetName: PVP_SESSION_SHEET_NAME,
    columnCount: PVP_SESSION_HEADER.length,
    ensure: ensurePvpSessionSheetHeader,
    row: pvpSessionToRow,
    range: PVP_SESSION_RANGE,
    parse: parsePvpSessionRow,
    rowRange: n => sheetRowRange(PVP_SESSION_SHEET_REF, 'Q', n),
    cache: new Map(),
    key: 'id'
  },
  formulaHighLow: {
    sheetName: FORMULA_HIGH_LOW_SESSION_SHEET_NAME,
    columnCount: FORMULA_HIGH_LOW_SESSION_HEADER.length,
    ensure: ensureFormulaHighLowSessionSheetHeader,
    row: formulaHighLowSessionToRow,
    range: FORMULA_HIGH_LOW_SESSION_RANGE,
    parse: parseFormulaHighLowSessionRow,
    rowRange: n => sheetRowRange(FORMULA_HIGH_LOW_SESSION_SHEET_REF, 'N', n),
    cache: new Map(),
    key: 'id'
  }
};

function settlementSessionConfig(kind) {
  const config = sessionConfigs[kind];
  if (!config) throw new Error(`알 수 없는 정산 세션 종류입니다: ${kind}`);
  return config;
}

async function commitSettlement({
  changedPlayers = [],
  log: logInput,
  session = null,
  recordResults = true
}) {
  const byId = new Map();
  changedPlayers.filter(Boolean).forEach((player) => {
    const id = Number(player.id);
    if (Number.isFinite(id)) byId.set(id, player);
  });
  const targetPlayers = [...byId.values()];
  const config = session ? settlementSessionConfig(session.kind) : null;
  const log = logInput ? createLog(
    logInput.type,
    logInput.text,
    logInput.publicText,
    { groupId: logInput.groupId }
  ) : null;
  let sessionKey = '';
  try {
    const sessionValue = session?.value || null;
    sessionKey = config
      ? String(session.action === 'delete' ? session.id : sessionValue[config.key])
      : '';

    if (!recordResults) {
      if (config) {
        if (session.action === 'delete') {
          await deleteUnrecordedSession(session.kind, sessionKey, config.cache);
        } else if (session.action === 'save') {
          await saveUnrecordedSession(session.kind, sessionKey, sessionValue, config.cache);
        } else {
          throw new Error(`알 수 없는 정산 세션 작업입니다: ${session.action}`);
        }
      }
      return log;
    }

    if (targetPlayers.some(player => COLORS.some(color =>
      !Number.isSafeInteger(player[color]) || player[color] < 0))) {
      throw createHttpError(400, '정산 가능한 칩 범위를 초과했습니다.');
    }
    await waitForAll([
      targetPlayers.length ? ensurePlayerSheetHeader() : Promise.resolve(),
      log ? ensureLogSheetHeader() : Promise.resolve(),
      config ? config.ensure() : Promise.resolve()
    ]);

    const missingRowIds = targetPlayers
      .filter((player) => !player._rowNumber)
      .map((player) => player.id);
    const playerRowNumbers = await getPlayerRowNumbers(missingRowIds);
    const cachedSession = config?.cache.get(sessionKey);
    const assumeNewSession = session?.action === 'save' && session?.assumeNew === true;
    const sessionRowNumber = config
      ? sessionValue?._rowNumber
        || cachedSession?._rowNumber
        || (assumeNewSession ? null : (await findSessionRecord(config, sessionKey))?.rowNumber)
      : null;

    let sheetIds = await getSheetIds();
    const playerSheetId = targetPlayers.length ? sheetIds.get(PLAYER_SHEET_NAME) : null;
    const logSheetId = log ? sheetIds.get(LOG_SHEET_NAME) : null;
    const sessionSheetId = config ? sheetIds.get(config.sheetName) : null;
    if ((targetPlayers.length && playerSheetId == null) || (log && logSheetId == null)
        || (config && sessionSheetId == null)) {
      sheetIds = await getSheetIds({ forceRefresh: true });
    }

    const freshPlayerSheetId = targetPlayers.length ? sheetIds.get(PLAYER_SHEET_NAME) : null;
    const freshLogSheetId = log ? sheetIds.get(LOG_SHEET_NAME) : null;
    const freshSessionSheetId = config ? sheetIds.get(config.sheetName) : null;
    if ((targetPlayers.length && freshPlayerSheetId == null) || (log && freshLogSheetId == null)
        || (config && freshSessionSheetId == null)) {
      throw new Error('정산에 필요한 시트를 찾을 수 없습니다.');
    }

    const requests = targetPlayers.map((player) => {
      const rowNumber = player._rowNumber || playerRowNumbers.get(Number(player.id));
      if (!rowNumber) throw new Error(`플레이어 행을 찾을 수 없습니다: ${player.id}`);
      return updateRowRequest(freshPlayerSheetId, rowNumber, playerToRow(player));
    });
    if (config) {
      if (session.action === 'delete') {
        if (sessionRowNumber) {
          requests.push(clearRowRequest(freshSessionSheetId, sessionRowNumber, config.columnCount));
        }
      } else if (session.action === 'save') {
        const row = config.row(sessionValue);
        requests.push(sessionRowNumber
          ? updateRowRequest(freshSessionSheetId, sessionRowNumber, row)
          : appendRowRequest(freshSessionSheetId, row));
      } else {
        throw new Error(`알 수 없는 정산 세션 작업입니다: ${session.action}`);
      }
    }
    if (log) requests.push(appendRowRequest(freshLogSheetId, [
      log.id, log.type, log.text, log.publicText, log.createdAt, log.groupId
    ]));

    if (requests.length) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: { requests }
      });
    }

    targetPlayers.forEach((player) => {
      const rowNumber = player._rowNumber || playerRowNumbers.get(Number(player.id));
      if (rowNumber) rememberPlayerRowNumber(player.id, rowNumber);
    });
    if (targetPlayers.length) {
      if (playersCacheComplete) playersLoadedAt = Date.now();
      else invalidatePlayersCache();
    }
    if (config) {
      if (session.action === 'delete') {
        config.cache.delete(sessionKey);
      } else {
        if (sessionRowNumber) withSessionRowNumber(sessionValue, sessionRowNumber);
        config.cache.set(sessionKey, sessionValue);
      }
    }
    if (log) rememberLog(log);
    return log;
  } catch (error) {
    invalidatePlayersCache();
    invalidateSheetIdsCache();
    if (config) config.cache.delete(sessionKey);
    throw error;
  }
}

const CARD_SUITS = { H: '♥', C: '♣', D: '♦', S: '♠' };

function formatCardCodes(text) {
  // Baccarat's deck number identifies a physical card only in the stored shoe and hand.
  if (typeof text !== 'string') return text;
  return text.replace(/\b\d*([HCDS])-(10|[2-9AJQK])\b/g,
    (_, suit, rank) => `${CARD_SUITS[suit]}-${rank}`);
}

function formatStoredCardText(text) {
  // Only format card fields in old logs and replies, leaving player names intact.
  if (typeof text !== 'string') return text;
  return text.replace(/(?:패: |추가 카드: |이번 결과: |^(?:PLAYER|BANKER):? |^블랙잭 · 내 패 |^딜러 ).*/gm, formatCardCodes);
}

function createBlackjackDeck() {
  const suits = ['S', 'H', 'D', 'C'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  return suits.flatMap((suit) => ranks.map((rank) => `${suit}-${rank}`));
}

function drawBlackjackCard(deck) {
  if (!Array.isArray(deck) || !deck.length) {
    throw createHttpError(409, '덱에 남은 카드가 없습니다. 새 판을 시작해 주세요.');
  }

  const index = Math.floor(Math.random() * deck.length);
  const [card] = deck.splice(index, 1);
  return card;
}

function getBlackjackCardRank(card) {
  return String(card).split('-').pop();
}

function getBlackjackHandValue(cards) {
  let value = 0;
  let aces = 0;

  cards.forEach((card) => {
    const rank = getBlackjackCardRank(card);

    if (rank === 'A') {
      aces += 1;
      value += 11;
    } else if (['J', 'Q', 'K'].includes(rank)) {
      value += 10;
    } else {
      value += Number(rank);
    }
  });

  while (value > 21 && aces > 0) {
    value -= 10;
    aces -= 1;
  }

  return value;
}

function cardTurnId(session) {
  const mode = session.recordResults === false ? 'practice' : 'recorded';
  return `${mode}:${session.logGroupId || 'legacy'}:${session.playerCards.length}`;
}

function getBlackjackState(session) {
  const dealerCards = session.dealerCards.map(formatCardCodes);
  return {
    turnId: cardTurnId(session),
    recorded: session.recordResults !== false,
    playerId: session.playerId,
    color: session.color,
    bet: session.bet,
    openCard: dealerCards[0] || '',
    playerCards: session.playerCards.map(formatCardCodes),
    dealerCards,
    playerValue: getBlackjackHandValue(session.playerCards),
    dealerValue: getBlackjackHandValue(session.dealerCards),
    lastDraw: formatCardCodes(session.lastDraw || ''),
    dealerDraws: (session.dealerDraws || []).map(formatCardCodes),
    remainingCards: session.deck ? session.deck.length : 0,
    done: session.done || false,
    result: session.result || '',
    resultChipDelta: Number.isFinite(session.resultChipDelta) ? session.resultChipDelta : null,
    resultChipBalance: Number.isFinite(session.resultChipBalance) ? session.resultChipBalance : null,
    resultChipText: session.resultChipText || ''
  };
}

function blackjackStateText(session) {
  const state = getBlackjackState(session);
  return `플레이어 패: ${state.playerCards.join(', ')} (${state.playerValue})
딜러 패: ${state.dealerCards.join(', ')} (${state.dealerValue})
이번 결과: ${state.lastDraw || '-'}
딜러 추가 카드: ${state.dealerDraws.length ? state.dealerDraws.join(', ') : '-'}
남은 카드: ${state.remainingCards}`;
}

function getSignedChipAmount(amount) {
  const chipAmount = toChipAmount(amount);
  return chipAmount > 0 ? `+${chipAmount}` : String(chipAmount);
}

function getChipLabel(color) {
  return CHIP_LABELS[color] || color;
}

function makeChipResultText(color, delta, balance) {
  const label = getChipLabel(color);
  return `${label} ${getSignedChipAmount(delta)} / 현재 잔고 ${label} ${toChipAmount(balance)}`;
}

function makePlayerChipResultText(player, color, delta) {
  return makeChipResultText(color, delta, player?.[color] || 0);
}

function makePlayerChipResultFromBefore(player, color, beforeBalance) {
  const balance = player?.[color] || 0;
  return makeChipResultText(color, balance - beforeBalance, balance);
}

function makeNamedChipResultText(player, color, delta) {
  return `${player.name}: ${makePlayerChipResultText(player, color, delta)}`;
}

function chipResultLine(resultChipText) {
  return resultChipText ? `\n결과 칩: ${resultChipText}` : '';
}

function setSessionChipResult(player, session, delta) {
  session.resultChipDelta = toChipAmount(delta);
  session.resultChipBalance = player[session.color] || 0;
  session.resultChipText = makeChipResultText(session.color, session.resultChipDelta, session.resultChipBalance);
}

function blackjackChoiceText(session) {
  return session.done ? '' : '\n선택 가능: Hit 또는 Stand';
}

function blackjackChipResultText(session) {
  return session.done ? chipResultLine(session.resultChipText) : '';
}

function makeBlackjackProgressLog(player, session, action, resultText) {
  return `블랙잭 진행
플레이어: ${player.name}
칩: ${session.color} ${session.bet}
행동: ${action}
${blackjackStateText(session)}${blackjackChoiceText(session)}
결과: ${resultText}
현재: ${chipStr(player)}${blackjackChipResultText(session)}`;
}

function getPublicDealerCards(state) {
  if (state.done) {
    return state.dealerCards.join(', ');
  }

  return `${state.openCard || '-'}, Hidden`;
}

function makeBlackjackPublicLog(player, session, action, resultText) {
  const state = getBlackjackState(session);

  if (!session.done) {
    return `플레이어 패: ${state.playerCards.join(', ')} (${state.playerValue})
딜러 패: ${getPublicDealerCards(state)}
선택 가능: Hit 또는 Stand`;
  }

  const dealerValue = session.done ? ` (${state.dealerValue})` : '';

  return `플레이어: ${player.name}
베팅: ${session.color} ${session.bet}
플레이어 패: ${state.playerCards.join(', ')} (${state.playerValue})
딜러 패: ${getPublicDealerCards(state)}${dealerValue}
결과: ${resultText}${blackjackChipResultText(session)}`;
}

function finishBlackjackSession(player, session) {
  const playerValue = getBlackjackHandValue(session.playerCards);

  session.dealerDraws = [];

  if (playerValue <= 21) {
    while (getBlackjackHandValue(session.dealerCards) < 17) {
      const card = drawBlackjackCard(session.deck);
      session.dealerCards.push(card);
      session.dealerDraws.push(card);
    }
  }

  const dealerValue = getBlackjackHandValue(session.dealerCards);

  if (playerValue > 21) {
    player[session.color] -= session.bet;
    session.result = '패배';
    setSessionChipResult(player, session, -session.bet);
  } else if (dealerValue > 21 || playerValue > dealerValue) {
    const profit = payoutChips(session.bet, session.payout || DEFAULT_GAME_PAYOUTS.blackjack);
    player[session.color] += profit;
    session.result = '승리';
    setSessionChipResult(player, session, profit);
  } else if (playerValue < dealerValue) {
    player[session.color] -= session.bet;
    session.result = '패배';
    setSessionChipResult(player, session, -session.bet);
  } else {
    session.result = '무승부';
    setSessionChipResult(player, session, 0);
  }

  session.done = true;
  return session.result;
}

const GROUP_BLACKJACK_MIN_PLAYERS = 2;
const GROUP_BLACKJACK_MAX_PLAYERS = 6;

const GROUP_BLACKJACK_OUTCOME_LABELS = { win: '승리', loss: '패배', draw: '무승부' };

function normalizeGroupBlackjackOutcome(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return Object.keys(GROUP_BLACKJACK_OUTCOME_LABELS).find(key =>
    key === normalized || GROUP_BLACKJACK_OUTCOME_LABELS[key] === normalized
  ) || '';
}

function settleGroupBlackjackResults(
  participantPlayers,
  results,
  payout,
  recordResults = true
) {
  const playerById = new Map(participantPlayers.map((player) => [Number(player.id), player]));
  const counts = { win: 0, loss: 0, draw: 0 };
  const participants = results.map((entry) => {
    const player = playerById.get(entry.playerId);

    if (!player) {
      throw createHttpError(404, '단체 블랙잭 참가자를 찾을 수 없습니다.');
    }

    const { color, bet } = entry;
    let delta = 0;
    if (entry.outcome === 'win') delta = payoutChips(bet, payout);
    if (entry.outcome === 'loss') delta = -bet;
    player[color] += delta;
    counts[entry.outcome] += 1;

    return {
      id: player.id,
      name: player.name,
      color,
      bet,
      delta,
      outcome: entry.outcome,
      result: GROUP_BLACKJACK_OUTCOME_LABELS[entry.outcome],
      resultChipText: makePlayerChipResultText(player, color, delta),
      balanceText: chipStr(player)
    };
  });
  const result = `승리 ${counts.win}명 · 패배 ${counts.loss}명`
    + (counts.draw ? ` · 무승부 ${counts.draw}명` : '');

  return {
    recorded: recordResults,
    gameType: 'groupblackjack',
    color: results.every(r => r.color === results[0].color) ? results[0].color : null,
    bet: results.every(r => r.bet === results[0].bet) ? results[0].bet : null,
    payout,
    done: true,
    result,
    participants,
    resultChipTexts: participants.map((participant) => (
      `${participant.name}: ${participant.resultChipText}`
    ))
  };
}

function makeGroupBlackjackSettlementLog(state) {
  const participantLines = state.participants.map((participant, index) => (
    `${index + 1}. ${participant.name}: ${getChipLabel(participant.color)} ${participant.bet}개 베팅 / ${participant.result} / ${getChipLabel(participant.color)} ${getSignedChipAmount(participant.delta)}`
  ));

  return `단체 블랙잭 수동 정산
승리 순이익 배율: ${state.payout}:1
${participantLines.join('\n')}
결과: ${state.result}`;
}

function getPvpBlackjackWinnerKey(playerOneValue, playerTwoValue) {
  const playerOneBust = playerOneValue > 21;
  const playerTwoBust = playerTwoValue > 21;

  if (playerOneBust && playerTwoBust) {
    return 'tie';
  }

  if (playerOneBust) {
    return 'playerTwo';
  }

  if (playerTwoBust) {
    return 'playerOne';
  }

  if (playerOneValue > playerTwoValue) {
    return 'playerOne';
  }

  if (playerTwoValue > playerOneValue) {
    return 'playerTwo';
  }

  return 'tie';
}

function playRoulette(player, color, bet, extra, numbers, payouts) {
  const { result, win, payout, delta } = settleRoulette(bet, numbers, undefined, roulettePayouts(payouts));
  if (!Number.isSafeInteger(player[color] + delta)) throw createHttpError(400, '정산 가능한 칩 범위를 초과했습니다.');
  player[color] += delta;
  return {
    win,
    payout,
    result,
    extra: { ...extra, result, detail: extra.detail || numbers.join(', ') }
  };
}

function drawHighLowCard() {
  const cards = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const index = Math.floor(Math.random() * cards.length);
  return {
    card: cards[index],
    value: index + 1
  };
}

function playHighLow(player, color, bet, extra, payout) {
  const choice = String(extra.choice || extra.pick || '').toUpperCase();

  if (!['HIGH', 'LOW'].includes(choice)) {
    const err = new Error('하이로우 선택은 HIGH 또는 LOW여야 합니다.');
    err.status = 400;
    throw err;
  }

  const result = drawHighLowCard();
  const outcome = result.value > 7 ? 'HIGH' : result.value < 7 ? 'LOW' : 'PUSH';
  const win = choice === outcome;

  if (outcome === 'PUSH') {
    return {
      win: false,
      push: true,
      extra: {
        ...extra,
        choice,
        card: `${result.card} (${result.value})`
      }
    };
  }

  if (win) {
    player[color] += payoutChips(bet, payout);
  } else {
    player[color] -= bet;
  }

  return {
    win,
    push: false,
    payout,
    extra: {
      ...extra,
      choice,
      card: `${result.card} (${result.value})`
    }
  };
}

function createBaccaratShoe(deckCount = 8) {
  const suits = ['S', 'H', 'D', 'C'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const shoe = [];

  for (let deck = 1; deck <= deckCount; deck += 1) {
    suits.forEach((suit) => {
      ranks.forEach((rank) => {
        shoe.push(`${deck}${suit}-${rank}`);
      });
    });
  }

  return shoe;
}

function drawBaccaratCard(shoe) {
  const index = Math.floor(Math.random() * shoe.length);
  const [card] = shoe.splice(index, 1);
  return card;
}

function getBaccaratCardValue(card) {
  const rank = getBlackjackCardRank(card);

  if (rank === 'A') {
    return 1;
  }

  if (['10', 'J', 'Q', 'K'].includes(rank)) {
    return 0;
  }

  return Number(rank);
}

function getBaccaratTotal(cards) {
  return cards.reduce((sum, card) => sum + getBaccaratCardValue(card), 0) % 10;
}

function shouldBankerDraw(bankerTotal, playerThirdValue) {
  if (bankerTotal <= 2) return true;
  if (bankerTotal === 3) return playerThirdValue !== 8;
  if (bankerTotal === 4) return playerThirdValue >= 2 && playerThirdValue <= 7;
  if (bankerTotal === 5) return playerThirdValue >= 4 && playerThirdValue <= 7;
  if (bankerTotal === 6) return playerThirdValue === 6 || playerThirdValue === 7;
  return false;
}

function isValidBaccaratSide(side) {
  return ['PLAYER', 'BANKER', 'TIE'].includes(side);
}

function isBaccaratNatural(session) {
  return getBaccaratTotal(session.playerCards.slice(0, 2)) >= 8 ||
    getBaccaratTotal(session.bankerCards.slice(0, 2)) >= 8;
}

function startBaccaratHand(player, color, bet, side, payout) {
  if (!isValidBaccaratSide(side)) {
    throw createHttpError(400, '바카라 선택은 PLAYER, BANKER, TIE 중 하나여야 합니다.');
  }
  const shoe = createBaccaratShoe();
  const session = {
    playerId: player.id, side, color, bet, payout, shoe,
    playerCards: [drawBaccaratCard(shoe), drawBaccaratCard(shoe)],
    bankerCards: [drawBaccaratCard(shoe), drawBaccaratCard(shoe)],
    playerThirdCard: '', bankerThirdCard: '', playerAction: '', done: false, outcome: ''
  };
  if (isBaccaratNatural(session)) {
    session.playerAction = 'natural';
    return { session, resultText: finishBaccaratSession(player, session) };
  }
  return { session, resultText: '플레이어 선택 대기' };
}

function applyBaccaratAction(player, session, action) {
  if (!['hit', 'stand'].includes(action)) {
    throw createHttpError(400, '바카라 행동은 hit 또는 stand여야 합니다.');
  }
  if (session.done || isBaccaratNatural(session)) {
    throw createHttpError(400, '이미 승부가 결정된 바카라입니다.');
  }
  session.playerAction = action;
  if (action === 'hit') {
    session.playerThirdCard = drawBaccaratCard(session.shoe);
    session.playerCards.push(session.playerThirdCard);
  }
  return finishBaccaratSession(player, session);
}

function getBaccaratState(session) {
  const playerTotal = getBaccaratTotal(session.playerCards);
  const bankerTotal = getBaccaratTotal(session.bankerCards);
  const push = session.outcome === 'TIE' && session.side !== 'TIE';
  const win = session.side === session.outcome;

  return {
    turnId: cardTurnId(session),
    recorded: session.recordResults !== false,
    playerId: session.playerId,
    side: session.side,
    color: session.color,
    bet: session.bet,
    playerCards: session.playerCards.map(formatCardCodes),
    bankerCards: session.bankerCards.map(formatCardCodes),
    playerTotal,
    bankerTotal,
    playerThirdCard: formatCardCodes(session.playerThirdCard || ''),
    bankerThirdCard: formatCardCodes(session.bankerThirdCard || ''),
    playerAction: session.playerAction || '',
    remainingCards: session.shoe ? session.shoe.length : 0,
    done: session.done || false,
    outcome: session.outcome || '',
    push,
    win,
    resultChipDelta: Number.isFinite(session.resultChipDelta) ? session.resultChipDelta : null,
    resultChipBalance: Number.isFinite(session.resultChipBalance) ? session.resultChipBalance : null,
    resultChipText: session.resultChipText || ''
  };
}

function settleBaccaratBet(player, session) {
  const push = session.outcome === 'TIE' && session.side !== 'TIE';
  const win = session.side === session.outcome;
  const beforeBalance = player[session.color] || 0;

  if (win) {
    const payout = session.payout
      || DEFAULT_GAME_PAYOUTS[`baccarat.${String(session.side || '').toLowerCase()}`];
    player[session.color] += payoutChips(session.bet, payout);
  } else if (!push) {
    player[session.color] -= session.bet;
  }

  setSessionChipResult(player, session, (player[session.color] || 0) - beforeBalance);

  return { win, push };
}

function finishBaccaratSession(player, session) {
  if (!isBaccaratNatural(session)) {
    const bankerTotal = getBaccaratTotal(session.bankerCards);

    if (session.playerThirdCard) {
      const playerThirdValue = getBaccaratCardValue(session.playerThirdCard);

      if (shouldBankerDraw(bankerTotal, playerThirdValue)) {
        session.bankerThirdCard = drawBaccaratCard(session.shoe);
        session.bankerCards.push(session.bankerThirdCard);
      }
    } else if (bankerTotal <= 5) {
      session.bankerThirdCard = drawBaccaratCard(session.shoe);
      session.bankerCards.push(session.bankerThirdCard);
    }
  }

  const playerTotal = getBaccaratTotal(session.playerCards);
  const bankerTotal = getBaccaratTotal(session.bankerCards);

  session.outcome = playerTotal > bankerTotal
    ? 'PLAYER'
    : bankerTotal > playerTotal
      ? 'BANKER'
      : 'TIE';
  session.done = true;

  const { win, push } = settleBaccaratBet(player, session);
  return push ? '무승부(push)' : win ? '승리' : '패배';
}

function baccaratStateText(session) {
  const state = getBaccaratState(session);

  return `PLAYER: ${state.playerCards.join(', ')} (${state.playerTotal})
BANKER: ${state.bankerCards.join(', ')} (${state.bankerTotal})
플레이어 선택: ${state.playerAction || '-'}
플레이어 추가 카드: ${state.playerThirdCard || '-'}
뱅커 추가 카드: ${state.bankerThirdCard || '-'}
남은 카드: ${state.remainingCards}`;
}

function makeBaccaratProgressLog(player, session, action, resultText) {
  return `바카라 진행
플레이어: ${player.name}
베팅: ${session.side} / ${session.color} ${session.bet}
행동: ${action}
${baccaratStateText(session)}
결과: ${session.outcome || resultText}
판정: ${resultText}
현재: ${chipStr(player)}${session.done ? chipResultLine(session.resultChipText) : ''}`;
}

function makeBaccaratPublicLog(player, session, action, resultText) {
  const state = getBaccaratState(session);

  if (!session.done) {
    return `베팅: ${session.side} / ${session.color} ${session.bet}
PLAYER: ${state.playerCards.join(', ')} (${state.playerTotal})
BANKER: ${state.bankerCards.join(', ')} (${state.bankerTotal})
선택 가능: Hit 또는 Stand`;
  }

  return `플레이어: ${player.name}
베팅: ${session.side} / ${session.color} ${session.bet}
행동: ${action}
PLAYER: ${state.playerCards.join(', ')} (${state.playerTotal})
BANKER: ${state.bankerCards.join(', ')} (${state.bankerTotal})
결과: ${state.outcome}
판정: ${resultText}${chipResultLine(session.resultChipText)}`;
}

function settlePvpBet(playerOne, playerTwo, color, bet, winnerKey) {
  if (winnerKey === 'playerOne') {
    playerOne[color] += bet;
    playerTwo[color] -= bet;
  } else if (winnerKey === 'playerTwo') {
    playerOne[color] -= bet;
    playerTwo[color] += bet;
  }
}

function getPvpWinnerName(playerOne, playerTwo, winnerKey) {
  if (winnerKey === 'playerOne') {
    return playerOne.name;
  }

  if (winnerKey === 'playerTwo') {
    return playerTwo.name;
  }

  return '무승부';
}

function getPlayerName(playerId) {
  return getPlayerById(playerId)?.name || `#${playerId}`;
}

function pvpTurnId(session) {
  return [session.id, session.turn, session.playerOneCards.length, session.playerTwoCards.length].join(':');
}

function getPvpSessionState(session) {
  const playerOne = getSessionGamePlayer(
    session,
    session.playerOneId,
    getPlayerById(session.playerOneId)
  );
  const playerTwo = getSessionGamePlayer(
    session,
    session.playerTwoId,
    getPlayerById(session.playerTwoId)
  );
  const playerOneName = playerOne?.name || getPlayerName(session.playerOneId);
  const playerTwoName = playerTwo?.name || getPlayerName(session.playerTwoId);
  const activePlayerName = session.turn === 'playerTwo' ? playerTwoName : playerOneName;
  const state = {
    turnId: pvpTurnId(session),
    recorded: session.recordResults !== false,
    id: session.id,
    gameType: session.gameType,
    playerOne: {
      id: session.playerOneId,
      name: playerOneName,
      balanceText: playerOne ? chipStr(playerOne) : ''
    },
    playerTwo: {
      id: session.playerTwoId,
      name: playerTwoName,
      balanceText: playerTwo ? chipStr(playerTwo) : ''
    },
    color: session.color,
    bet: session.bet,
    playerOneCards: session.playerOneCards.map(formatCardCodes),
    playerTwoCards: session.playerTwoCards.map(formatCardCodes),
    playerOneAction: session.playerOneAction || '',
    playerTwoAction: session.playerTwoAction || '',
    turn: session.turn || 'playerOne',
    activePlayerName,
    done: session.done || false,
    winnerKey: session.winnerKey || '',
    winnerName: session.winnerKey ? getPvpWinnerName({ name: playerOneName }, { name: playerTwoName }, session.winnerKey) : '',
    result: session.result || '',
    playerOneResultChipText: session.playerOneResultChipText || '',
    playerTwoResultChipText: session.playerTwoResultChipText || '',
    resultChipTexts: session.resultChipTexts || [],
    remainingCards: session.gameType === 'pvpbaccarat'
      ? (session.shoe || []).length
      : (session.deck || []).length
  };

  if (session.gameType === 'pvpbaccarat') {
    state.playerOneTotal = getBaccaratTotal(session.playerOneCards);
    state.playerTwoTotal = getBaccaratTotal(session.playerTwoCards);
    state.outcome = session.done
      ? state.playerOneTotal > state.playerTwoTotal
        ? 'PLAYER'
        : state.playerTwoTotal > state.playerOneTotal
          ? 'BANKER'
          : 'TIE'
      : '';
  } else {
    state.playerOneValue = getBlackjackHandValue(session.playerOneCards);
    state.playerTwoValue = getBlackjackHandValue(session.playerTwoCards);
  }

  return state;
}

function getPvpWinnerKey(session) {
  if (session.gameType === 'pvpbaccarat') {
    const playerOneTotal = getBaccaratTotal(session.playerOneCards);
    const playerTwoTotal = getBaccaratTotal(session.playerTwoCards);

    if (playerOneTotal > playerTwoTotal) {
      return 'playerOne';
    }

    if (playerTwoTotal > playerOneTotal) {
      return 'playerTwo';
    }

    return 'tie';
  }

  return getPvpBlackjackWinnerKey(
    getBlackjackHandValue(session.playerOneCards),
    getBlackjackHandValue(session.playerTwoCards)
  );
}

function finishPvpSession(playerOne, playerTwo, session) {
  const winnerKey = getPvpWinnerKey(session);
  const playerOneBefore = playerOne[session.color] || 0;
  const playerTwoBefore = playerTwo[session.color] || 0;
  settlePvpBet(playerOne, playerTwo, session.color, session.bet, winnerKey);
  session.done = true;
  session.winnerKey = winnerKey;
  session.result = winnerKey === 'tie'
    ? '무승부'
    : `${getPvpWinnerName(playerOne, playerTwo, winnerKey)} 승리`;
  session.playerOneResultChipText = makePlayerChipResultFromBefore(playerOne, session.color, playerOneBefore);
  session.playerTwoResultChipText = makePlayerChipResultFromBefore(playerTwo, session.color, playerTwoBefore);
  session.resultChipTexts = [
    `${playerOne.name}: ${session.playerOneResultChipText}`,
    `${playerTwo.name}: ${session.playerTwoResultChipText}`
  ];
  return session.result;
}

function isPvpPlayerDone(session, key) {
  return ['stand', 'bust', 'hit', 'natural'].includes(session[`${key}Action`]);
}

function advancePvpTurnOrFinish(playerOne, playerTwo, session) {
  if (session.gameType === 'pvpbaccarat') {
    if (!isPvpPlayerDone(session, 'playerOne')) {
      session.turn = 'playerOne';
      return '진행 중';
    }

    if (!isPvpPlayerDone(session, 'playerTwo')) {
      session.turn = 'playerTwo';
      return '진행 중';
    }

    return finishPvpSession(playerOne, playerTwo, session);
  }

  if (!isPvpPlayerDone(session, 'playerOne')) {
    session.turn = 'playerOne';
    return '진행 중';
  }

  if (!isPvpPlayerDone(session, 'playerTwo')) {
    session.turn = 'playerTwo';
    return '진행 중';
  }

  return finishPvpSession(playerOne, playerTwo, session);
}

function applyPvpAction(playerOne, playerTwo, session, action) {
  const nextAction = String(action || '').toLowerCase();

  if (!['hit', 'stand'].includes(nextAction)) {
    throw createHttpError(400, '행동은 hit 또는 stand여야 합니다.');
  }

  if (session.done) {
    throw createHttpError(400, '이미 종료된 PVP 게임입니다.');
  }

  const key = session.turn === 'playerTwo' ? 'playerTwo' : 'playerOne';
  const cards = key === 'playerTwo' ? session.playerTwoCards : session.playerOneCards;

  if (isPvpPlayerDone(session, key)) {
    throw createHttpError(400, '이미 행동을 마친 플레이어입니다.');
  }

  if (nextAction === 'hit') {
    if (session.gameType === 'pvpbaccarat') {
      cards.push(drawBaccaratCard(session.shoe));
      session[`${key}Action`] = 'hit';
    } else {
      cards.push(drawBlackjackCard(session.deck));
      session[`${key}Action`] = getBlackjackHandValue(cards) > 21 ? 'bust' : '';
    }
  } else {
    session[`${key}Action`] = 'stand';
  }

  return advancePvpTurnOrFinish(playerOne, playerTwo, session);
}

function makePvpLog(playerOne, playerTwo, session, resultText) {
  const state = getPvpSessionState(session);
  const title = session.gameType === 'pvpbaccarat' ? 'PVP 바카라' : 'PVP 블랙잭';
  const valueLabel = session.gameType === 'pvpbaccarat' ? 'Total' : 'Value';
  const playerOneValue = session.gameType === 'pvpbaccarat' ? state.playerOneTotal : state.playerOneValue;
  const playerTwoValue = session.gameType === 'pvpbaccarat' ? state.playerTwoTotal : state.playerTwoValue;

  return `${title}
플레이어 1: ${playerOne.name}
플레이어 2: ${playerTwo.name}
베팅: ${session.color} ${session.bet}
턴: ${state.done ? '-' : state.activePlayerName}
${playerOne.name} 행동: ${state.playerOneAction || '-'}
${playerTwo.name} 행동: ${state.playerTwoAction || '-'}
${playerOne.name} 패: ${state.playerOneCards.join(', ')} (${valueLabel}: ${playerOneValue})
${playerTwo.name} 패: ${state.playerTwoCards.join(', ')} (${valueLabel}: ${playerTwoValue})
결과: ${resultText}
승자: ${state.winnerName || '-'}
${state.done && state.resultChipTexts.length ? `결과 칩:\n${state.resultChipTexts.join('\n')}` : ''}
${playerOne.name}: ${chipStr(playerOne)}
${playerTwo.name}: ${chipStr(playerTwo)}`;
}

function formatPvpCardsForViewer(cards, valueLabel, value, revealed) {
  if (!revealed) {
    return `비공개 (${valueLabel}: -)`;
  }

  return `${cards.join(', ')} (${valueLabel}: ${value})`;
}

function formatPvpOpponentCardsForViewer(cards, valueLabel, value, revealed, gameType) {
  if (revealed) {
    return formatPvpCardsForViewer(cards, valueLabel, value, true);
  }

  if (gameType === 'pvpblackjack') {
    const visibleCards = cards.length
      ? [cards[0], ...cards.slice(1).map(() => 'HIDDEN')]
      : ['HIDDEN'];

    return `${visibleCards.join(', ')} (${valueLabel}: -)`;
  }

  return formatPvpCardsForViewer(cards, valueLabel, value, false);
}

function makePvpPlayerPublicSection(viewer, state, session, viewerKey) {
  const valueLabel = session.gameType === 'pvpbaccarat' ? 'Total' : 'Value';
  const opponentKey = viewerKey === 'playerOne' ? 'playerTwo' : 'playerOne';
  const viewerCards = state[`${viewerKey}Cards`] || [];
  const opponentCards = state[`${opponentKey}Cards`] || [];
  const viewerValue = session.gameType === 'pvpbaccarat'
    ? state[`${viewerKey}Total`]
    : state[`${viewerKey}Value`];
  const opponentValue = session.gameType === 'pvpbaccarat'
    ? state[`${opponentKey}Total`]
    : state[`${opponentKey}Value`];
  const revealOpponent = Boolean(state.done);

  return `${viewer.name}
내 패: ${formatPvpCardsForViewer(viewerCards, valueLabel, viewerValue, true)}
상대 패: ${formatPvpOpponentCardsForViewer(opponentCards, valueLabel, opponentValue, revealOpponent, session.gameType)}${state.done ? chipResultLine(state[`${viewerKey}ResultChipText`]) : ''}${state.done ? `\n현재 잔고: ${chipStr(viewer)}` : ''}`;
}

function makePvpPublicLog(playerOne, playerTwo, session, resultText) {
  const state = getPvpSessionState(session);
  const title = session.gameType === 'pvpbaccarat' ? 'PVP 바카라' : 'PVP 블랙잭';

  return `${title}
[공통 공개]
플레이어 1: ${playerOne.name}
플레이어 2: ${playerTwo.name}
베팅: ${session.color} ${session.bet}
결과: ${resultText}
승자: ${state.winnerName || '-'}

[플레이어 1 공개]
${makePvpPlayerPublicSection(playerOne, state, session, 'playerOne')}

[플레이어 2 공개]
${makePvpPlayerPublicSection(playerTwo, state, session, 'playerTwo')}`;
}

function playRedBlack(player, color, bet, extra, payout) {
  const pick = String(extra.pick || '').toUpperCase();

  if (!['RED', 'BLACK'].includes(pick)) {
    const err = new Error('레드 앤 블랙 선택은 RED 또는 BLACK이어야 합니다.');
    err.status = 400;
    throw err;
  }

  const result = Math.random() < 0.5 ? 'RED' : 'BLACK';
  const win = pick === result;

  if (win) {
    player[color] += payoutChips(bet, payout);
  } else {
    player[color] -= bet;
  }

  return {
    win,
    payout,
    result,
    extra: {
      ...extra,
      pick,
      result
    }
  };
}

function getRussianRouletteState(session) {
  return {
    recorded: session.recordResults !== false,
    id: session.id,
    participants: session.participantIds.map((id) => ({
      id,
      name: getPlayerName(id)
    })),
    activePlayers: session.activeIds.map((id) => ({
      id,
      name: getPlayerName(id)
    })),
    eliminatedPlayers: session.eliminated.map((entry) => ({
      id: entry.id,
      name: getPlayerName(entry.id),
      round: entry.round
    })),
    winnerId: session.winnerId || null,
    winnerName: session.winnerId ? getPlayerName(session.winnerId) : '',
    color: session.color,
    bet: session.bet,
    pot: session.pot,
    round: session.round,
    done: session.done || false,
    result: session.result || '',
    lastAction: session.lastAction || '',
    resultChipTexts: session.resultChipTexts || []
  };
}

function makeRussianRouletteLog(session) {
  const state = getRussianRouletteState(session);
  const active = state.activePlayers.map((p) => p.name).join(', ') || '-';
  const eliminated = state.eliminatedPlayers.map((p) => `${p.round}R ${p.name}`).join(', ') || '-';

  return `러시안룰렛
참가자: ${state.participants.map((p) => p.name).join(', ')}
생존자: ${active}
탈락자: ${eliminated}
라운드: ${state.round}
베팅: ${state.color} ${state.bet}
팟: ${state.color} ${state.pot}
결과: ${state.lastAction}${state.done ? `\n최종 승자: ${state.winnerName}` : ''}${state.done && state.resultChipTexts.length ? `\n결과 칩:\n${state.resultChipTexts.join('\n')}` : ''}`;
}

function makeRussianRoulettePublicLog(session) {
  const state = getRussianRouletteState(session);
  const active = state.activePlayers.map((p) => p.name).join(', ') || '-';
  const eliminated = state.eliminatedPlayers.map((p) => `${p.round}R ${p.name}`).join(', ') || '-';
  const resultText = state.done
    ? `${state.color} ${state.pot} 지급`
    : state.lastAction;
  const commonText = `생존자: ${active}
탈락자: ${eliminated}
라운드: ${state.round}
결과: ${resultText}${state.done ? `\n최종 승자: ${state.winnerName}` : ''}`;

  if (!state.done || !state.resultChipTexts.length) {
    return commonText;
  }

  const playerSections = state.participants
    .map((player, index) => {
      const resultChipText = state.resultChipTexts.find((text) => text.startsWith(`${player.name}:`))
        || state.resultChipTexts[index]
        || '-';

      return `[${player.name} copy용]
${commonText}
결과 칩:
${resultChipText}`;
    })
    .join('\n\n');

  return `러시안룰렛
${playerSections}`;
}

// =========================
// 🎮 게임별 로그
// =========================
function logRoulette(p, color, bet, pick, detail, result, multiplier, win, resultChipText = '') {
  return `🎡 룰렛
${p.name} | 칩: ${color} ${bet}
베팅 종류: ${pick}
세부: ${detail || '-'}
결과: ${result}
배율: ${multiplier}배
판정: ${win ? '승리' : '패배'}${chipResultLine(resultChipText)}
현재: ${chipStr(p)}`;
}

function logHighLow(p, color, bet, choice, card, multiplier, win, resultChipText = '') {
  return `📈 하이로우
${p.name} | 칩: ${color} ${bet}
선택: ${choice}
오픈 카드: ${card || '-'}
배율: ${multiplier}배
판정: ${multiplier === 'push' ? '무승부' : win ? '승리' : '패배'}${chipResultLine(resultChipText)}
현재: ${chipStr(p)}`;
}

function logBaccarat(p, color, bet, side, result, multiplier, turn, win, resultChipText = '') {
  return `🃏 바카라
${p.name} | 칩: ${color} ${bet}
턴: ${turn}
선택: ${side}
결과: ${result}
배율: ${multiplier}배
판정: ${multiplier === 'push' ? '무승부' : win ? '승리' : '패배'}${chipResultLine(resultChipText)}
현재: ${chipStr(p)}`;
}

function logBlackjack(p, color, bet, action, playerSum, dealerSum, multiplier, turn, win, resultChipText = '') {
  return `♠ 블랙잭
${p.name} | 칩: ${color} ${bet}
턴: ${turn}
행동: ${action}
플레이어: ${playerSum}
딜러: ${dealerSum}
배율: ${multiplier}배
판정: ${win ? '승리' : '패배'}${chipResultLine(resultChipText)}
현재: ${chipStr(p)}`;
}

function logRedBlack(p, color, bet, pick, result, multiplier, win, resultChipText = '') {
  return `🟥⬛ 레드 앤 블랙
${p.name} | 칩: ${color} ${bet}
선택: ${pick}
결과: ${result}
배율: ${multiplier}배
판정: ${win ? '승리' : '패배'}${chipResultLine(resultChipText)}
현재: ${chipStr(p)}`;
}

function getLogJudgement(multiplier, win) {
  return multiplier === 'push' ? '무승부' : win ? '승리' : '패배';
}

function makeGameLog(gameType, p, color, amount, extra, multiplier, win, resultChipText = '') {
  switch (gameType) {
    case 'roulette':
      return logRoulette(
        p,
        color,
        amount,
        extra.pick,
        extra.detail,
        extra.result,
        multiplier,
        win,
        resultChipText
      );
    case 'highlow':
      return logHighLow(
        p,
        color,
        amount,
        extra.choice,
        extra.card,
        multiplier,
        win,
        resultChipText
      );
    case 'baccarat':
      return logBaccarat(
        p,
        color,
        amount,
        extra.side,
        extra.result,
        multiplier,
        extra.turn,
        win,
        resultChipText
      );
    case 'blackjack':
      return logBlackjack(
        p,
        color,
        amount,
        extra.action,
        extra.playerSum,
        extra.dealerSum,
        multiplier,
        extra.turn,
        win,
        resultChipText
      );
    case 'redblack':
      return logRedBlack(
        p,
        color,
        amount,
        extra.pick,
        extra.result,
        multiplier,
        win,
        resultChipText
      );
    default:
      return `🎮 게임 결과
${p.name} | 칩: ${color} ${amount}
배율: ${multiplier}배
판정: ${win ? '승리' : '패배'}${chipResultLine(resultChipText)}
현재: ${chipStr(p)}`;
  }
}

function makeGamePublicLog(gameType, p, color, amount, extra, multiplier, win, resultChipText = '') {
  const judgement = getLogJudgement(multiplier, win);
  const chipLine = chipResultLine(resultChipText);

  switch (gameType) {
    case 'roulette':
      return `플레이어: ${p.name}
베팅: ${color} ${amount}
베팅 종류: ${extra.pick}
결과: ${extra.result}
배율: ${multiplier}배
판정: ${judgement}${chipLine}`;
    case 'highlow':
      return `플레이어: ${p.name}
베팅: ${color} ${amount}
선택: ${extra.choice}
오픈 카드: ${extra.card || '-'}
배율: ${multiplier}배
판정: ${judgement}${chipLine}`;
    case 'baccarat':
      return `플레이어: ${p.name}
베팅: ${extra.side} / ${color} ${amount}
결과: ${extra.result}
배율: ${multiplier}배
판정: ${judgement}${chipLine}`;
    case 'blackjack':
      return `플레이어: ${p.name}
베팅: ${color} ${amount}
턴: ${extra.turn || '-'}
행동: ${extra.action || '-'}
플레이어: ${extra.playerSum || '-'}
딜러: ${extra.dealerSum || '-'}
배율: ${multiplier}배
판정: ${judgement}${chipLine}`;
    case 'redblack':
      return `플레이어: ${p.name}
베팅: ${color} ${amount}
선택: ${extra.pick}
결과: ${extra.result}
배율: ${multiplier}배
판정: ${judgement}${chipLine}`;
    default:
      return `플레이어: ${p.name}
베팅: ${color} ${amount}
배율: ${multiplier}배
판정: ${judgement}${chipLine}`;
  }
}

function makeTransferLog(from, to, color, amount) {
  return `📦 칩 이동
보내는 사람: ${from.name}
받는 사람: ${to.name}
이동 칩: ${color} ${amount}

${from.name}: ${chipStr(from)}
${to.name}: ${chipStr(to)}`;
}

function makeTransferPublicLog(from, to, color, amount) {
  return `받는 사람: ${to.name}
보내는 사람: ${from.name}
이동 칩: ${color} ${amount}`;
}

function makeBalanceSwapLog(first, second) {
  return `잔고 교환
A 캐릭터: ${first.name}
B 캐릭터: ${second.name}

${first.name}: ${chipStr(first)}
${second.name}: ${chipStr(second)}`;
}

function makeBalanceSwapPublicLog(first, second) {
  return `잔고 교환
A 캐릭터: ${first.name}
B 캐릭터: ${second.name}`;
}

function makeConvertLog(p, fromColor, toColor, amount, result) {
  return `💱 환전
플레이어: ${p.name}
변환: ${fromColor} ${amount} → ${toColor} ${result}
기준 비율: ${COLORS.map((color) => `${CHIP_LABELS[color]}=${rates[color]}`).join(', ')}
현재: ${chipStr(p)}`;
}

function makeConvertPublicLog(p, fromColor, toColor, amount, result) {
  return `플레이어: ${p.name}
변환: ${fromColor} ${amount} → ${toColor} ${result}
기준 비율: ${COLORS.map((color) => `${CHIP_LABELS[color]}=${rates[color]}`).join(', ')}`;
}

async function convertChips(player, fromColor, toColor, amount, expectedRates) {
  if (!validateColor(fromColor) || !validateColor(toColor)) {
    throw createHttpError(400, '칩 색이 올바르지 않습니다.');
  }
  if (fromColor === toColor) {
    throw createHttpError(400, '같은 색끼리는 환전할 수 없습니다.');
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw createHttpError(400, '환전 수량은 1 이상의 정수로 입력해 주세요.');
  }
  if (player[fromColor] < amount) {
    throw createHttpError(400, '보유 칩이 부족합니다.');
  }

  const currentRates = await loadRates();
  if (expectedRates !== undefined && (expectedRates?.[fromColor] !== currentRates[fromColor]
      || expectedRates?.[toColor] !== currentRates[toColor])) {
    throw createHttpError(409, '환율이 변경되었습니다. 새로고침 후 예상 지급 수량을 확인해 주세요.');
  }
  const result = convertedChips(amount, currentRates[fromColor], currentRates[toColor]);
  const nextBalance = player[toColor] + result;
  if (!Number.isSafeInteger(result) || !Number.isSafeInteger(nextBalance)) {
    throw createHttpError(400, '환전 가능한 칩 범위를 초과했습니다.');
  }
  if (result <= 0) {
    throw createHttpError(400, '환전 결과가 0입니다.');
  }
  player[fromColor] -= amount;
  player[toColor] = nextBalance;
  return result;
}

function makeChipAdjustLog(p, color, amount, action) {
  const label = action === 'add' ? '추가' : '감소';

  return `관리자 칩 ${label}
플레이어: ${p.name}
변경 칩: ${color} ${amount}
현재: ${chipStr(p)}`;
}

function makeChipAdjustPublicLog(p, color, amount, action) {
  const label = action === 'add' ? '추가' : '감소';

  return `플레이어: ${p.name}
변경: ${color} ${amount} ${label}`;
}

function makeBalanceLog(p) {
  return `현재 잔고
ID: ${p.id}
플레이어: ${p.name}
잔고: ${chipStr(p)}
총 가치: ${getPlayerChipValue(p)}`;
}

function makeBalancePublicLog(p) {
  return `플레이어: ${p.name}
잔고: ${chipStr(p)}
총 가치: ${getPlayerChipValue(p)}`;
}

function makeBalanceCopyPayload(playerList) {
  const balanceTexts = playerList.map(makeBalancePublicLog);

  return {
    balanceText: balanceTexts.join('\n\n'),
    balanceTexts
  };
}

const FORMULA_EPSILON = 1e-9;

function formatFormulaValue(value) {
  if (!Number.isFinite(value)) {
    return '-';
  }

  const rounded = Math.round(value * 10000) / 10000;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

function numberCounts(values) {
  return values.reduce((counts, value) => {
    const key = String(value);
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
}

function countsMatch(first, second) {
  const keys = new Set([...Object.keys(first), ...Object.keys(second)]);

  return [...keys].every((key) => first[key] === second[key]);
}

const COMBINATION_OPERATOR_CARDS = ['+', '-', '*', '/', '^'];
const COMBINATION_OPERATOR_LABELS = {
  '+': '+',
  '-': '-',
  '*': '×',
  '/': '÷',
  '^': '^'
};
const COMBINATION_OPERATOR_ALIASES = {
  '+': '+',
  '＋': '+',
  '-': '-',
  '－': '-',
  '*': '*',
  '×': '*',
  'x': '*',
  'X': '*',
  '/': '/',
  '÷': '/',
  '^': '^',
  '＾': '^'
};
const COMBINATION_NUMBER_CARD_COUNT = 6;
const COMBINATION_TARGET_MIN = 0;
const COMBINATION_TARGET_MAX = 100;

function drawCombinationNumberCard() {
  return Math.floor(Math.random() * 11);
}

function createCombinationParticipantState(playerId) {
  return {
    playerId: Number(playerId),
    numbers: Array.from({ length: COMBINATION_NUMBER_CARD_COUNT }, drawCombinationNumberCard),
    submission: '',
    evaluation: null
  };
}

function drawCombinationTarget() {
  return COMBINATION_TARGET_MIN + Math.floor(Math.random() * (COMBINATION_TARGET_MAX - COMBINATION_TARGET_MIN + 1));
}

function normalizeCombinationParticipantIds({ participantIds = [], playerId, opponentId } = {}) {
  const sourceIds = Array.isArray(participantIds) && participantIds.length
    ? participantIds
    : [playerId, opponentId];

  return [...new Set(sourceIds.map(Number))]
    .filter((id) => Number.isFinite(id));
}

function normalizeCombinationOperator(operator) {
  const normalized = COMBINATION_OPERATOR_ALIASES[String(operator || '')];

  if (!normalized || !COMBINATION_OPERATOR_CARDS.includes(normalized)) {
    throw createHttpError(400, `사용할 수 없는 기호입니다: ${operator}`);
  }

  return normalized;
}

function tokenizeCombinationExpression(expression) {
  const tokens = [];
  const text = String(expression || '');
  let index = 0;

  while (index < text.length) {
    const char = text[index];

    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (/[0-9]/.test(char)) {
      const match = text.slice(index).match(/^\d+/);
      tokens.push({ type: 'number', value: Number(match[0]), raw: match[0] });
      index += match[0].length;
      continue;
    }

    if (COMBINATION_OPERATOR_ALIASES[char]) {
      tokens.push({ type: 'operator', value: normalizeCombinationOperator(char), raw: char });
      index += 1;
      continue;
    }

    throw createHttpError(400, `수식에 사용할 수 없는 문자가 있습니다: ${char}`);
  }

  return tokens;
}

function parseCombinationExpression(expression) {
  const tokens = tokenizeCombinationExpression(expression);

  if (!tokens.length) {
    throw createHttpError(400, '수식을 입력해야 합니다.');
  }

  const hasValidShape = tokens.length % 2 === 1 && tokens.every((token, index) => (
    index % 2 === 0 ? token.type === 'number' : token.type === 'operator'
  ));

  if (!hasValidShape) {
    throw createHttpError(400, '수식은 숫자로 시작하고 숫자로 끝나며 숫자와 기호가 번갈아야 합니다.');
  }

  return {
    numbers: tokens.filter((token) => token.type === 'number').map((token) => token.value),
    operators: tokens.filter((token) => token.type === 'operator').map((token) => token.value),
    tokens,
    expression: tokens
      .map((token) => token.type === 'operator' ? COMBINATION_OPERATOR_LABELS[token.value] : token.raw)
      .join(' ')
  };
}

function usesExactCombinationNumbers(availableNumbers, submittedNumbers) {
  return countsMatch(numberCounts(availableNumbers), numberCounts(submittedNumbers));
}

function applyCombinationOperator(left, operator, right) {
  if (operator === '+') {
    return left + right;
  }

  if (operator === '-') {
    return left - right;
  }

  if (operator === '*') {
    return left * right;
  }

  if (operator === '/') {
    if (Math.abs(right) < FORMULA_EPSILON) {
      throw createHttpError(400, '0으로 나눌 수 없습니다.');
    }

    return left / right;
  }

  if (operator === '^') {
    return Math.pow(left, right);
  }

  throw createHttpError(400, `사용할 수 없는 기호입니다: ${operator}`);
}

function evaluateCombinationParsedExpression(parsed) {
  const precedence = { '+': 1, '-': 1, '*': 2, '/': 2, '^': 3 };
  const values = [];
  const operators = [];

  function applyTopOperator() {
    const operator = operators.pop();
    const right = values.pop();
    const left = values.pop();

    if (left === undefined || right === undefined) {
      throw createHttpError(400, '수식 형식이 올바르지 않습니다.');
    }

    const value = applyCombinationOperator(left, operator, right);

    if (!Number.isFinite(value)) {
      throw createHttpError(400, '수식 결과가 너무 크거나 계산할 수 없습니다.');
    }

    values.push(value);
  }

  parsed.tokens.forEach((token) => {
    if (token.type === 'number') {
      values.push(token.value);
      return;
    }

    while (
      operators.length &&
      (
        precedence[operators[operators.length - 1]] > precedence[token.value] ||
        (
          precedence[operators[operators.length - 1]] === precedence[token.value] &&
          token.value !== '^'
        )
      )
    ) {
      applyTopOperator();
    }

    operators.push(token.value);
  });

  while (operators.length) {
    applyTopOperator();
  }

  if (values.length !== 1 || !Number.isFinite(values[0])) {
    throw createHttpError(400, '수식 결과를 계산할 수 없습니다.');
  }

  return values[0];
}

function evaluateCombinationFormula(playerState, expression, target, playerLabel) {
  try {
    const parsed = parseCombinationExpression(expression);
    const availableNumbers = playerState.numbers || [];
    const invalidNumbers = parsed.numbers.filter((value) => !Number.isInteger(value) || value < 0 || value > 10);

    if (invalidNumbers.length) {
      throw createHttpError(400, '숫자 카드는 0부터 10까지만 사용할 수 있습니다.');
    }

    if (!usesExactCombinationNumbers(availableNumbers, parsed.numbers)) {
      throw createHttpError(400, `보유 숫자 ${formatCombinationNumbers(availableNumbers)}를 모두 정확히 한 번씩 사용해야 합니다.`);
    }

    const value = evaluateCombinationParsedExpression(parsed);
    const distance = Math.abs(value - target);

    return {
      expression: parsed.expression,
      value,
      valueText: formatFormulaValue(value),
      distance,
      distanceText: formatFormulaValue(distance),
      target
    };
  } catch (err) {
    if (err.status) {
      throw createHttpError(err.status, `${playerLabel}: ${err.message}`);
    }

    throw err;
  }
}

function formatCombinationNumbers(numbers) {
  return Array.isArray(numbers) && numbers.length ? numbers.join(', ') : '-';
}

function formatCombinationOperatorsWithInputAliases() {
  return COMBINATION_OPERATOR_CARDS
    .map((operator) => {
      if (operator === '*') {
        return '×(*)';
      }

      if (operator === '/') {
        return '÷(/)';
      }

      return COMBINATION_OPERATOR_LABELS[operator];
    })
    .join(', ');
}

function getCombinationWinnerIds(participantStates) {
  const evaluatedStates = (participantStates || []).filter((state) => state.evaluation);
  const bestDistance = evaluatedStates.reduce((best, state) => (
    state.evaluation.distance < best ? state.evaluation.distance : best
  ), Number.POSITIVE_INFINITY);

  return evaluatedStates
    .filter((state) => Math.abs(state.evaluation.distance - bestDistance) <= FORMULA_EPSILON)
    .map((state) => Number(state.playerId));
}

function getCombinationWinnerNames(winnerIds) {
  return (winnerIds || []).map(getPlayerName).join(', ') || '-';
}

function getCombinationBettingSessionState(session) {
  const resultChipTextByPlayerId = session.resultChipTextByPlayerId || {};
  const participants = (session.participantStates || []).map((state) => ({
    id: Number(state.playerId),
    name: getPlayerName(state.playerId),
    numbers: state.numbers || [],
    operators: COMBINATION_OPERATOR_CARDS.map((operator) => COMBINATION_OPERATOR_LABELS[operator]),
    submission: state.submission || '',
    resultChipText: resultChipTextByPlayerId[Number(state.playerId)] || '',
    evaluation: state.evaluation ? {
      expression: state.evaluation.expression,
      value: state.evaluation.valueText,
      distance: state.evaluation.distanceText
    } : null
  }));

  return {
    recorded: session.recordResults !== false,
    id: session.id,
    gameType: 'combinationbetting',
    participantCount: participants.length,
    participants,
    color: session.color,
    bet: session.bet,
    pot: session.pot || session.bet * participants.length,
    target: session.target,
    operatorCards: COMBINATION_OPERATOR_CARDS.map((operator) => COMBINATION_OPERATOR_LABELS[operator]),
    roundNumber: session.roundNumber,
    stage: session.stage,
    winnerIds: session.winnerIds || [],
    winnerNames: getCombinationWinnerNames(session.winnerIds || []),
    result: session.result || '',
    resultChipTexts: session.resultChipTexts || []
  };
}

function makeCombinationBettingStartLog(participants, session) {
  const hands = (session.participantStates || [])
    .map((state, index) => {
      const player = participants.find((candidate) => Number(candidate.id) === Number(state.playerId));
      return `${index + 1}. ${player?.name || getPlayerName(state.playerId)}: ${formatCombinationNumbers(state.numbers)}`;
    })
    .join('\n');

  return `콤비네이션 베팅 시작
목표 숫자: ${formatFormulaValue(session.target)}
참가자: ${participants.map((player) => player.name).join(', ')}
각자 베팅: ${session.color} ${session.bet}개
총 팟: ${session.color} ${session.pot}개
사용 가능 기호: ${formatCombinationOperatorsWithInputAliases()}
규칙: 보유 숫자 ${COMBINATION_NUMBER_CARD_COUNT}개를 모두 정확히 한 번씩 사용해 숫자와 기호가 번갈아 나오는 수식을 제출합니다.

숫자 카드
${hands}`;
}

function makeCombinationBettingStartPublicLog(participants, session) {
  const playerSections = (session.participantStates || [])
    .map((state, index) => {
      return `[플레이어 ${index + 1} 제출 정보]
숫자: ${formatCombinationNumbers(state.numbers)}
타겟: ${formatFormulaValue(session.target)}
연산자: ${formatCombinationOperatorsWithInputAliases()}
제출 형식: 숫자, 연산자, 숫자, 연산자, 숫자, 연산자, 숫자, 연산자, 숫자, 연산자, 숫자`;
    })
    .join('\n\n');

  return `콤비네이션 베팅 시작
[공통 공개]
목표 숫자: ${formatFormulaValue(session.target)}
참가자: ${participants.map((player) => player.name).join(', ')}
각자 베팅: ${session.color} ${session.bet}개
총 팟: ${session.color} ${session.pot}개
사용 가능 기호: ${formatCombinationOperatorsWithInputAliases()}

${playerSections}`;
}

function makeCombinationBettingSettlementLog(participants, session, payouts) {
  const results = (session.participantStates || [])
    .map((state) => {
      const player = participants.find((candidate) => Number(candidate.id) === Number(state.playerId));
      const evaluation = state.evaluation;
      const payout = payouts.get(Number(state.playerId)) || 0;

      return `${player?.name || getPlayerName(state.playerId)}
숫자: ${formatCombinationNumbers(state.numbers)}
수식: ${evaluation?.expression || state.submission || '-'}
결과값: ${evaluation?.valueText || '-'}
거리: ${evaluation?.distanceText || '-'}
지급: ${session.color} ${payout}개`;
    })
    .join('\n\n');

  const balances = participants
    .map((player) => `${player.name}: ${chipStr(player)}`)
    .join('\n');
  const totalPaid = [...payouts.values()].reduce((sum, amount) => sum + amount, 0);
  const discarded = Math.max(0, session.pot - totalPaid);

  return `콤비네이션 베팅 정산
목표 숫자: ${formatFormulaValue(session.target)}
각자 베팅: ${session.color} ${session.bet}개
총 팟: ${session.color} ${session.pot}개
지급 합계: ${session.color} ${totalPaid}개
버림: ${session.color} ${discarded}개
승자: ${getCombinationWinnerNames(session.winnerIds)}
결과: ${session.result}
${session.resultChipTexts?.length ? `결과 칩:\n${session.resultChipTexts.join('\n')}` : ''}

${results}

현재
${balances}`;
}

function makeCombinationBettingSettlementPublicLog(participants, session, payouts) {
  const totalPaid = [...payouts.values()].reduce((sum, amount) => sum + amount, 0);
  const discarded = Math.max(0, session.pot - totalPaid);
  const commonText = `목표 숫자: ${formatFormulaValue(session.target)}
각자 베팅: ${session.color} ${session.bet}개
총 팟: ${session.color} ${session.pot}개
지급 합계: ${session.color} ${totalPaid}개
버림: ${session.color} ${discarded}개
승자: ${getCombinationWinnerNames(session.winnerIds)}`;

  if (!session.resultChipTexts?.length) {
    return `콤비네이션 베팅 정산
${commonText}`;
  }

  const playerSections = participants
    .map((player, index) => {
      const resultChipText = session.resultChipTexts.find((text) => text.startsWith(`${player.name}:`))
        || session.resultChipTexts[index]
        || '-';

      return `[${player.name} copy용]
${commonText}
결과 칩:
${resultChipText}`;
    })
    .join('\n\n');

  return `콤비네이션 베팅 정산
${playerSections}`;
}

// =========================
// 🌐 페이지 라우팅
// =========================
get('/', (req, res) => {
  res.redirect('/dashboard.html');
});

// =========================
// API
// =========================

// 플레이어 조회
get('/players', async (req, res) => {
  try {
    await waitForAll([loadSheetCached(), loadRatesCached()]);
    res.json(serializePlayers(players));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '플레이어 데이터를 불러오지 못했습니다.' });
  }
});

get('/teams', async (req, res) => {
  try {
    await waitForAll([loadSheetCached(), loadRatesCached()]);
    res.json({
      rates,
      teams: buildTeamTotals(players),
      players: serializePlayers(players)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '팀 데이터를 불러오지 못했습니다.' });
  }
});

// 마지막 로그 조회
get('/logtext', async (req, res) => {
  try {
    const logs = await loadLogHistory(1);
    res.send(logs[0]?.text || lastLogText);
  } catch (err) {
    console.error(err);
    res.status(500).send('로그를 불러오지 못했습니다.');
  }
});

get('/logs', async (req, res) => {
  try {
    const logs = await loadLogHistory(req.query.limit);
    res.json(logs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '로그를 불러오지 못했습니다.', detail: getErrorDetail(err) });
  }
});

get('/debug/env', (req, res) => {
  res.json(getEnvDebugInfo());
});

get('/settings/game-results', async (req, res) => {
  try {
    const enabled = await loadGameResultsEnabled();
    res.json({ enabled });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '게임 결과 반영 설정을 불러오지 못했습니다.' });
  }
});

post('/settings/game-results', async (req, res) => {
  try {
    if (typeof req.body.enabled !== 'boolean') {
      return res.status(400).json({ error: '게임 결과 반영 설정은 true 또는 false여야 합니다.' });
    }

    await saveSettingValue(GAME_RESULTS_ENABLED_KEY, req.body.enabled ? 'true' : 'false');
    return res.json({ ok: true, enabled: req.body.enabled });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: '게임 결과 반영 설정을 저장하지 못했습니다.' });
  }
});

get('/reset-game-limits', async (req, res) => {
  try {
    const reset = await ensureDailyGameLimitReset();
    const today = getKoreaDateKey();

    res.json({
      ok: true,
      reset,
      date: today,
      range: `${PLAYER_SHEET_NAME}!${PLAYER_GAME_LIMIT_RESET_RANGE_START_COLUMN}2:${PLAYER_GAME_LIMIT_RESET_RANGE_END_COLUMN}x`,
      value: DEFAULT_DAILY_GAME_LIMIT
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '게임 횟수 리셋 중 오류가 발생했습니다.' });
  }
});

post('/reset-game-limits', async (req, res) => {
  try {
    const reset = await ensureDailyGameLimitReset();
    const today = getKoreaDateKey();

    res.json({
      ok: true,
      reset,
      date: today,
      range: `${PLAYER_SHEET_NAME}!${PLAYER_GAME_LIMIT_RESET_RANGE_START_COLUMN}2:${PLAYER_GAME_LIMIT_RESET_RANGE_END_COLUMN}x`,
      value: DEFAULT_DAILY_GAME_LIMIT
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '게임 횟수 리셋 중 오류가 발생했습니다.' });
  }
});

post('/logs/test', async (req, res) => {
  try {
    const log = await addLog('test', `로그 저장 테스트\ncreatedAt: ${new Date().toISOString()}`);
    res.json({ ok: true, log, logs: [log] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '로그 저장 테스트 실패', detail: getErrorDetail(err) });
  }
});

async function handleBalanceLog(req, res, playerId) {
  try {
    await waitForAll([
      loadPlayersByIds([playerId]),
      loadRatesCached()
    ]);

    const player = getPlayerById(playerId);

    if (!player) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    const log = await addLog('balance', makeBalanceLog(player), makeBalancePublicLog(player));

    emitRealtime('update', players);
    emitRealtime('log', lastLogText);
    emitRealtime('logs', logHistory);

    res.json({ ok: true, log: log.text, logs: [log], players: serializePlayers([player]) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '잔고 로그를 생성하지 못했습니다.', detail: getErrorDetail(err) });
  }
}

post('/balance-log', async (req, res) => {
  return handleBalanceLog(req, res, req.body.playerId);
});

post('/players/:playerId/balance-log', async (req, res) => {
  return handleBalanceLog(req, res, req.params.playerId);
});

// 관리자 칩 조정
post('/chips/adjust', async (req, res) => {
  try {
    const { playerId, color, amount, action } = req.body;
    await waitForAll([
      loadPlayersByIds([playerId]),
      loadRatesCached()
    ]);

    const player = getPlayerById(playerId);
    const adjustAmount = toChipAmount(amount);
    const normalizedAction = String(action || '').toLowerCase();

    if (!player) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!['add', 'subtract'].includes(normalizedAction)) {
      return res.status(400).json({ error: '조정 방식이 올바르지 않습니다.' });
    }

    if (!Number.isFinite(adjustAmount) || adjustAmount <= 0) {
      return res.status(400).json({ error: '조정 수량이 올바르지 않습니다.' });
    }

    const currentAmount = readChipValue(player[color]);
    const nextAmount = normalizedAction === 'add'
      ? currentAmount + adjustAmount
      : currentAmount - adjustAmount;

    if (nextAmount < 0) {
      return res.status(400).json({ error: '보유 칩이 부족합니다.' });
    }
    if (!Number.isSafeInteger(nextAmount)) {
      return res.status(400).json({ error: '조정 가능한 칩 범위를 초과했습니다.' });
    }

    player[color] = nextAmount;

    const log = await commitSettlement({
      changedPlayers: [player],
      log: {
        type: 'chip-adjust',
        text: makeChipAdjustLog(player, color, adjustAmount, normalizedAction),
        publicText: makeChipAdjustPublicLog(player, color, adjustAmount, normalizedAction)
      }
    });

    emitRealtime('update', players);
    emitRealtime('log', lastLogText);
    emitRealtime('logs', logHistory);

    res.json({
      ok: true,
      log: log.text,
      logs: [log],
      players: serializePlayers([player]),
      ...makeBalanceCopyPayload([player])
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '칩 조정 중 오류가 발생했습니다.' });
  }
});

// 환율 조회
get('/rates', async (req, res) => {
  try {
    const nextRates = await loadRates();
    res.json(nextRates);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '칩 가치를 불러오지 못했습니다.' });
  }
});

// 환율 설정
post('/rates', async (req, res) => {
  try {
    const nextRates = Object.fromEntries(
      COLORS.map((color) => [color, ['number', 'string'].includes(typeof req.body[color])
        ? Number(req.body[color]) : NaN])
    );

    if (COLORS.some((color) => !Number.isFinite(nextRates[color]) || nextRates[color] <= 0)) {
      return res.status(400).json({ error: '비율은 0보다 큰 숫자여야 합니다.' });
    }

    const savedRates = await saveRates(nextRates);

    res.json({ ok: true, rates: savedRates });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '칩 가치를 저장하지 못했습니다.' });
  }
});

// These games debit all players at the start. Find a persisted pot even if
// the browser never received the start response or lost the session ID.
async function findPrepaidGame(kind, ids) {
  const config = settlementSessionConfig(kind);
  if (!(await getSheetIds()).has(config.sheetName)
      && !(await getSheetIds({ forceRefresh: true })).has(config.sheetName)) return null;
  const { data } = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: config.range, valueRenderOption: 'UNFORMATTED_VALUE'
  });
  for (const row of (data.values || []).slice(1)) {
    if (!row[0]) continue;
    const participants = parseIdArray(row[1]);
    if (participants.length !== ids.length || !ids.every(id => participants.includes(id))) continue;
    const session = config.parse(row);
    if (!session.done && (kind !== 'formulaHighLow' || session.stage === 'input')) return session;
  }
  return null;
}

for (const [path, kind, getState] of [
  ['/formula-high-low/current', 'formulaHighLow', getCombinationBettingSessionState],
  ['/russian-roulette/current', 'russianRoulette', getRussianRouletteState]
]) {
  post(path, async (req, res) => {
    const ids = (req.body.participantIds || []).map(Number);
    if (ids.length < 2) return res.status(400).json({ error: '원래 참가자를 모두 선택해 주세요.' });
    try {
      const session = await findPrepaidGame(kind, ids);
      if (!session) return res.status(404).json({ error: '선택한 참가자들의 진행 중인 저장 판이 없습니다.' });
      await loadPlayersByIds(ids);
      if (!ids.every(getPlayerById)) return res.status(409).json({ error: '원래 참가자 행을 복구한 뒤 다시 확인하세요.' });
      res.json({ ok: true, recorded: true, state: getState(session), players: serializePlayers(ids.map(getPlayerById)) });
    } catch {
      res.status(503).json({ error: '저장된 판을 확인하지 못했습니다. 잠시 후 다시 시도하세요.' });
    }
  });
}

post('/formula-high-low/start', async (req, res) => {
  try {
    const recordResults = await loadGameResultsEnabled(req.body.expectedRecorded);
    const { color, amount, roundNumber } = req.body;
    const bet = toChipAmount(amount);
    const parsedRoundNumber = toChipAmount(roundNumber);
    const participantIds = normalizeCombinationParticipantIds(req.body);

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!Number.isSafeInteger(bet) || bet < 0) {
      return res.status(400).json({ error: '베팅 수량이 올바르지 않습니다.' });
    }

    if (!Number.isSafeInteger(bet * participantIds.length)) {
      return res.status(400).json({ error: '정산 가능한 칩 범위를 초과했습니다.' });
    }
    if (participantIds.length < 2) {
      return res.status(400).json({ error: '콤비네이션 베팅은 2명 이상 참여해야 합니다.' });
    }
    if (recordResults && await findPrepaidGame('formulaHighLow', participantIds)) {
      return res.status(409).json({ error: '같은 참가자의 조합 베팅이 있습니다. 저장된 판 이어하기를 눌러 주세요.' });
    }

    await loadPlayersByIds(participantIds);

    const sheetParticipants = participantIds.map(getPlayerById);

    if (sheetParticipants.some((player) => !player)) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    const participants = getGamePlayersForMode(sheetParticipants, recordResults);

    if (participants.some((player) => player[color] < bet)) {
      return res.status(400).json({ error: '모든 참가자가 베팅할 칩을 보유해야 합니다.' });
    }

    participants.forEach((player) => {
      player[color] -= bet;
    });

    const session = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      participantIds,
      color,
      bet,
      target: drawCombinationTarget(),
      operatorCards: [...COMBINATION_OPERATOR_CARDS],
      participantStates: participantIds.map(createCombinationParticipantState),
      pot: bet * participantIds.length,
      roundNumber: Number.isFinite(parsedRoundNumber) && parsedRoundNumber > 0 ? parsedRoundNumber : null,
      stage: 'input',
      winnerIds: [],
      result: '',
      memo: '',
      recordResults
    };
    rememberUnrecordedSessionPlayers(session, participants);

    const log = await commitSettlement({
      changedPlayers: participants,
      session: { kind: 'formulaHighLow', action: 'save', value: session, assumeNew: true },
      log: {
        type: 'formulahighlow',
        text: makeCombinationBettingStartLog(participants, session),
        publicText: makeCombinationBettingStartPublicLog(participants, session)
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({
      ok: true,
      recorded: recordResults,
      state: getCombinationBettingSessionState(session),
      log: log.text,
      logs: [log],
      players: serializePlayers(participants)
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '콤비네이션 베팅 시작 중 오류가 발생했습니다.' });
  }
});

post('/formula-high-low/final-card', async (req, res) => {
  try {
    const { sessionId } = req.body;
    const session = await loadSession('formulaHighLow', sessionId);

    if (!session) {
      return res.status(400).json({ error: '진행 중인 콤비네이션 베팅이 없습니다.' });
    }

    res.json({
      ok: true,
      state: getCombinationBettingSessionState(session),
      log: '',
      logs: [],
      players: []
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '콤비네이션 베팅 상태 조회 중 오류가 발생했습니다.' });
  }
});

async function handleFormulaHighLowResolve(req, res) {
  try {
    const {
      sessionId,
      submissions = []
    } = req.body;
    const session = await loadSession('formulaHighLow', sessionId);

    if (!session) {
      return res.status(400).json({ code: 'SESSION_ENDED', error: '진행 중인 콤비네이션 베팅이 없습니다. 진행 기록을 확인하세요.' });
    }

    if (session.stage !== 'input') {
      return res.status(400).json({ error: '정산할 수 없는 단계입니다.' });
    }

    const recordResults = session.recordResults !== false;

    await loadPlayersByIds(session.participantIds);

    const sheetParticipants = session.participantIds.map(getPlayerById);

    if (sheetParticipants.some((player) => !player)) {
      return res.status(409).json({ error: '참가자가 누락되어 정산을 보류했습니다. 원래 참가자 행을 복구한 뒤 다시 정산하세요.' });
    }

    const participants = getSessionGamePlayers(session, sheetParticipants);
    const participantById = new Map(participants.map((player) => [Number(player.id), player]));

    const submissionByPlayerId = new Map(
      (Array.isArray(submissions) ? submissions : [])
        .map((entry) => [Number(entry?.playerId), String(entry?.formula || '').trim()])
        .filter(([playerId]) => Number.isFinite(playerId))
    );
    const missingPlayers = session.participantIds
      .filter((playerId) => !submissionByPlayerId.get(Number(playerId)))
      .map(getPlayerName);

    if (missingPlayers.length) {
      return res.status(400).json({ error: `수식을 입력하지 않은 참가자가 있습니다: ${missingPlayers.join(', ')}` });
    }

    session.participantStates = (session.participantStates || []).map((state) => {
      const player = participants.find((candidate) => Number(candidate.id) === Number(state.playerId));
      const formula = submissionByPlayerId.get(Number(state.playerId));
      const evaluation = evaluateCombinationFormula(
        state,
        formula,
        session.target,
        player?.name || getPlayerName(state.playerId)
      );

      return {
        ...state,
        submission: formula,
        evaluation
      };
    });

    const winnerIds = getCombinationWinnerIds(session.participantStates);

    if (!winnerIds.length) {
      throw createHttpError(400, '승자를 계산할 수 없습니다.');
    }

    const payouts = new Map();
    const baseShare = Math.floor(session.pot / winnerIds.length);

    winnerIds.forEach((winnerId) => {
      const player = participantById.get(Number(winnerId));
      const payout = baseShare;

      player[session.color] += payout;
      payouts.set(Number(winnerId), payout);
    });

    session.stage = 'done';
    session.winnerIds = winnerIds;
    session.memo = '';
    session.result = winnerIds.length === 1
      ? `${getPlayerName(winnerIds[0])} 승리`
      : `동점 / 팟 분배: ${getCombinationWinnerNames(winnerIds)}`;
    session.resultChipTextByPlayerId = Object.fromEntries(
      participants.map((player) => {
        const payout = payouts.get(Number(player.id)) || 0;
        return [Number(player.id), makeChipResultText(session.color, payout - session.bet, player[session.color] || 0)];
      })
    );
    session.resultChipTexts = participants.map((player) => (
      `${player.name}: ${session.resultChipTextByPlayerId[Number(player.id)]}`
    ));

    const log = await commitSettlement({
      changedPlayers: participants,
      session: { kind: 'formulaHighLow', action: 'delete', id: session.id },
      log: {
        type: 'formulahighlow',
        text: makeCombinationBettingSettlementLog(participants, session, payouts),
        publicText: makeCombinationBettingSettlementPublicLog(participants, session, payouts)
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({
      ok: true,
      recorded: recordResults,
      state: getCombinationBettingSessionState(session),
      pot: session.pot,
      payout: Object.fromEntries(payouts),
      winnerIds,
      log: log.text,
      logs: [log],
      players: serializePlayers(participants)
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '콤비네이션 베팅 정산 중 오류가 발생했습니다.' });
  }
}

post('/formula-high-low/resolve', handleFormulaHighLowResolve);
post('/formula-high-low/settle', handleFormulaHighLowResolve);

post('/pvp-baccarat/start', async (req, res) => {
  try {
    const recordResults = await loadGameResultsEnabled(req.body.expectedRecorded);
    const { playerId, opponentId, color, amount } = req.body;
    await loadPlayersByIds([playerId, opponentId]);
    const [playerOne, playerTwo] = getGamePlayersForMode(
      [getPlayerById(playerId), getPlayerById(opponentId)],
      recordResults
    );
    const bet = toChipAmount(amount);

    if (!playerOne || !playerTwo) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (playerOne.id === playerTwo.id) {
      return res.status(400).json({ error: '서로 다른 플레이어를 선택해야 합니다.' });
    }

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!Number.isSafeInteger(bet) || bet < 0) {
      return res.status(400).json({ error: '베팅 수량이 올바르지 않습니다.' });
    }

    if (playerOne[color] < bet || playerTwo[color] < bet) {
      return res.status(400).json({ error: '두 플레이어 모두 베팅할 칩을 보유해야 합니다.' });
    }

    const shoe = createBaccaratShoe();
    const session = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      gameType: 'pvpbaccarat',
      playerOneId: playerOne.id,
      playerTwoId: playerTwo.id,
      color,
      bet,
      shoe,
      deck: [],
      playerOneCards: [drawBaccaratCard(shoe), drawBaccaratCard(shoe)],
      playerTwoCards: [drawBaccaratCard(shoe), drawBaccaratCard(shoe)],
      playerOneAction: '',
      playerTwoAction: '',
      turn: 'playerOne',
      done: false,
      winnerKey: '',
      result: '',
      recordResults
    };
    rememberUnrecordedSessionPlayers(session, [playerOne, playerTwo]);

    const log = await commitSettlement({
      changedPlayers: [playerOne, playerTwo],
      session: { kind: 'pvp', action: 'save', value: session, assumeNew: true },
      log: {
        type: 'pvpbaccarat',
        text: makePvpLog(playerOne, playerTwo, session, '진행 중'),
        publicText: makePvpPublicLog(playerOne, playerTwo, session, '진행 중')
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({ ok: true, recorded: recordResults, state: getPvpSessionState(session), log: log.text, logs: [log], players: serializePlayers([playerOne, playerTwo]) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'PVP 바카라 처리 중 오류가 발생했습니다.' });
  }
});

post('/pvp-blackjack/start', async (req, res) => {
  try {
    const recordResults = await loadGameResultsEnabled(req.body.expectedRecorded);
    const { playerId, opponentId, color, amount } = req.body;
    await loadPlayersByIds([playerId, opponentId]);
    const [playerOne, playerTwo] = getGamePlayersForMode(
      [getPlayerById(playerId), getPlayerById(opponentId)],
      recordResults
    );
    const bet = toChipAmount(amount);

    if (!playerOne || !playerTwo) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (playerOne.id === playerTwo.id) {
      return res.status(400).json({ error: '서로 다른 플레이어를 선택해야 합니다.' });
    }

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!Number.isSafeInteger(bet) || bet < 0) {
      return res.status(400).json({ error: '베팅 수량이 올바르지 않습니다.' });
    }

    if (playerOne[color] < bet || playerTwo[color] < bet) {
      return res.status(400).json({ error: '두 플레이어 모두 베팅할 칩을 보유해야 합니다.' });
    }

    const deck = createBlackjackDeck();
    const session = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      gameType: 'pvpblackjack',
      playerOneId: playerOne.id,
      playerTwoId: playerTwo.id,
      color,
      bet,
      deck,
      shoe: [],
      playerOneCards: [drawBlackjackCard(deck), drawBlackjackCard(deck)],
      playerTwoCards: [drawBlackjackCard(deck), drawBlackjackCard(deck)],
      playerOneAction: '',
      playerTwoAction: '',
      turn: 'playerOne',
      done: false,
      winnerKey: '',
      result: '',
      recordResults
    };
    rememberUnrecordedSessionPlayers(session, [playerOne, playerTwo]);

    const log = await commitSettlement({
      changedPlayers: [playerOne, playerTwo],
      session: { kind: 'pvp', action: 'save', value: session, assumeNew: true },
      log: {
        type: 'pvpblackjack',
        text: makePvpLog(playerOne, playerTwo, session, '진행 중'),
        publicText: makePvpPublicLog(playerOne, playerTwo, session, '진행 중')
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({ ok: true, recorded: recordResults, state: getPvpSessionState(session), log: log.text, logs: [log], players: serializePlayers([playerOne, playerTwo]) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'PVP 블랙잭 처리 중 오류가 발생했습니다.' });
  }
});

post('/pvp/action', async (req, res) => {
  try {
    const { sessionId, action } = req.body;
    const session = await loadSession('pvp', sessionId);

    if (!session) {
      return res.status(400).json({ code: 'SESSION_ENDED', error: '진행 중인 PVP 게임이 없습니다. 진행 기록을 확인하세요.' });
    }

    await loadPlayersByIds([session.playerOneId, session.playerTwoId]);
    const sheetPlayerOne = getPlayerById(session.playerOneId);
    const sheetPlayerTwo = getPlayerById(session.playerTwoId);

    if (!sheetPlayerOne || !sheetPlayerTwo) {
      await discardSession('pvp', session);
      return res.status(404).json({ code: 'SESSION_ENDED', error: '플레이어를 찾을 수 없어 세션을 종료했습니다.' });
    }

    const recordResults = session.recordResults !== false;
    const [playerOne, playerTwo] = getSessionGamePlayers(
      session,
      [sheetPlayerOne, sheetPlayerTwo]
    );

    if (req.body.turnId !== undefined && req.body.turnId !== pvpTurnId(session)) {
      return res.status(409).json({
        error: '이미 진행된 차례입니다. 현재 패와 다음 참가자를 확인하세요.',
        state: getPvpSessionState(session)
      });
    }
    if (playerOne[session.color] < session.bet || playerTwo[session.color] < session.bet) {
      return res.status(409).json({ error: '두 플레이어가 베팅 칩을 보유하면 게임을 계속할 수 있습니다.' });
    }
    const resultText = applyPvpAction(playerOne, playerTwo, session, action);
    const log = await commitSettlement({
      changedPlayers: session.done ? [playerOne, playerTwo] : [],
      session: session.done
        ? { kind: 'pvp', action: 'delete', id: session.id }
        : { kind: 'pvp', action: 'save', value: session },
      log: {
        type: session.gameType,
        text: makePvpLog(playerOne, playerTwo, session, resultText),
        publicText: makePvpPublicLog(playerOne, playerTwo, session, resultText)
      },
      recordResults
    });

    if (recordResults) {
      if (session.done) {
        emitRealtime('update', players);
      }
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({ ok: true, recorded: recordResults, state: getPvpSessionState(session), log: log.text, logs: [log], players: serializePlayers([playerOne, playerTwo]) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'PVP 진행 중 오류가 발생했습니다.' });
  }
});

post('/group-blackjack/settle', async (req, res) => {
  try {
    const recordResults = await loadGameResultsEnabled(req.body.expectedRecorded);
    const rawResults = Array.isArray(req.body.results) ? req.body.results : [];
    const results = rawResults.map((entry) => ({
      playerId: Number(entry?.playerId),
      color: entry?.color === undefined ? req.body.color : entry.color,
      bet: entry?.amount === undefined ? toChipAmount(req.body.amount) : entry.amount,
      outcome: normalizeGroupBlackjackOutcome(entry?.outcome)
    }));
    const participantIds = results.map((entry) => entry.playerId);
    const requestId = String(req.body.requestId || '').trim();
    const groupId = `groupblackjack:${requestId}`;

    if (
      results.length < GROUP_BLACKJACK_MIN_PLAYERS
      || results.length > GROUP_BLACKJACK_MAX_PLAYERS
    ) {
      return res.status(400).json({
        error: `단체 블랙잭은 ${GROUP_BLACKJACK_MIN_PLAYERS}~${GROUP_BLACKJACK_MAX_PLAYERS}명만 정산할 수 있습니다.`
      });
    }

    if (rawResults.some(entry => !isChipInteger(entry?.playerId))) {
      return res.status(400).json({ error: '참가자 정보가 올바르지 않습니다.' });
    }

    if (new Set(participantIds).size !== participantIds.length) {
      return res.status(400).json({ error: '서로 다른 참가자를 선택해 주세요.' });
    }

    if (results.some((entry) => !entry.outcome)) {
      return res.status(400).json({ error: '각 참가자의 결과는 승리, 패배, 무승부 중 하나여야 합니다.' });
    }

    if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) {
      return res.status(400).json({ error: '정산 요청 정보가 올바르지 않습니다.' });
    }

    if (results.some(({ color }) => !validateColor(color))) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (results.some(({ bet }) => !Number.isSafeInteger(bet) || bet < 0)) {
      return res.status(400).json({ error: '베팅 수량이 올바르지 않습니다.' });
    }

    if (recordResults && await hasLogGroupId(groupId)) {
      await loadPlayersByIds(participantIds);
      return res.status(409).json({
        code: 'GROUP_BLACKJACK_ALREADY_SETTLED',
        error: '이미 적용된 단체 블랙잭 정산입니다.',
        players: serializePlayers(participantIds.map(getPlayerById).filter(Boolean))
      });
    }

    const [, payouts] = await waitForAll([
      loadPlayersByIds(participantIds),
      loadGamePayouts()
    ]);
    const sheetParticipantPlayers = participantIds.map(getPlayerById);

    if (sheetParticipantPlayers.some((player) => !player)) {
      return res.status(404).json({ error: '참가자를 찾을 수 없습니다.' });
    }

    const participantPlayers = getGamePlayersForMode(sheetParticipantPlayers, recordResults);

    const shortPlayers = participantPlayers
      .filter((player, index) => player[results[index].color] < results[index].bet)
      .map((player) => player.name);

    if (shortPlayers.length) {
      return res.status(400).json({
        error: `베팅 칩이 부족한 참가자: ${shortPlayers.join(', ')}`
      });
    }

    const state = settleGroupBlackjackResults(
      participantPlayers,
      results,
      payouts.blackjack,
      recordResults
    );
    const logText = makeGroupBlackjackSettlementLog(state);
    const log = await commitSettlement({
      changedPlayers: participantPlayers,
      log: {
        type: 'groupblackjack',
        text: logText,
        publicText: logText,
        groupId
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    return res.json({
      ok: true,
      recorded: recordResults,
      state,
      result: state.result,
      log: log.text,
      logs: [log],
      players: serializePlayers(participantPlayers)
    });
  } catch (err) {
    console.error(err);
    return res.status(err.status || 500).json({
      error: err.message || '단체 블랙잭 정산 중 오류가 발생했습니다.'
    });
  }
});

for (const [kind, getState] of [['blackjack', getBlackjackState], ['baccarat', getBaccaratState]]) {
  post(`/${kind}/current`, async (req, res) => {
    try {
      const session = await loadSession(kind, req.body.playerId);
      if (!session || session.done) {
        return res.status(404).json({ error: '진행 중인 판이 없습니다. 최근 정산은 진행 기록을 확인하세요.' });
      }
      res.json({ ok: true, state: getState(session) });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.status === 400 ? err.message : '진행 중인 판을 확인하지 못했습니다.' });
    }
  });
}

async function assertNewCardHand(kind, player, recordResults) {
  const open = await loadSession(kind, player.id, { practiceOnly: !recordResults });
  if (open && !open.done) {
    throw createHttpError(409, '진행 중인 판이 있습니다. 이어하기를 눌러 확인하세요.');
  }
}

post('/blackjack/start', async (req, res) => {
  try {
    const recordResults = await loadGameResultsEnabled(req.body.expectedRecorded);
    const { playerId, color, amount } = req.body;
    const [, payouts] = await waitForAll([loadPlayersByIds([playerId]), loadGamePayouts()]);
    const [player] = getGamePlayersForMode([getPlayerById(playerId)], recordResults);
    const bet = toChipAmount(amount);

    if (!player) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!Number.isSafeInteger(bet) || bet < 0) {
      return res.status(400).json({ error: '베팅 수량이 올바르지 않습니다.' });
    }

    if (player[color] < bet) {
      return res.status(400).json({ error: '보유 칩이 부족합니다.' });
    }

    await assertNewCardHand('blackjack', player, recordResults);
    assertGameLimitAvailable(player, 'blackjack');
    consumeGameLimit(player, 'blackjack');

    const deck = createBlackjackDeck();
    const playerCards = [drawBlackjackCard(deck), drawBlackjackCard(deck)];
    const dealerCards = [drawBlackjackCard(deck), drawBlackjackCard(deck)];

    const session = {
      playerId: player.id,
      color,
      bet,
      payout: payouts.blackjack,
      deck,
      playerCards,
      dealerCards,
      logGroupId: createLogGroupId('blackjack', player.id),
      lastDraw: `시작 카드: 플레이어 ${playerCards.join(', ')} / 딜러 ${dealerCards.join(', ')}`,
      recordResults
    };
    rememberUnrecordedSessionPlayers(session, [player]);

    const openingBlackjack = getBlackjackHandValue(playerCards) === 21
      || getBlackjackHandValue(dealerCards) === 21;
    const resultText = openingBlackjack
      ? finishBlackjackSession(player, session)
      : '진행 중';

    const log = await commitSettlement({
      changedPlayers: [player],
      session: openingBlackjack ? null : { kind: 'blackjack', action: 'save', value: session },
      log: {
        type: 'blackjack',
        text: makeBlackjackProgressLog(player, session, 'start', resultText),
        publicText: makeBlackjackPublicLog(player, session, 'start', resultText),
        groupId: session.logGroupId
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({ ok: true, recorded: recordResults, state: getBlackjackState(session), log: log.text, logs: [log], players: serializePlayers([player]) });
  } catch (err) {
    if (err.status !== 409) console.error(err);
    res.status(err.status || 500).json({ error: err.message || '블랙잭 시작 중 오류가 발생했습니다.' });
  }
});

post('/blackjack/action', async (req, res) => {
  try {
    const { playerId, action } = req.body;
    const [session] = await waitForAll([
      loadSession('blackjack', playerId),
      loadPlayersByIds([playerId])
    ]);
    const sheetPlayer = getPlayerById(playerId);

    if (!sheetPlayer) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (!session || session.done) {
      return res.status(400).json({ error: '진행 중인 블랙잭이 없습니다.' });
    }
    if (req.body.turnId !== undefined && req.body.turnId !== cardTurnId(session)) {
      return res.status(409).json({ error: '이미 진행된 차례입니다. 이어하기로 현재 패를 확인하세요.' });
    }

    const recordResults = session.recordResults !== false;
    const player = getSessionGamePlayer(session, session.playerId, sheetPlayer);

    if (player[session.color] < session.bet) {
      return res.status(409).json({ error: '베팅 칩을 보유하면 블랙잭을 계속할 수 있습니다.' });
    }
    if (action === 'hit') {
      const card = drawBlackjackCard(session.deck);
      session.playerCards.push(card);
      session.lastDraw = `플레이어 hit: ${card}`;
    } else if (action === 'stand') {
      session.lastDraw = '플레이어 stand';
    } else {
      return res.status(400).json({ error: '블랙잭 행동이 올바르지 않습니다.' });
    }

    const done = action === 'stand' || getBlackjackHandValue(session.playerCards) >= 21;
    const resultText = done ? finishBlackjackSession(player, session) : '진행 중';
    const log = await commitSettlement({
      changedPlayers: done ? [player] : [],
      session: done
        ? { kind: 'blackjack', action: 'delete', id: session.playerId }
        : { kind: 'blackjack', action: 'save', value: session },
      log: {
        type: 'blackjack',
        text: makeBlackjackProgressLog(player, session, action, resultText),
        publicText: makeBlackjackPublicLog(player, session, action, resultText),
        groupId: ensureLogGroupId(session, 'blackjack', player.id)
      },
      recordResults
    });

    if (recordResults) {
      if (done) emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }
    return res.json({ ok: true, recorded: recordResults, state: getBlackjackState(session), log: log.text, logs: [log], players: serializePlayers([player]) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '블랙잭 진행 중 오류가 발생했습니다.' });
  }
});

async function startBaccarat(req, res) {
  try {
    const recordResults = await loadGameResultsEnabled(req.body.expectedRecorded);
    const { playerId, color, amount, side, extra } = req.body;
    const [, payouts] = await waitForAll([loadPlayersByIds([playerId]), loadGamePayouts()]);
    const [player] = getGamePlayersForMode([getPlayerById(playerId)], recordResults);
    const bet = toChipAmount(amount);
    const nextSide = String(side || extra?.side || extra?.pick || '').toUpperCase();

    if (!player) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!Number.isSafeInteger(bet) || bet < 0) {
      return res.status(400).json({ error: '베팅 수량이 올바르지 않습니다.' });
    }

    if (!isValidBaccaratSide(nextSide)) {
      return res.status(400).json({ error: '바카라 선택은 PLAYER, BANKER, TIE 중 하나여야 합니다.' });
    }

    if (player[color] < bet) {
      return res.status(400).json({ error: '보유 칩이 부족합니다.' });
    }

    await assertNewCardHand('baccarat', player, recordResults);
    assertGameLimitAvailable(player, 'baccarat');
    consumeGameLimit(player, 'baccarat');

    const { session, resultText } = startBaccaratHand(
      player, color, bet, nextSide, payouts[`baccarat.${nextSide.toLowerCase()}`]
    );
    session.logGroupId = createLogGroupId('baccarat', player.id);
    session.recordResults = recordResults;
    rememberUnrecordedSessionPlayers(session, [player]);
    let log;

    if (session.done) {
      log = await commitSettlement({
        changedPlayers: [player],
        session: { kind: 'baccarat', action: 'delete', id: player.id },
        log: {
          type: 'baccarat',
          text: makeBaccaratProgressLog(player, session, 'start', resultText),
          publicText: makeBaccaratPublicLog(player, session, 'start', resultText),
          groupId: session.logGroupId
        },
        recordResults
      });
    } else {
      log = await commitSettlement({
        changedPlayers: [player],
        session: { kind: 'baccarat', action: 'save', value: session },
        log: {
          type: 'baccarat',
          text: makeBaccaratProgressLog(player, session, 'start', resultText),
          publicText: makeBaccaratPublicLog(player, session, 'start', resultText),
          groupId: session.logGroupId
        },
        recordResults
      });
    }

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({ ok: true, recorded: recordResults, state: getBaccaratState(session), log: log.text, logs: [log], players: serializePlayers([player]) });
  } catch (err) {
    if (err.status !== 409) console.error(err);
    res.status(err.status || 500).json({ error: err.message || '바카라 시작 중 오류가 발생했습니다.' });
  }
}

post('/baccarat/start', startBaccarat);

post('/baccarat/action', async (req, res) => {
  try {
    const { playerId, action } = req.body;
    const [session] = await waitForAll([
      loadSession('baccarat', playerId),
      loadPlayersByIds([playerId])
    ]);
    const sheetPlayer = getPlayerById(playerId);
    const nextAction = String(action || '').toLowerCase();

    if (!sheetPlayer) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (!session || session.done) {
      return res.status(400).json({ error: '진행 중인 바카라가 없습니다.' });
    }
    if (req.body.turnId !== undefined && req.body.turnId !== cardTurnId(session)) {
      return res.status(409).json({ error: '이미 진행된 차례입니다. 이어하기로 현재 패를 확인하세요.' });
    }

    const recordResults = session.recordResults !== false;
    const player = getSessionGamePlayer(session, session.playerId, sheetPlayer);

    if (player[session.color] < session.bet) {
      return res.status(409).json({ error: '베팅 칩을 보유하면 바카라를 계속할 수 있습니다.' });
    }
    const resultText = applyBaccaratAction(player, session, nextAction);
    const log = await commitSettlement({
      changedPlayers: [player],
      session: { kind: 'baccarat', action: 'delete', id: session.playerId },
      log: {
        type: 'baccarat',
        text: makeBaccaratProgressLog(player, session, nextAction, resultText),
        publicText: makeBaccaratPublicLog(player, session, nextAction, resultText),
        groupId: ensureLogGroupId(session, 'baccarat', player.id)
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    return res.json({ ok: true, recorded: recordResults, state: getBaccaratState(session), log: log.text, logs: [log], players: serializePlayers([player]) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '바카라 진행 중 오류가 발생했습니다.' });
  }
});

post('/russian-roulette/start', async (req, res) => {
  try {
    const recordResults = await loadGameResultsEnabled(req.body.expectedRecorded);
    const { participantCount, participantIds = [], color, amount } = req.body;
    const expectedParticipantCount = toChipAmount(participantCount);
    const uniqueParticipantIds = [...new Set(participantIds.map(Number))]
      .filter((id) => Number.isFinite(id));
    await loadPlayersByIds(uniqueParticipantIds);
    const sheetParticipants = uniqueParticipantIds.map(getPlayerById);
    const bet = toChipAmount(amount);

    if (!Number.isSafeInteger(bet * uniqueParticipantIds.length)) {
      return res.status(400).json({ error: '정산 가능한 칩 범위를 초과했습니다.' });
    }
    if (uniqueParticipantIds.length < 2) {
      return res.status(400).json({ error: '러시안룰렛은 2명 이상 참여해야 합니다.' });
    }
    if (recordResults && await findPrepaidGame('russianRoulette', uniqueParticipantIds)) {
      return res.status(409).json({ error: '같은 참가자의 러시안 룰렛이 있습니다. 저장된 판 이어하기를 눌러 주세요.' });
    }

    if (
      Number.isFinite(expectedParticipantCount) &&
      expectedParticipantCount >= 2 &&
      uniqueParticipantIds.length !== expectedParticipantCount
    ) {
      return res.status(400).json({ error: `참가자 ${expectedParticipantCount}명을 정확히 선택해야 합니다.` });
    }

    if (sheetParticipants.some((player) => !player)) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    const participants = getGamePlayersForMode(sheetParticipants, recordResults);

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!Number.isSafeInteger(bet) || bet < 0) {
      return res.status(400).json({ error: '베팅 수량이 올바르지 않습니다.' });
    }

    if (participants.some((player) => player[color] < bet)) {
      return res.status(400).json({ error: '모든 참가자가 베팅할 칩을 보유해야 합니다.' });
    }

    participants.forEach((player) => {
      player[color] -= bet;
    });

    const session = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      participantIds: uniqueParticipantIds,
      activeIds: [...uniqueParticipantIds],
      eliminated: [],
      color,
      bet,
      pot: bet * uniqueParticipantIds.length,
      round: 1,
      lastAction: `게임 시작. 참가자 ${uniqueParticipantIds.length}명, 라운드마다 생존자 중 1명 탈락.`,
      recordResults
    };
    rememberUnrecordedSessionPlayers(session, participants);

    const log = await commitSettlement({
      changedPlayers: participants,
      session: { kind: 'russianRoulette', action: 'save', value: session, assumeNew: true },
      log: {
        type: 'russianroulette',
        text: makeRussianRouletteLog(session),
        publicText: makeRussianRoulettePublicLog(session),
        groupId: session.id
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({ ok: true, recorded: recordResults, state: getRussianRouletteState(session), log: log.text, logs: [log], players: serializePlayers(participants) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '러시안룰렛 시작 중 오류가 발생했습니다.' });
  }
});

post('/russian-roulette/trigger', async (req, res) => {
  try {
    const { sessionId } = req.body;
    const session = await loadSession('russianRoulette', sessionId);

    if (!session) {
      return res.status(400).json({ code: 'SESSION_ENDED', error: '진행 중인 러시안룰렛이 없습니다. 진행 기록을 확인하세요.' });
    }

    const recordResults = session.recordResults !== false;

    if (session.done || session.activeIds.length <= 1) {
      return res.status(409).json({ error: '진행할 수 없는 판입니다. 정산 기록과 생존자 목록을 확인하세요.' });
    }

    await loadPlayersByIds(session.participantIds);
    const sheetParticipants = session.participantIds.map(getPlayerById);

    if (sheetParticipants.some((player) => !player)) {
      return res.status(409).json({ error: '참가자가 누락되어 진행을 보류했습니다. 원래 참가자 행을 복구한 뒤 다시 진행하세요.' });
    }

    const participants = getSessionGamePlayers(session, sheetParticipants);
    const participantById = new Map(participants.map((player) => [Number(player.id), player]));

    if (session.activeIds.some(id => !participantById.has(id))) {
      return res.status(409).json({ error: '참가자와 생존자 목록이 일치하지 않아 진행을 보류했습니다.' });
    }
    if (req.body.expectedRound !== undefined && req.body.expectedRound !== session.round) {
      return res.status(409).json({
        error: '이미 진행된 라운드입니다. 남은 참가자를 확인하세요.',
        state: getRussianRouletteState(session)
      });
    }
    const eliminatedIndex = Math.floor(Math.random() * session.activeIds.length);
    const [eliminatedId] = session.activeIds.splice(eliminatedIndex, 1);
    const eliminatedPlayer = participantById.get(Number(eliminatedId));
    session.eliminated.push({ id: eliminatedId, round: session.round });
    session.lastAction = `${session.round}라운드 탈락: ${eliminatedPlayer?.name || `#${eliminatedId}`}`;

    if (session.activeIds.length === 1) {
      const winner = participantById.get(Number(session.activeIds[0]));
      winner[session.color] += session.pot;
      session.done = true;
      session.winnerId = winner.id;
      session.result = `${winner.name} 승리`;
      session.lastAction += `. 최종 승자: ${winner.name}. 팟 ${session.color} ${session.pot} 지급.`;
      session.resultChipTexts = participants.map((player) => {
        const delta = Number(player.id) === Number(winner.id)
          ? session.pot - session.bet
          : -session.bet;
        return makeNamedChipResultText(player, session.color, delta);
      });

      const log = await commitSettlement({
        changedPlayers: [winner],
        session: { kind: 'russianRoulette', action: 'delete', id: session.id },
        log: {
          type: 'russianroulette',
          text: makeRussianRouletteLog(session),
          publicText: makeRussianRoulettePublicLog(session),
          groupId: session.id
        },
        recordResults
      });

      if (recordResults) {
        emitRealtime('update', players);
        emitRealtime('log', lastLogText);
        emitRealtime('logs', logHistory);
      }

      return res.json({ ok: true, recorded: recordResults, fired: true, state: getRussianRouletteState(session), log: log.text, logs: [log], players: serializePlayers(participants) });
    }

    session.round += 1;

    const log = await commitSettlement({
      session: { kind: 'russianRoulette', action: 'save', value: session },
      log: {
        type: 'russianroulette',
        text: makeRussianRouletteLog(session),
        publicText: makeRussianRoulettePublicLog(session),
        groupId: session.id
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({ ok: true, recorded: recordResults, fired: false, state: getRussianRouletteState(session), log: log.text, logs: [log], players: serializePlayers(participants) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || '러시안룰렛 진행 중 오류가 발생했습니다.' });
  }
});

function isChipInteger(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0;
}

// 게임 처리
post('/game', async (req, res) => {
  try {
    const { playerId, color, amount, extra = {} } = req.body;
    const gameType = String(req.body.gameType || '').toLowerCase();
    if (!['roulette', 'highlow', 'baccarat', 'redblack'].includes(gameType)) {
      return res.status(400).json({ error: '지원하지 않는 게임 종류입니다.' });
    }
    if (gameType === 'baccarat') return startBaccarat(req, res);
    let numbers;
    let groupId;
    if (gameType === 'roulette') {
      if (!isChipInteger(playerId) || !validateColor(color)) {
        return res.status(400).json({ error: '참가자와 칩 색을 확인해 주세요.' });
      }
      if (amount === undefined) {
        return res.status(400).json({ error: '베팅 수량은 0 이상의 정수여야 합니다.' });
      }
      numbers = rouletteNumbers(extra?.pick, extra?.detail);
      if (req.body.requestId !== undefined) {
        const { requestId } = req.body;
        if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) {
          return res.status(400).json({ error: '정산 요청 정보가 올바르지 않습니다.' });
        }
        groupId = 'roulette:' + requestId;
      }
    }
    const recordResults = await loadGameResultsEnabled();
    if (groupId && recordResults && await hasLogGroupId(groupId)) {
      return res.status(409).json({ error: '이미 정산된 룰렛입니다. 새로고침 후 진행 기록을 확인하세요.' });
    }
    const [, payouts] = await waitForAll([loadPlayersByIds([playerId]), loadGamePayouts()]);
    const [player] = getGamePlayersForMode([getPlayerById(playerId)], recordResults);
    const bet = toChipAmount(amount);

    if (!player) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!Number.isSafeInteger(bet) || bet < 0) {
      return res.status(400).json({ error: '베팅 수량이 올바르지 않습니다.' });
    }

    if (gameType === 'roulette' && req.body.expected !== undefined) {
      const { expected } = req.body;
      if (expected?.recorded !== recordResults || expected.balance !== player[color] ||
          expected.limit !== (player.rouletteLimit ?? null)) {
        return res.status(409).json({ error: '저장 설정, 잔액 또는 남은 횟수가 변경되었습니다. 새로고침 후 다시 확인하세요.' });
      }
    }
    if (player[color] < bet) {
      return res.status(400).json({ error: '보유 칩이 부족합니다.' });
    }

    assertGameLimitAvailable(player, gameType);

    let win;
    let logMultiplier;
    let logExtra = extra;
    let result = undefined;
    const beforeBalance = player[color] || 0;

    if (gameType === 'roulette') {
      const roulette = playRoulette(player, color, bet, extra, numbers, payouts);
      win = roulette.win;
      logMultiplier = `${roulette.payout}:1`;
      logExtra = roulette.extra;
      result = roulette.result;
    } else if (gameType === 'highlow') {
      const highlow = playHighLow(player, color, bet, extra, payouts.highlow);
      win = highlow.win;
      logMultiplier = highlow.push ? 'push' : `${highlow.payout}:1`;
      logExtra = highlow.extra;
      result = highlow.extra.card;
    } else if (gameType === 'redblack') {
      const redblack = playRedBlack(player, color, bet, extra, payouts.redblack);
      win = redblack.win;
      logMultiplier = `${redblack.payout}:1`;
      logExtra = redblack.extra;
      result = redblack.result;
    }

    consumeGameLimit(player, gameType);
    const resultChipDelta = (player[color] || 0) - beforeBalance;
    const resultChipBalance = player[color] || 0;
    const resultChipText = makeChipResultText(color, resultChipDelta, resultChipBalance);

    const log = await commitSettlement({
      changedPlayers: [player],
      log: {
        type: gameType,
        groupId,
        text: makeGameLog(gameType, player, color, bet, logExtra, logMultiplier, win, resultChipText),
        publicText: makeGamePublicLog(gameType, player, color, bet, logExtra, logMultiplier, win, resultChipText)
      },
      recordResults
    });

    if (recordResults) {
      emitRealtime('update', players);
      emitRealtime('log', lastLogText);
      emitRealtime('logs', logHistory);
    }

    res.json({
      ok: true,
      recorded: recordResults,
      win,
      log: log.text,
      logs: [log],
      result,
      resultChipDelta,
      resultChipBalance,
      resultChipText,
      players: serializePlayers([player])
    });
  } catch (err) {
    if (err.status !== 400) console.error(err);
    res.status(err.status || 500).json({ error: err.message || '게임 처리 중 오류가 발생했습니다.' });
  }
});

// 칩 이동
post('/exchange', async (req, res) => {
  try {
    const { fromId, toId, color, amount } = req.body;
    await waitForAll([
      loadPlayersByIds([fromId, toId]),
      loadRatesCached()
    ]);
    const from = getPlayerById(fromId);
    const to = getPlayerById(toId);
    const moveAmount = toChipAmount(amount);

    if (!from || !to) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (!validateColor(color)) {
      return res.status(400).json({ error: '칩 색이 올바르지 않습니다.' });
    }

    if (!Number.isFinite(moveAmount) || moveAmount <= 0) {
      return res.status(400).json({ error: '이동 수량이 올바르지 않습니다.' });
    }

    if (from.id === to.id) {
      return res.status(400).json({ error: '같은 플레이어끼리는 이동할 수 없습니다.' });
    }

    if (from[color] < moveAmount) {
      return res.status(400).json({ error: '보내는 쪽의 칩이 부족합니다.' });
    }
    if (!Number.isSafeInteger(to[color] + moveAmount)) {
      return res.status(400).json({ error: '이동 가능한 칩 범위를 초과했습니다.' });
    }

    from[color] -= moveAmount;
    to[color] += moveAmount;

    const log = await commitSettlement({
      changedPlayers: [from, to],
      log: {
        type: 'exchange',
        text: makeTransferLog(from, to, color, moveAmount),
        publicText: makeTransferPublicLog(from, to, color, moveAmount)
      }
    });

    emitRealtime('update', players);
    emitRealtime('log', lastLogText);
    emitRealtime('logs', logHistory);

    res.json({
      ok: true,
      log: log.text,
      logs: [log],
      players: serializePlayers([from, to]),
      ...makeBalanceCopyPayload([from, to])
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '칩 이동 중 오류가 발생했습니다.', detail: getErrorDetail(err) });
  }
});

// 잔고 교환
post('/balance/swap', async (req, res) => {
  try {
    const { firstId, secondId } = req.body;
    await waitForAll([
      loadPlayersByIds([firstId, secondId]),
      loadRatesCached()
    ]);
    const first = getPlayerById(firstId);
    const second = getPlayerById(secondId);

    if (!first || !second) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    if (first.id === second.id) {
      return res.status(400).json({ error: '서로 다른 플레이어를 선택해야 합니다.' });
    }

    const firstBalances = Object.fromEntries(COLORS.map((color) => [color, readChipValue(first[color])]));

    COLORS.forEach((color) => {
      first[color] = readChipValue(second[color]);
      second[color] = firstBalances[color];
    });

    const log = await commitSettlement({
      changedPlayers: [first, second],
      log: {
        type: 'balance-swap',
        text: makeBalanceSwapLog(first, second),
        publicText: makeBalanceSwapPublicLog(first, second)
      }
    });

    emitRealtime('update', players);
    emitRealtime('log', lastLogText);
    emitRealtime('logs', logHistory);

    res.json({
      ok: true,
      log: log.text,
      logs: [log],
      players: serializePlayers([first, second]),
      ...makeBalanceCopyPayload([first, second])
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '잔고 교환 중 오류가 발생했습니다.', detail: getErrorDetail(err) });
  }
});

// 색 환전
post('/convert', async (req, res) => {
  try {
    const { playerId, fromColor, toColor, amount } = req.body;
    await loadPlayersByIds([playerId]);
    const player = getPlayerById(playerId);
    const convertAmount = toChipAmount(amount);

    if (!player) {
      return res.status(404).json({ error: '플레이어를 찾을 수 없습니다.' });
    }

    const result = await convertChips(player, fromColor, toColor, convertAmount, req.body.expectedRates);

    const log = await commitSettlement({
      changedPlayers: [player],
      log: {
        type: 'convert',
        text: makeConvertLog(player, fromColor, toColor, convertAmount, result),
        publicText: makeConvertPublicLog(player, fromColor, toColor, convertAmount, result)
      }
    });

    emitRealtime('update', players);
    emitRealtime('log', lastLogText);
    emitRealtime('logs', logHistory);

    res.json({
      ok: true,
      result,
      log: log.text,
      logs: [log],
      players: serializePlayers([player]),
      ...makeBalanceCopyPayload([player])
    });
  } catch (err) {
    if (err.status === 400 || err.status === 409) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: '환전 처리 중 오류가 발생했습니다.', detail: getErrorDetail(err) });
  }
});



  if (io) {
    io.on('connection', (socket) => {
      socket.emit('update', players);
      socket.emit('log', lastLogText);
      socket.emit('logs', logHistory);
    });
  }

  return {
    app, loadSheet, loadRates,
    bandContext: {
      sheets, spreadsheetId: SPREADSHEET_ID, colors: COLORS, practiceStore,
      playerSheet: PLAYER_SHEET_NAME, logSheet: LOG_SHEET_NAME,
      ensureLogSheetHeader, ensurePlayerSheetHeader,
      invalidatePlayersCache, validateColor,
      getSheetIds, invalidateSheetIdsCache,
      loadGameResultsEnabled,
      async loadPlayer(id) {
        const [player] = await loadPlayersByIds([id]);
        return player;
      },
      loadGamePayouts, startBaccaratHand, applyBaccaratAction, getBaccaratState,
      createBlackjackDeck, drawBlackjackCard, getBlackjackState, formatStoredCardText,
      finishBlackjackSession, assertGameLimitAvailable, consumeGameLimit,
      makeChipResultText, getChipLabel, convertChips, makeConvertPublicLog
    }
  };
}

module.exports = { createApiApp };

