// Classic head script (never a module): it has to be listening before the
// stylesheet that opts into view transitions is applied. Lives under
// modules/ so the offline shell has it precached.
addEventListener("unhandledrejection", function (e) {
  var r = e.reason;
  if (r && r.name === "AbortError" && String(r.message).indexOf("Transition was skipped") !== -1) {
    e.preventDefault();
  }
});
