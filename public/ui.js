const ui = (() => {
  const root = document.documentElement;
  try {
    if (localStorage.getItem('crl-theme') === 'dark') root.dataset.theme = 'dark';
  } catch { /* Storage may be disabled. */ }

  // Static, single-stroke icons. Labels and values stay in the HTML.
  const paths = {
    moon: 'M21 13A9 9 0 1 1 11 3a7.5 7.5 0 0 0 10 10Z',
    sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5',
    chevron: 'm6 9 6 6 6-6',
    search: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM16 16l5 5',
    copy: 'M10 8h9q2 0 2 2v9q0 2-2 2h-9q-2 0-2-2v-9q0-2 2-2ZM15 5q0-2-2-2H5q-2 0-2 2v8q0 2 2 2',
    check: 'm4 12 5 5L20 6',
  };
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('icon', 'icon-' + name);
    path.setAttribute('d', paths[name]);
    svg.append(path);
    return svg;
  }

  function setupTheme() {
    const toggle = document.getElementById('theme-toggle');
    function update() {
      const dark = root.dataset.theme === 'dark';
      toggle.title = dark ? '라이트 모드' : '다크 모드';
      toggle.setAttribute('aria-label', toggle.title);
      toggle.replaceChildren(icon(dark ? 'sun' : 'moon'));
    }
    update();
    toggle.onclick = () => {
      root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('crl-theme', root.dataset.theme); } catch { /* Session only. */ }
      update();
    };
  }

  function setupViews(group) {
    const buttons = group.querySelectorAll('button[aria-controls]');
    const marker = document.createElement('span');
    marker.className = 'view-marker';
    marker.style.setProperty('--views', buttons.length);
    group.prepend(marker);
    buttons.forEach((button, index) => {
      button.onclick = () => {
        marker.style.transform = `translateX(${index * 100}%)`;
        buttons.forEach(other => {
          other.setAttribute('aria-pressed', String(button === other));
          document.getElementById(other.getAttribute('aria-controls')).hidden = button !== other;
        });
      };
    });
  }

  let toastTimer;
  const toast = document.createElement('div');
  toast.id = 'toast';
  toast.setAttribute('role', 'status');
  function dismissLater() {
    clearTimeout(toastTimer);
    if (!document.hidden && toast.classList.contains('visible')) {
      toastTimer = setTimeout(() => toast.classList.remove('visible'), 3000);
    }
  }
  function notify(message) {
    toast.textContent = message;
    toast.classList.add('visible');
    dismissLater();
  }

  const copyTimers = new WeakMap();
  async function copy(text, button) {
    if (!text) return notify('복사할 내용이 없습니다.');
    try {
      await navigator.clipboard.writeText(text);
      if (button) {
        clearTimeout(copyTimers.get(button));
        button.classList.add('copied');
        copyTimers.set(button, setTimeout(() => button.classList.remove('copied'), 1600));
      }
      notify('클립보드에 복사했습니다.');
    } catch {
      notify('복사할 수 없습니다. 브라우저의 클립보드 권한을 확인해 주세요.');
    }
  }

  document.addEventListener('keydown', () => {
    if (!root.hasAttribute('data-keyboard')) root.dataset.keyboard = '';
  });
  document.addEventListener('pointerdown', () => { delete root.dataset.keyboard; }, true);
  document.addEventListener('visibilitychange', dismissLater);
  document.addEventListener('DOMContentLoaded', () => {
    document.body.append(toast);
    setupTheme();
    document.querySelectorAll('[data-icon]').forEach(el => el.prepend(icon(el.dataset.icon)));
    document.querySelectorAll('.view-switch').forEach(setupViews);
  });
  return { copy, notify, icon };
})();
