// What a form does once its htmx request succeeds, named by
// data-after-success. Delegated, so swapped-in markup needs no wiring.
const ACTIONS = {
  "close-details": (el) => el.closest("details").removeAttribute("open"),
  "mark-suspended": (el) => el.closest(".qcard").classList.add("is-suspended"),
  "unmark-suspended": (el) => el.closest(".qcard").classList.remove("is-suspended"),
};

export function attachDeclarative() {
  document.addEventListener("htmx:afterRequest", (e) => {
    const el = e.detail.elt;
    if (e.detail.successful) ACTIONS[el.dataset.afterSuccess]?.(el);
  });
}
