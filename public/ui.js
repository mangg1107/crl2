const ui = (() => {
  const root = document.documentElement;
  try {
    if (localStorage.getItem('crl-theme') === 'dark') root.dataset.theme = 'dark';
  } catch { /* Storage may be disabled. */ }

  function setupTheme() {
    const toggle = document.getElementById('theme-toggle');
    function update() {
      const dark = root.dataset.theme === 'dark';
      toggle.textContent = dark ? '라이트 모드' : '다크 모드';
    }
    update();
    toggle.onclick = () => {
      root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('crl-theme', root.dataset.theme); } catch { /* Session only. */ }
      update();
    };
  }

  // A group of ordinary toggle buttons controlling mutually exclusive panels.
  function setupViews(group) {
    const buttons = group.querySelectorAll('button[aria-controls]');
    buttons.forEach(button => {
      button.onclick = () => {
        buttons.forEach(other => {
          other.setAttribute('aria-pressed', String(button === other));
          document.getElementById(other.getAttribute('aria-controls')).hidden = button !== other;
        });
      };
    });
  }

  let toastTimer;
  function notify(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.textContent = ''; }, 3000);
  }

  async function copy(text) {
    if (!text) return notify('복사할 내용이 없습니다.');
    try {
      await navigator.clipboard.writeText(text);
      notify('클립보드에 복사했습니다.');
    } catch {
      notify('복사할 수 없습니다. 브라우저의 클립보드 권한을 확인해 주세요.');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    const toast = document.createElement('div');
    toast.id = 'toast';
    toast.setAttribute('role', 'status');
    document.body.append(toast);
    setupTheme();
    document.querySelectorAll('.view-switch').forEach(setupViews);
  });
  return { copy, notify };
})();
