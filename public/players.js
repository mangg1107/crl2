// Game and exchange pages receive partial player updates after settlement.
let players = [];
const CHIP_LABELS = { red: 'Red', blue: 'Blue', green: 'Green', yellow: 'Yellow', white: 'White' };

function getPlayerById(id) {
  return players.find(player => player.id === Number(id));
}

function mergePlayerData(updates) {
  for (const update of updates) {
    const player = getPlayerById(update.id);
    if (player) Object.assign(player, update);
    else players.push(update);
  }
}

function getChipAmount(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : NaN;
}

function getChipBalance(player, color) {
  return getChipAmount(player?.[color] || 0);
}

function setPlayerOptions(selectId, label) {
  const select = document.getElementById(selectId);
  const selected = select.value;
  select.replaceChildren(...players.map(player => new Option(label(player), player.id)));
  if (players.some(player => String(player.id) === selected)) select.value = selected;
}

async function readResponse(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}
