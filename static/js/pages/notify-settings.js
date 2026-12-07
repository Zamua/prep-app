// Notification settings entry. Server data arrives on #notify-form.
import {init} from "../modules/notify-settings.js";

const form = document.getElementById("notify-form");
init({rootPath: form.dataset.root, vapidKey: form.dataset.vapidKey});
