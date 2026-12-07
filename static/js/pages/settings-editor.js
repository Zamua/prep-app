// Visual is-selected sync (matches the notify-settings page).
document.querySelectorAll('.notify-mode-option input').forEach((r) => {
  r.addEventListener('change', () => {
    document.querySelectorAll('.notify-mode-option').forEach((opt) => {
      opt.classList.toggle('is-selected', opt.querySelector('input').checked);
    });
  });
});
