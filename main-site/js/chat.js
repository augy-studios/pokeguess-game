// Live chat for games with others (hosted parties and online matches).
//
// Peer to peer only: a guest sends its text to the host, the host cleans it
// (chat-core.js, the GFTV word filter), rate limits it per sender and relays
// it to everyone over the game's own connection. Nothing goes to a server and
// nothing is kept once the game ends. Every line is drawn with textContent.
//
// Two halves in one file:
//   ChatRelay   the host's decision for one incoming message, plus the list of
//               players it removed. No DOM, so scripts/test-chat.mjs runs it.
//   the panel   the button, the log, mute, quick reactions. DOM only inside
//               initChat() and what it returns.

import { validPlayerId } from "./player-id.js";
import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, makeRateLimit, setChatEnabled } from "./chat-core.js";

export const SLOW_TEXT = "Slow down a little.";

/* ---- the host's side ---- */

export class ChatRelay {
  constructor() {
    this.limit = makeRateLimit();
    this.removedPeers = new Set();
    this.removedIds = new Set();
    this.removedPids = new Set();
  }

  // `sender` is { cid, name } from the host's own player list. Returns
  // { drop: true }, { slow: true } or { msg: { from, name, text } }.
  handle(sender, raw, now = Date.now()) {
    if (!sender || typeof raw !== "string") return { drop: true };
    const text = cleanChat(raw);
    if (text === null) return { drop: true };
    if (!this.limit.allow(sender.cid, now)) return { slow: true };
    return { msg: { from: sender.cid, name: sender.name, text } };
  }

  // A kicked guest is refused again, by link, by tab id and by its hidden
  // player id (js/player-id.js), until the session ends. The player id is
  // what holds across a reload, which gives the guest a new link and tab id.
  remove(peerId, clientId, playerId = null) {
    if (peerId) this.removedPeers.add(peerId);
    if (clientId) this.removedIds.add(clientId);
    const pid = validPlayerId(playerId);
    if (pid && this.removedPids.size < BANNED_PIDS_MAX) this.removedPids.add(pid);
  }

  refuses(peerId, clientId, playerId = null) {
    const pid = validPlayerId(playerId);
    return this.removedPeers.has(peerId) || this.removedIds.has(clientId) || (pid !== null && this.removedPids.has(pid));
  }

  // The banned player ids, kept for this tab so a host that reloads and hosts
  // the same code again still refuses them. Never sent anywhere.
  loadBannedPids(storage = tabStorage()) {
    try {
      const list = JSON.parse(storage?.getItem(BANNED_PIDS_KEY) ?? "[]");
      if (Array.isArray(list)) for (const id of list.slice(0, BANNED_PIDS_MAX)) if (validPlayerId(id)) this.removedPids.add(id);
    } catch {
      // Unreadable: no bans restored.
    }
  }

  saveBannedPids(storage = tabStorage()) {
    try {
      storage?.setItem(BANNED_PIDS_KEY, JSON.stringify([...this.removedPids].slice(-BANNED_PIDS_MAX)));
    } catch {
      // Storage refused: the bans last until the page does.
    }
  }

  clearBannedPids(storage = tabStorage()) {
    this.removedPids.clear();
    clearBannedPidsStorage(storage);
  }
}

export const BANNED_PIDS_KEY = "pokeguessr.bannedPids";
export const BANNED_PIDS_MAX = 50;

function tabStorage() {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

export function clearBannedPidsStorage(storage = tabStorage()) {
  try {
    storage?.removeItem(BANNED_PIDS_KEY);
  } catch {
    // Nothing to clear.
  }
}

// What a guest accepts from the host, checked before it is drawn.
export function cleanIncoming(m) {
  if (!m || typeof m.text !== "string" || typeof m.name !== "string" || !Number.isInteger(m.from)) return null;
  const text = cleanChat(m.text);
  if (text === null) return null;
  return { from: m.from, name: Array.from(m.name).slice(0, 20).join(""), text };
}

/* ---- the panel ---- */

const $ = (id) => document.getElementById(id);

export function initChat({ send, kick, confirmKick = (name) => window.confirm(`Remove ${name}?`) }) {
  let active = false;
  let open = false;
  let unread = 0;
  let stick = true;
  let me = -1; // this device's chat id
  let canKick = false;
  let people = [];
  const muted = new Set();
  let lines = 0;

  const log = $("chatLog");

  function showButton() {
    const on = active && chatEnabled();
    $("chatBtn").classList.toggle("hidden", !on);
    if (!on) setOpen(false);
  }

  function setOpen(next) {
    open = next && active && chatEnabled();
    $("chatPanel").classList.toggle("hidden", !open);
    $("chatBtn").setAttribute("aria-expanded", String(open));
    if (open) {
      unread = 0;
      drawBadge();
      scrollDown(true);
      $("chatInput").focus({ preventScroll: true });
    }
  }

  function drawBadge() {
    const badge = $("chatBadge");
    badge.textContent = unread > 9 ? "9+" : String(unread);
    badge.classList.toggle("hidden", unread === 0);
    $("chatBtn").setAttribute("aria-label", unread ? `Chat, ${unread} unread` : "Chat");
  }

  function scrollDown(force = false) {
    if (force || stick) log.scrollTop = log.scrollHeight;
  }

  function addLine(className, name, text, cid) {
    const li = document.createElement("li");
    li.className = className;
    if (name) {
      const who = document.createElement("span");
      who.className = "chat-who";
      who.textContent = `${name}: `;
      li.append(who);
    }
    const body = document.createElement("span");
    body.textContent = text;
    li.append(body);
    if (cid !== undefined) li.dataset.cid = String(cid);
    log.append(li);
    lines++;
    while (lines > CHAT_KEEP) {
      log.firstElementChild?.remove();
      lines--;
    }
    scrollDown();
  }

  function bump() {
    if (open) return;
    unread++;
    drawBadge();
  }

  function drawPeople() {
    const list = $("chatPeople");
    list.replaceChildren();
    for (const p of people) {
      if (p.cid === me) continue;
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "chat-person";
      name.textContent = p.name;
      const mute = document.createElement("button");
      mute.type = "button";
      mute.className = "chat-small";
      const isMuted = muted.has(p.cid);
      mute.textContent = isMuted ? "Unmute" : "Mute";
      mute.setAttribute("aria-pressed", String(isMuted));
      mute.setAttribute("aria-label", `${isMuted ? "Unmute" : "Mute"} ${p.name}`);
      mute.addEventListener("click", () => {
        if (muted.has(p.cid)) muted.delete(p.cid);
        else muted.add(p.cid);
        drawPeople();
      });
      li.append(name, mute);
      if (canKick && p.seat > 0) {
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "chat-small";
        rm.textContent = "Remove";
        rm.setAttribute("aria-label", `Remove ${p.name} from the game`);
        rm.addEventListener("click", () => confirmKick(p.name) && kick(p.seat));
        li.append(rm);
      }
      list.append(li);
    }
    list.classList.toggle("hidden", list.childElementCount === 0);
  }

  function drawSwitch() {
    const on = chatEnabled();
    const el = document.querySelector("[data-chat-switch]");
    if (!el) return;
    el.setAttribute("aria-checked", String(on));
    el.querySelector(".switch-state").textContent = on ? "On" : "Off";
  }

  function setEnabled(on) {
    setChatEnabled(on);
    drawSwitch();
    showButton();
  }

  /* wiring */
  $("chatBtn").addEventListener("click", () => setOpen(!open));
  $("chatClose").addEventListener("click", () => {
    setOpen(false);
    $("chatBtn").focus();
  });
  $("chatOffBtn").addEventListener("click", () => setEnabled(false));
  document.querySelector("[data-chat-switch]")?.addEventListener("click", () => setEnabled(!chatEnabled()));
  log.addEventListener("scroll", () => {
    stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
  });

  const input = $("chatInput");
  const count = $("chatCount");
  input.maxLength = CHAT_MAX;
  input.addEventListener("input", () => {
    const n = Array.from(input.value).length;
    count.textContent = n >= CHAT_MAX - 30 ? `${CHAT_MAX - n}` : "";
  });
  // Keys typed here belong to the chat, not to the game's shortcuts.
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      setOpen(false);
      $("chatBtn").focus();
    }
  });
  const say = (raw) => {
    if (!active || !chatEnabled()) return false;
    const text = cleanChat(raw);
    if (text === null) return false;
    send(text);
    return true;
  };
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (say(input.value)) {
      input.value = "";
      count.textContent = "";
      stick = true;
    }
  });
  $("chatQuick").replaceChildren(
    ...QUICK_CHAT.map((text) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chat-chip";
      b.textContent = text;
      b.addEventListener("click", () => {
        stick = true;
        say(text);
      });
      return b;
    })
  );
  drawSwitch();

  return {
    // True while in a hosted or joined game; false clears everything.
    setActive(on) {
      if (on === active) return;
      active = on;
      if (!on) {
        log.replaceChildren();
        lines = 0;
        unread = 0;
        muted.clear();
        people = [];
        me = -1;
        canKick = false;
        drawPeople();
        drawBadge();
        $("chatNote").textContent = "";
        input.value = "";
        count.textContent = "";
      }
      showButton();
    },
    // `list` is [{ cid, name, seat }] of connected players; `self` this device's cid.
    setPlayers(list, self, hostView) {
      me = self;
      canKick = hostView;
      people = list;
      for (const id of [...muted]) if (!list.some((p) => p.cid === id)) muted.delete(id);
      drawPeople();
    },
    receive(m) {
      if (!active || !chatEnabled()) return;
      const own = m.from === me;
      if (!own && muted.has(m.from)) return;
      addLine(own ? "chat-line own" : "chat-line", m.name, m.text, m.from);
      if (!own) bump();
    },
    system(text) {
      if (!active || !chatEnabled()) return;
      addLine("chat-line system", "", text);
    },
    slow() {
      const note = $("chatNote");
      note.textContent = SLOW_TEXT;
      setTimeout(() => {
        if (note.textContent === SLOW_TEXT) note.textContent = "";
      }, 3000);
    },
  };
}
