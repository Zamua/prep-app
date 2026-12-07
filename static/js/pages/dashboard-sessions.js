// Discard flow:
//   1. The overflow-menu's discard form submits → we capture it
//   2. Open the shared confirm dialog with the deck name interpolated
//   3. On Confirm: fetch the abandon URL, optimistically remove the card
//      (works for both trivia and SRS — they POST to different URLs but
//      the response is the same 303 redirect).
//   4. On Cancel / backdrop / Esc: close, do nothing.
//
// Fall back to a real submit on network failure so the canonical
// (full-page-redirect) error path still runs.
(function () {
  const dlg = document.getElementById('session-discard-dialog');
  const title = document.getElementById('session-discard-title');
  if (!dlg) return;
  let pendingForm = null;

  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!form.classList.contains('session-discard-form')) return;
    e.preventDefault();
    const btn = form.querySelector('.session-menu-row');
    const deck = btn?.dataset.deck || 'this session';
    title.textContent = `Discard "${deck}"?`;
    pendingForm = form;
    // Close the parent <details> so the popover collapses behind the dialog
    form.closest('details.session-menu')?.removeAttribute('open');
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
  });

  dlg.addEventListener('click', async (e) => {
    const action = e.target?.dataset?.action;
    if (!action) return;
    if (action === 'cancel') { dlg.close(); pendingForm = null; return; }
    if (action !== 'confirm' || !pendingForm) return;
    const form = pendingForm;
    pendingForm = null;
    dlg.close();
    const card = form.closest('.session-card');
    try {
      const r = await fetch(form.action, {
        method: 'POST',
        headers: { 'accept': 'text/html' },
        redirect: 'manual',
      });
      if (!r.ok && r.type !== 'opaqueredirect' && r.status !== 0) {
        throw new Error('non-success: ' + r.status);
      }
      const list = card.closest('.session-list');
      const section = card.closest('section.recent-sessions');
      card.style.transition = 'opacity 180ms ease, transform 180ms ease';
      card.style.opacity = '0';
      card.style.transform = 'translateX(-1rem)';
      setTimeout(() => {
        card.remove();
        // Empty-state cleanup: if this was the last card in its
        // section, drop the whole section so the eyebrow header
        // doesn't sit alone above an empty list.
        if (list && list.children.length === 0 && section) section.remove();
      }, 200);
    } catch (err) {
      form.submit();
    }
  });
})();
