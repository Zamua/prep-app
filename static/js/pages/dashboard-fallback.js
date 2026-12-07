// Tracks the dashboard mount. Classic, so it runs when the module chain
// never loads.
(function () {
  var note = document.querySelector("[data-dashboard-fallback]");
  if (!note) return;
  note.textContent = "Loading your decks…";
  // isConnected is false once the host has replaced the region, so a
  // mounted list never sees this. Generous, because the deck list is
  // one module chain behind a slow connection, not a fast one.
  setTimeout(function () {
    if (!note.isConnected) return;
    note.textContent = "Your decks did not load. Reload the page to try again.";
  }, 8000);
})();
