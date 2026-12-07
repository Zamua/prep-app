(function () {
  /* Copy-command button on the subscription-path step. */
  const btn = document.getElementById('copy-agent-cmd');
  const src = document.getElementById('agent-cmd-copy');
  if (btn && src) {
    btn.addEventListener('click', async () => {
      const original = btn.textContent;
      try {
        await navigator.clipboard.writeText(src.textContent.trim());
        btn.textContent = 'copied';
      } catch (e) {
        btn.textContent = 'failed';
      }
      setTimeout(() => { btn.textContent = original; }, 1400);
    });
  }

  /* Direction switcher: hide/show the inactive view. */
  const pills = document.querySelectorAll('.direction-pill');
  const views = {
    embed: document.getElementById('direction-embed'),
    external: document.getElementById('direction-external'),
  };
  pills.forEach(pill => {
    pill.addEventListener('click', () => {
      const target = pill.dataset.direction;
      pills.forEach(p => {
        const active = p.dataset.direction === target;
        p.classList.toggle('is-active', active);
        p.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      Object.entries(views).forEach(([k, el]) => {
        if (!el) return;
        if (k === target) el.removeAttribute('hidden');
        else el.setAttribute('hidden', '');
      });
    });
  });
})();
