// What a form does around its htmx request, named by data attributes.
// Delegated, so swapped-in markup needs no wiring.

// data-after-success: run once the request succeeds.
const ACTIONS = {
  "close-details": (el) => el.closest("details").removeAttribute("open"),
};

// data-suspends="true|false": the card flips as the request leaves, and flips
// back if it does not succeed.
function flip(el, sent) {
  const to = el.dataset.suspends;
  if (to) el.closest(".qcard").classList.toggle("is-suspended", (to === "true") === sent);
}

export function attachDeclarative() {
  document.addEventListener("htmx:beforeRequest", (e) => flip(e.detail.elt, true));
  document.addEventListener("htmx:afterRequest", (e) => {
    const el = e.detail.elt;
    if (e.detail.successful) ACTIONS[el.dataset.afterSuccess]?.(el);
    else flip(el, false);
  });
}
