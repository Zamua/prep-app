// Deck page entry: wires the page's modules. Server data arrives on the
// [data-deck-page] element.
import {init as initCardPreview} from "../modules/card-preview.js";
import {init as initImproveDialog} from "../modules/improve-dialog.js";
import {init as initQcardSuspend} from "../modules/qcard-suspend.js";
import {init as initDeleteDeckDlg} from "../modules/delete-deck-dialog.js";

const page = document.querySelector("[data-deck-page]").dataset;
initCardPreview();
initImproveDialog({rootPath: page.root});
initQcardSuspend();
initDeleteDeckDlg({expectedName: page.deckName});
