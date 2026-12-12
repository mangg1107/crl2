// Dashboard and web game share log grouping and public copy rules.
let allLogs = [];

function mergeLogs(logs) {
  if (Array.isArray(logs)) {
    const seen = new Set();
    allLogs = [...logs, ...allLogs]
      .filter((log) => {
        const key = log.id || `${log.type}-${log.createdAt}-${log.text}`;

        if (seen.has(key)) {
          return false;
        }

        seen.add(key);
        return true;
      })
      .slice(0, 100);
  }

  return allLogs;
}

function isGroupedGameLogType(type) {
  return ['baccarat', 'blackjack', 'groupblackjack', 'russianroulette'].includes(type);
}

function getLegacyGameLogKey(log) {
  if (!isGroupedGameLogType(log.type)) {
    return '';
  }

  if (log.type === 'russianroulette') {
    return '';
  }

  const text = String(log.text || log.publicText || '');
  const player = text.match(/^플레이어:\s*(.+)$/m)?.[1] || '';
  const bet = text.match(/^베팅:\s*(.+)$/m)?.[1] || '';

  return player && bet ? `${log.type}:${player}:${bet}` : '';
}

function areLogsNear(first, second) {
  const firstTime = Date.parse(first.createdAt || '');
  const secondTime = Date.parse(second.createdAt || '');

  if (!Number.isFinite(firstTime) || !Number.isFinite(secondTime)) {
    return false;
  }

  return Math.abs(firstTime - secondTime) <= 60 * 60 * 1000;
}

function groupLogsForRender(logs) {
  const groups = [];
  const groupsByKey = new Map();

  logs.forEach((log) => {
    const groupKey = isGroupedGameLogType(log.type) && log.groupId
      ? `${log.type}:${log.groupId}`
      : '';

    if (groupKey) {
      let group = groupsByKey.get(groupKey);

      if (!group) {
        group = { key: groupKey, legacyKey: getLegacyGameLogKey(log), type: log.type, logs: [] };
        groupsByKey.set(groupKey, group);
        groups.push(group);
      }

      if (!group.legacyKey) {
        group.legacyKey = getLegacyGameLogKey(log);
      }

      group.logs.push(log);
      return;
    }

    const legacyKey = getLegacyGameLogKey(log);
    const previousGroup = groups[groups.length - 1];

    if (
      legacyKey &&
      previousGroup?.legacyKey === legacyKey &&
      areLogsNear(log, previousGroup.logs[previousGroup.logs.length - 1])
    ) {
      previousGroup.logs.push(log);
      return;
    }

    groups.push({
      key: log.id || `${log.type}-${log.createdAt}-${log.text}`,
      legacyKey,
      type: log.type,
      logs: [log]
    });
  });

  return groups;
}

function getLogsInDisplayOrder(group) {
  return [...group.logs].sort((left, right) => {
    const leftTime = Date.parse(left.createdAt || '');
    const rightTime = Date.parse(right.createdAt || '');
    return (Number.isFinite(leftTime) ? leftTime : 0) - (Number.isFinite(rightTime) ? rightTime : 0);
  });
}

function getGroupedCopyText(group) {
  return getLogsInDisplayOrder(group)
    .map((log) => log.publicText || log.text)
    .join('\n\n');
}

function parseLogSections(text) {
  const matches = [...String(text || '').matchAll(/^\[([^\]\r\n]+)\]\s*$/gm)];

  if (!matches.length) {
    return null;
  }

  return {
    title: text.slice(0, matches[0].index).trim(),
    sections: matches.map((match, index) => {
      const start = match.index + match[0].length;
      const end = matches[index + 1]?.index ?? text.length;

      return {
        label: match[1],
        text: text.slice(start, end).trim()
      };
    })
  };
}

function isCommonLogSection(label) {
  return label === '공통 공개';
}

function isPlayerCopySection(label) {
  return /\s*copy용\s*$/.test(label);
}

function getSectionCopyText(parsed, section) {
  if (isPlayerCopySection(section.label)) {
    return section.text;
  }

  const common = parsed.sections.find((candidate) => isCommonLogSection(candidate.label));

  if (section.label.startsWith('플레이어')) {
    return section.text;
  }

  if (isCommonLogSection(section.label) || !common) {
    return [
      parsed.title,
      `[${section.label}]\n${section.text}`
    ].filter(Boolean).join('\n\n');
  }

  const parts = [];

  if (parsed.title) {
    parts.push(parsed.title);
  }

  parts.push(`[${common.label}]\n${common.text}`);
  parts.push(`[${section.label}]\n${section.text}`);
  return parts.join('\n\n');
}

function getSectionCopyButtonLabel(section) {
  if (isCommonLogSection(section.label)) {
    return '공통 공개 복사';
  }

  if (isPlayerCopySection(section.label)) {
    return `${section.label.replace(/\s*copy용\s*$/, '')} 복사`;
  }

  if (section.label.startsWith('플레이어')) {
    return `${section.label.replace(' 공개', '').replace(' 제출 정보', '')}용 복사`;
  }

  return `${section.label} 복사`;
}

function getSingleGameLogLabel(type) {
  if (type === 'baccarat') {
    return '바카라 게임';
  }

  if (type === 'blackjack') {
    return '블랙잭 게임';
  }

  if (type === 'groupblackjack') {
    return '단체 블랙잭';
  }

  if (type === 'russianroulette') {
    return '라운드 진행';
  }

  return '';
}

function appendSingleLogSection(container, labelText, text) {
  const wrapper = document.createElement('div');
  const block = document.createElement('div');
  const header = document.createElement('div');
  const label = document.createElement('strong');
  const copyButton = document.createElement('button');
  const pre = document.createElement('pre');

  wrapper.className = 'log-public-sections';
  block.className = 'log-public-section';
  header.className = 'log-public-section-head';
  label.textContent = labelText;
  copyButton.type = 'button';
  copyButton.textContent = '로그 복사';
  copyButton.onclick = () => ui.copy(text);
  pre.textContent = text;

  header.append(label, copyButton);
  block.append(header, pre);
  wrapper.appendChild(block);
  container.appendChild(wrapper);
}

function appendLogBody(container, text, type = '') {
  const parsed = parseLogSections(text);

  if (!parsed) {
    const singleLogLabel = getSingleGameLogLabel(type);

    if (singleLogLabel) {
      appendSingleLogSection(container, singleLogLabel, text);
      return;
    }

    const pre = document.createElement('pre');
    pre.textContent = text;
    container.appendChild(pre);
    return;
  }

  const wrapper = document.createElement('div');
  wrapper.className = 'log-public-sections';

  if (parsed.title) {
    const title = document.createElement('div');
    title.className = 'log-public-title';
    title.textContent = parsed.title;
    wrapper.appendChild(title);
  }

  parsed.sections.forEach((section) => {
    const block = document.createElement('div');
    const header = document.createElement('div');
    const label = document.createElement('strong');
    const pre = document.createElement('pre');

    block.className = 'log-public-section';
    header.className = 'log-public-section-head';
    label.textContent = section.label;
    pre.textContent = section.text;
    header.appendChild(label);

    if (section.label) {
      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.textContent = getSectionCopyButtonLabel(section);
      copyButton.onclick = () => ui.copy(getSectionCopyText(parsed, section));
      header.appendChild(copyButton);
    }

    block.append(header, pre);
    wrapper.appendChild(block);
  });

  container.appendChild(wrapper);
}

function makeLogItem(group, { publicOnly = false } = {}) {
  const item = document.createElement('article');
  const meta = document.createElement('div');
  const badge = document.createElement('span');
  const time = document.createElement('strong');
  const copy = document.createElement('button');
  const latest = group.logs[0];
  item.className = 'log-item';
  meta.className = 'log-meta';
  badge.className = 'badge';
  badge.textContent = group.type;
  time.textContent = new Date(latest.createdAt).toLocaleString('ko-KR') +
    (group.logs.length > 1 ? ` · ${group.logs.length}건` : '');
  copy.type = 'button';
  copy.textContent = group.logs.length > 1 ? '공개 기록 전체 복사' : '공개 기록 복사';
  copy.onclick = () => ui.copy(getGroupedCopyText(group));
  meta.append(badge, time, copy);
  item.append(meta);

  getLogsInDisplayOrder(group).forEach(log => {
    const publicText = log.publicText || log.text;
    appendLogBody(item, publicOnly ? publicText : log.text, log.type);
    if (!publicOnly && publicText !== log.text && parseLogSections(publicText)) {
      appendLogBody(item, publicText, log.type);
    }
  });
  return item;
}
