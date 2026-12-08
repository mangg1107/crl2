const PLAYER_SHEET = '플레이어';
const BAND_SHEET = 'BAND 게임';
const SETTINGS_SHEET = '설정';
const LOG_SHEET = '조사 기록';
const CHANCE_HEADER = 'investigationLimit';
const RESET_KEY = 'lastInvestigationResetDate';
const DAILY_LIMIT = 3;
const LOG_HEADER = ['key', 'playerId', 'bandName', 'place', 'keyword', 'reply',
  'color', 'delta', 'remainingChance', 'createdAt'];

function inputError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function cell(value) {
  const type = typeof value === 'number' ? 'numberValue' : 'stringValue';
  return { userEnteredValue: { [type]: value } };
}

function append(sheetId, values) {
  return { appendCells: { sheetId, rows: [{ values: values.map(cell) }], fields: 'userEnteredValue' } };
}

function integer(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(String(value).replaceAll(',', ''));
  if (!Number.isSafeInteger(number)) throw new Error(`시트의 정수 값을 읽을 수 없습니다: ${value}`);
  return number;
}

function koreaDate() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date());
}

function validText(value, maxLength) {
  return typeof value === 'string' && value.trim() && value.length <= maxLength && !value.includes('\0');
}

function createInvestigations(core, listBindings) {
  const api = core.sheets.spreadsheets;
  const spreadsheetId = core.spreadsheetId;
  let ready = false;
  let resetDate = '';
  let ids = new Map();

  async function refreshIds() {
    ids = await core.getSheetIds({ forceRefresh: true });
    return ids;
  }

  async function ensureSchema() {
    if (ready) return;
    await refreshIds();
    if (!ids.has(PLAYER_SHEET)) throw new Error('Google Sheets에서 플레이어 시트를 찾지 못했습니다.');
    if (!ids.has(LOG_SHEET)) {
      await api.batchUpdate({ spreadsheetId, requestBody: { requests: [
        { addSheet: { properties: { title: LOG_SHEET, gridProperties: { frozenRowCount: 1 } } } }
      ] } }, { retry: false });
      core.invalidateSheetIdsCache();
      await refreshIds();
      await api.values.update({ spreadsheetId, range: `'${LOG_SHEET}'!A1:J1`, valueInputOption: 'RAW',
        requestBody: { values: [LOG_HEADER] } }, { retry: false });
    } else {
      const result = await api.values.get({ spreadsheetId, range: `'${LOG_SHEET}'!A1:J1` });
      const header = result.data.values?.[0] || [];
      if (!LOG_HEADER.every((name, index) => header[index] === name)) {
        throw new Error('조사 기록 시트 헤더를 확인해 주세요.');
      }
    }

    const playerHeaderResult = await api.values.get({ spreadsheetId, range: `'${PLAYER_SHEET}'!A1:N1` });
    const playerHeader = playerHeaderResult.data.values?.[0] || [];
    if (playerHeader[13] && playerHeader[13] !== CHANCE_HEADER) {
      throw new Error('플레이어 시트 N열이 비어 있어야 조사 기회를 추가할 수 있습니다.');
    }
    if (playerHeader[13] !== CHANCE_HEADER) {
      await api.values.update({ spreadsheetId, range: `'${PLAYER_SHEET}'!N1`, valueInputOption: 'RAW',
        requestBody: { values: [[CHANCE_HEADER]] } }, { retry: false });
    }
    ready = true;
  }

  async function ensureDailyReset() {
    const today = koreaDate();
    if (resetDate === today) return;
    await ensureSchema();
    const settingsResult = await api.values.get({ spreadsheetId, range: `'${SETTINGS_SHEET}'!A:B` });
    const settings = settingsResult.data.values || [];
    let rowIndex = settings.findIndex((row, index) => index > 0 && row[0] === RESET_KEY);
    if (rowIndex < 0) {
      const appended = await api.values.append({ spreadsheetId, range: `'${SETTINGS_SHEET}'!A:B`,
        valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
        requestBody: { values: [[RESET_KEY, '']] } }, { retry: false });
      const match = /!A(\d+):/.exec(appended.data.updates?.updatedRange || '');
      rowIndex = match ? Number(match[1]) - 1 : settings.length;
    }
    const savedDate = settings[rowIndex]?.[1] || '';
    if (savedDate === today) {
      resetDate = today;
      return;
    }
    const playersResult = await api.values.get({ spreadsheetId, range: `'${PLAYER_SHEET}'!A:A` });
    const lastRow = (playersResult.data.values || []).length;
    const data = [{ range: `'${SETTINGS_SHEET}'!B${rowIndex + 1}`, values: [[today]] }];
    if (lastRow >= 2) {
      data.unshift({ range: `'${PLAYER_SHEET}'!N2:N${lastRow}`,
        values: Array.from({ length: lastRow - 1 }, () => [DAILY_LIMIT]) });
    }
    await api.values.batchUpdate({ spreadsheetId,
      requestBody: { valueInputOption: 'RAW', data } }, { retry: false });
    resetDate = today;
  }

  async function logged(key) {
    const result = await api.values.get({ spreadsheetId, range: `'${LOG_SHEET}'!A:J` });
    const row = (result.data.values || []).slice(1).find(item => item[0] === key);
    if (!row) return null;
    return { reply: row[5] || '', applied: integer(row[7]) !== 0, duplicate: true,
      remainingChance: row[8] === '' || row[8] === undefined ? null : integer(row[8]) };
  }

  async function handle(packet) {
    const { key, author, place, keyword, reply: requestedReply, color, delta: rawDelta } = packet || {};
    if (!/^[a-f0-9]{64}$/.test(key || '') || !validText(author, 80) || !validText(place, 200)
        || !validText(keyword, 200) || !validText(requestedReply, 2000)) {
      throw inputError('조사 요청이 올바르지 않습니다.');
    }
    const delta = rawDelta === 0 ? 0 : Number(rawDelta);
    if (!Number.isSafeInteger(delta) || Math.abs(delta) > 1_000_000
        || (delta === 0 && color !== null) || (delta !== 0 && !core.colors.includes(color))) {
      throw inputError('조사 칩 증감 값이 올바르지 않습니다.');
    }
    await ensureDailyReset();
    const previous = await logged(key);
    if (previous) return previous;

    const bindings = await listBindings();
    const binding = bindings.find(item => item.bandName === author);
    if (!binding) return { reply: '운영자에게 BAND 표시 이름과 참가자 연결을 요청해 주세요.',
      applied: false, duplicate: false, remainingChance: null };
    const player = await core.loadPlayer(binding.playerId);
    if (!player) return { reply: '연결된 플레이어를 찾지 못했습니다.', applied: false,
      duplicate: false, remainingChance: null };
    const chanceResult = await api.values.get({ spreadsheetId,
      range: `'${PLAYER_SHEET}'!N${player._rowNumber}` });
    const chance = integer(chanceResult.data.values?.[0]?.[0], DAILY_LIMIT);
    let reply = requestedReply;
    let actualDelta = 0;
    let remainingChance = chance;
    const requests = [];
    if (delta !== 0) {
      if (chance <= 0) {
        reply = '오늘의 조사 기회를 모두 사용했습니다.';
      } else {
        const balance = integer(player[color]);
        const nextBalance = balance + delta;
        if (nextBalance < 0) {
          reply = `보유 ${color[0].toUpperCase()}${color.slice(1)} 칩이 부족합니다.`;
        } else {
          actualDelta = delta;
          remainingChance = chance - 1;
          requests.push({ updateCells: {
            start: { sheetId: ids.get(PLAYER_SHEET), rowIndex: player._rowNumber - 1,
              columnIndex: 3 + core.colors.indexOf(color) },
            rows: [{ values: [cell(nextBalance)] }], fields: 'userEnteredValue'
          } }, { updateCells: {
            start: { sheetId: ids.get(PLAYER_SHEET), rowIndex: player._rowNumber - 1, columnIndex: 13 },
            rows: [{ values: [cell(remainingChance)] }], fields: 'userEnteredValue'
          } });
        }
      }
    }
    const createdAt = new Date().toISOString();
    requests.push(append(ids.get(LOG_SHEET), [key, player.id, author, place, keyword, reply,
      color || '', actualDelta, remainingChance, createdAt]));
    try {
      await api.batchUpdate({ spreadsheetId, requestBody: { requests } }, { retry: false });
    } catch (error) {
      const recovered = await logged(key);
      if (recovered) return recovered;
      throw error;
    } finally {
      if (actualDelta) core.invalidatePlayersCache();
    }
    return { reply, applied: actualDelta !== 0, duplicate: false, remainingChance };
  }

  return { handle, ensureSchema, ensureDailyReset, constants: { DAILY_LIMIT, CHANCE_HEADER, LOG_SHEET } };
}

module.exports = { createInvestigations };
