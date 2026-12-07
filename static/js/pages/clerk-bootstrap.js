// Clerk session bootstrap, loaded by base.html on Clerk deploys. The
// server states on the script tag whether it resolved a signed-in user.
window.__prepServerSignedOut = document.currentScript.dataset.serverSignedOut === "true";
(async function () {
  let waited = 0;
  while (!window.Clerk && waited < 5000) {
    await new Promise(r => setTimeout(r, 50));
    waited += 50;
  }
  if (!window.Clerk) return;
  // MUST await load() before reading Clerk.user — `window.Clerk`
  // existing only means the script parsed; the session isn't
  // hydrated until load() resolves. (The old landing-only reload
  // raced this and skipped the recovery reload on slow PWA launches.)
  try {
    await window.Clerk.load();
  } catch (e) {
    console.warn("Clerk bootstrap failed:", e);
    return;
  }
  if (!window.__prepServerSignedOut) {
    // Server already saw us; clear the one-shot guard so a later
    // cold launch (where the cookie may be stale) gets a fresh try.
    try { sessionStorage.removeItem("clerk_reauth_reload"); } catch (e) {}
    return;
  }
  // Server missed our session but ClerkJS hydrated a real user from
  // __client_uat → reload ONCE so the server sees the fresh __session
  // cookie load() just minted. The guard prevents a loop if the
  // cookie still never reaches the server (3rd-party-cookie blocking).
  // Pages that intentionally run signed-out-while-a-session-exists
  // (the /sign-out interstitial) set __prepSuppressReauth so this
  // reload can't fire mid-sign-out and restart the page.
  if (window.__prepSuppressReauth) return;
  if (window.Clerk.user && !sessionStorage.getItem("clerk_reauth_reload")) {
    sessionStorage.setItem("clerk_reauth_reload", "1");
    window.location.reload();
  }
})();
