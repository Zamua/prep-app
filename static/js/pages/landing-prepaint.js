// Classic head script for the landing page: it picks which region this
// visitor sees before the first paint.
(function () {
  // The versioned JS root this file was served from.
  var JS = document.currentScript.src.replace(/pages\/landing-prepaint\.js.*$/, "");
  // Everything dashboard/local-host.js imports, declared here rather
  // than as <link rel=modulepreload> markup: a link in the head would
  // charge every visitor for a page almost none of them get. The two
  // paths that are about to fetch the chain inject it themselves, so
  // its four request levels start as one. local-host.js is left out;
  // both of those paths import it in the same tick.
  var CHAIN = [
    "dashboard/components.js",
    "dashboard/local-source.js",
    "dashboard/source.js",
    "offline/grader.js",
    "offline/scheduler.js",
    "offline/store.js",
    "study/dom.js",
    "study/source.js"
  ];
  window.__prepPreloadLocalDecks = function () {
    for (var i = 0; i < CHAIN.length; i++) {
      var link = document.createElement("link");
      link.rel = "modulepreload";
      link.href = JS + CHAIN[i];
      document.head.appendChild(link);
    }
  };
  try {
    if (localStorage.getItem("prep:offline_snapshot") !== "1") return;
  } catch (e) {
    return;
  }
  document.documentElement.setAttribute("data-local-decks", "");
  window.__prepPreloadLocalDecks();
  import(JS + "dashboard/local-host.js").then(
    function (m) { m.mount(); },
    function () {}
  );
})();
