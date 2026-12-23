// What is liquid glass here: the edge tray, the chat and the dialogs, which
// float over the page. The game card is content, so it stays plain.

import { startGlass } from "./glass-page.js";

startGlass({
  lens: [".tray-tab", ".tray .glass-btn", ".chat-btn", ".chat-panel", ".modal"],
});
