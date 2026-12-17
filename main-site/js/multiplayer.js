// Games with others on the same network: one device hosts with a six
// character code, a link or a QR code, and up to seven others join, over
// net.js (STUN first, then a Cloudflare TURN relay for the guest, per
// docs/STUN-p2p-spec.md and docs/CFTURN-p2p-spec.md). Three ways to play:
//
//   race    everyone answers every Pokemon; the next comes once all have answered
//           or its time is up
//   turns   the Pokemon go round, one player at a time
//   duel    two players; the first right answer takes the Pokemon, and a
//           wrong answer is out for that Pokemon
//
// The host is authoritative. Guests send answers; the host checks and
// scores them and sends the whole game back, 20 times a second and on every
// change. Host and guests draw from the same snapshot, so every screen is
// the same game. Each player's own answers become their own game record:
// their replay, their link, and, on a seed the server picked, their own
// leaderboard entry with their own start ticket.
//
// Messages, beyond the spec's hello, state, bye and full:
//
//   { type: "hello", v, id, name, pid }          guest to host; id is per tab, pid is the
//                                                hidden per-browser id the host bans by
//   { type: "answer", round, turn, pick, ms, misses, hints }
//                                                guest to host; misses and
//                                                hints are Expert's help,
//                                                each device checking its
//                                                own guesses until one is
//                                                right or it skips
//   { type: "ping" }                             guest to host, the heartbeat
//   { type: "started" }                          host to guest: no new seats now
//   { type: "old", v }                           host to guest: different build
//   { type: "chat", text }                       guest to host: live chat, raw text
//   { type: "chat", from, name, text }           host to everyone: cleaned, from a chat id
//   { type: "chatSlow" }                         host to a guest sending too fast
//   { type: "kicked" }                           host to guest: removed from the game
//   { type: "host-reload" }                      host to all: its page is unloading, rejoin
//   { type: "bye" }                              host to all: it left on purpose
//
// Chat (js/chat.js) is relayed by the host and never leaves the connection.

import {
  Host, Guest, generateCode, isValidCode, normaliseCode, CODE_LENGTH, PROTOCOL_VERSION,
  getRelayIceServers, isRelayed, RELAY_TIMEOUT_MS,
} from "./net.js";
import * as game from "./game.js";
import * as view from "./view.js";
import { qrToSvg } from "./qr.js";
import { api, clientKey } from "./api.js";
import { MatchSearch, MATCH_UNAVAILABLE, formatWait } from "./matchmaking.js";
import { copyText, hydrateIcons, store } from "./ui.js";
import { getSettings } from "./settings.js";
import { MAX_PLAYERS, MODE_LABELS, MP_MODES, describeTypes, turnLimitMs, hintLimit, isTypeMask, difficultyById, maxCount } from "./rules.js";
import { newSeed, seedFromText } from "./seed.js";
import { buildGame, isCorrect, pokemonName } from "./quiz.js";
import { entry, packLog, unpackLog, cleanTyped, isAnswer, LOG_MAX_CHARS, NONE, SKIP, TIMEOUT } from "./log.js";
import { scoreLog } from "./score.js";
import { saveOnlineMatch, loadOnlineMatch, clearOnlineMatch } from "./resume.js";
import { ChatRelay, cleanIncoming, initChat, clearBannedPidsStorage } from "./chat.js";
import { validPlayerId } from "./player-id.js";
import { getPlayerId } from "./player-id.js";

const HOST_CODE_KEY = "pokeguessr.hostCode";
const LAST_CODE_KEY = "pokeguessr.lastCode";
const PLAYER_ID_KEY = "pokeguessr.playerId";
const TICKETS_KEY = "pokeguessr.mpTickets";
// The code that last needed the relay, for this tab only.
const RELAY_KEY = "pokeguessr.relayCode";

const SNAPSHOT_MS = 50;
const TICK_MS = 100;
const PING_MS = 1000;
const HOST_SILENCE_MS = 8000;
// Time, not missed snapshots: a few missed ones is an ordinary wifi stall,
// and a background host tab only ticks about once a second.
const GUEST_STALE_MS = 2000;
// No snapshot this long: the host is gone, hang up and rejoin.
const HOST_DEAD_MS = 6000;
// A guest that lost the host keeps asking for the same code this long.
const REJOIN_FOR_MS = 120000;
const REJOIN_DELAYS = [1500, 3000, 5000];
const COUNTDOWN_MS = 3000;
const REVEAL_MS = 2200;
// Guests see each Pokemon a moment after the host does.
const GRACE_MS = 800;
// Online matches: how long a host waits for the others, how long a guest
// keeps trying a host that has not reached the broker yet, and how often.
const MATCH_WAIT_MS = 30000;
const MATCH_JOIN_MS = 20000;
const MATCH_RETRY_MS = 2000;
const NAME_MAX = 20;
const PHASES = ["lobby", "starting", "countdown", "question", "reveal", "over"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PASTED = "A game on a pasted seed is not scored for the leaderboard, since its answers could have been seen before.";

const $ = (id) => document.getElementById(id);

let role = null; // "host" | "guest" | null
let host = null;
let guest = null;
let code = "";
let retriedTaken = false;
let reconnects = 0;
let wasConnected = false;
let rejoinSince = 0;
let rejoinTimer = null;
let rejoinBlocked = false; // full, started, old, removed or host left: do not ask again
let hostGoneAt = 0;
let wakeLock = null;
let chatUi = null;
let nextCid = 1; // chat ids, per hosted game; the host is 0

/* ---- who this tab is ----
   Per tab, so two tabs of one browser are two players, and kept for the
   tab's life, so a guest that reloads gets its seat back. */

function makeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let memoryId = null;
function playerId() {
  try {
    let id = sessionStorage.getItem(PLAYER_ID_KEY);
    if (!/^[A-Za-z0-9_-]{16}$/.test(id ?? "")) {
      id = makeId();
      sessionStorage.setItem(PLAYER_ID_KEY, id);
    }
    return id;
  } catch {
    memoryId ??= makeId();
    return memoryId;
  }
}

function cleanName(value) {
  const name = Array.from(String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim())
    .slice(0, NAME_MAX)
    .join("");
  return name || "Player";
}

const myName = () => cleanName(getSettings().name ?? "");

/* ---- start tickets, one per player per game ---- */

function savedTicket(roomId, seat) {
  return store.getJSON(TICKETS_KEY)?.[`${roomId}:${seat}`] ?? null;
}
function saveTicket(roomId, seat, gameId) {
  const all = store.getJSON(TICKETS_KEY) ?? {};
  all[`${roomId}:${seat}`] = gameId;
  // The last few games are all a reload could want.
  store.set(TICKETS_KEY, Object.fromEntries(Object.entries(all).slice(-6)));
}

function unrankedReason(err) {
  if (err?.code === "offline") return "This game started offline, so it is not scored for the leaderboard.";
  if (err?.code === "not_configured") return "The leaderboard is not set up yet, so this game is not scored.";
  if (err?.code === "same_device") return "The host's browser cannot also be a guest on the leaderboard, so this game is not scored.";
  return err?.message || "The leaderboard could not be reached when this game started, so it is not scored.";
}

/* ======================================================================
   The host
   ====================================================================== */

let room = null;

function newRoom(plan, format) {
  return {
    format,
    plan, // { difficulty, types, count, seed: text or null }
    round: 0,
    phase: "lobby",
    chat: new ChatRelay(),
    players: [{ cid: 0, id: playerId(), name: myName(), link: null, connected: true, lastHeard: Date.now(), entries: [], score: 0, correct: 0 }],
    seed: null,
    game: null,
    roomId: null,
    serverSeed: false,
    ticket: null,
    unranked: null,
    turn: 0,
    turnStart: 0,
    turnEnds: 0,
    phaseEnds: 0,
    winner: -1,
  };
}

const joinLink = (c) => `${location.origin}/?join=${c}`;

// `online` is { code, size } for a host an online match picked: that code,
// and a game always on a fresh seed from the server, so it can be ranked.
// `resume` is { code, plan } for a host reopening its online match after a
// reload: the same code and options, as an ordinary party the host starts by
// hand, leaving the personal host code alone.
export function startHosting(online = null, resume = null) {
  if (role === "host" && host) return;
  const chosen = resume ? { ...resume.plan, seed: null } : game.getSetup();
  if (!chosen) return;
  closeAll();
  role = "host";
  room = newRoom({ difficulty: chosen.difficulty, types: chosen.types, count: chosen.count, seed: online || resume ? null : chosen.seed?.text ?? null }, chosen.format);
  if (online) room.online = { size: online.size, code: online.code, since: Date.now() };
  if (resume) room.fixedCode = { code: resume.code, until: Date.now() + MATCH_JOIN_MS };
  openHost();
}

function openHost() {
  // An online match hosts under the code the match gave, and leaves the
  // personal host code alone.
  const savedCode = room.online || room.fixedCode ? null : readCode(HOST_CODE_KEY);
  const reusedCode = Boolean(savedCode);
  code = room.online ? room.online.code : room.fixedCode ? room.fixedCode.code : (savedCode ?? generateCode());
  if (!room.online && !room.fixedCode) store.set(HOST_CODE_KEY, code);
  // The same code again after a reload keeps the bans; a new code starts clean.
  if (room.fixedCode || reusedCode) room.chat.loadBannedPids();
  else room.chat.clearBannedPids();

  game.showPanel("net");
  $("netTitle").textContent = room.online ? "Online match" : "Game with others";
  $("matchAgainBtn").classList.add("hidden");
  $("hostView").classList.toggle("hidden", Boolean(room.online));
  $("hostCode").textContent = code;
  $("hostQr").innerHTML = qrToSvg(joinLink(code));
  $("copyLinkLabel").textContent = "Copy link";
  $("newCodeBtn").classList.toggle("hidden", Boolean(room.online || room.fixedCode));
  $("netRetryBtn").classList.add("hidden");
  $("netCancelLabel").textContent = "Cancel";
  setNetStatus(navigator.onLine === false ? "Playing with others needs a connection to pair." : "Setting up the code.");
  renderLobby(snapshotFor(0));

  const mine = new Host({ maxGuests: MAX_PLAYERS.race - 1 });
  host = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (host !== mine) return;
    if (detail.taken && room?.fixedCode) {
      // Our own code, not yet let go of by the broker after the reload: the
      // same code again, every two seconds for a while, never a new one.
      if (Date.now() < room.fixedCode.until) {
        setNetStatus("Reopening your online match.");
        setTimeout(() => host === mine && room?.fixedCode && reopenHost(), MATCH_RETRY_MS);
      } else setNetStatus("That code is still in use. Leave and try again in a minute.", true);
      return;
    }
    if (detail.taken && !retriedTaken && !room?.online) {
      // Another tab holds it, or the broker has not let go of it yet.
      retriedTaken = true;
      store.remove(HOST_CODE_KEY);
      reopenHost();
      return;
    }
    if (detail.status === "waiting") retriedTaken = false;
    if (detail.status === "error") {
      setNetStatus(detail.message, true);
      if (room?.online && room.phase === "lobby") matchFailed(detail.message);
    } else if (room?.phase === "lobby") setNetStatus(lobbyStatus());
    if (detail.status === "connected") acquireWakeLock();
    renderBar();
  });
  mine.addEventListener("message", ({ detail }) => {
    if (host === mine) onHostMessage(detail.message, detail.from);
  });
  mine.addEventListener("leave", ({ detail }) => {
    if (host === mine) onLinkGone(detail.id);
  });

  mine.start(code).catch(() => {
    if (host !== mine) return;
    host = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
  });
}

function reopenHost() {
  host?.close();
  host = null;
  openHost();
}

function stopHosting() {
  clearBannedPidsStorage(); // leaving on purpose ends the bans
  // Told first, so guests see "Host left" and not a frozen board.
  const old = host;
  old?.send({ type: "bye" });
  host = null;
  if (old) setTimeout(() => old.close(), 250);
  room = null;
  role = null;
  releaseWakeLock();
}

const connectedPlayers = () => room.players.filter((p) => p.connected);

function lobbyStatus() {
  const n = connectedPlayers().length;
  if (room.online && n < 2) return "Match found. Waiting for the others to connect.";
  if (n < 2) return "Waiting for others to join.";
  if (room.format === "duel" && n > 2) return "Head to head is for two players.";
  return `${n} players ready. Start when everyone is in.`;
}

function onLinkGone(peerId) {
  const p = room?.players.find((x) => x.link === peerId);
  if (!p) return;
  p.link = null;
  p.connected = false;
  // Before a game a seat is not held for anybody.
  if (room.phase === "lobby") room.players = room.players.filter((x) => x !== p);
  changed();
}

function onHostMessage(message, from) {
  if (!room) return;
  const p = room.players.find((x) => x.link === from);
  if (p) p.lastHeard = Date.now();

  switch (message.type) {
    case "hello": {
      if (message.v !== PROTOCOL_VERSION) {
        host.send({ type: "old", v: PROTOCOL_VERSION }, from);
        return;
      }
      if (typeof message.id !== "string" || !/^[A-Za-z0-9_-]{16}$/.test(message.id) || message.id === room.players[0].id) return;
      if (room.chat.refuses(from, message.id, message.pid)) {
        refuse(from, "kicked");
        return;
      }
      const known = room.players.find((x) => x.id === message.id);
      if (known) {
        // Back after a reload or a dropped link: the same seat.
        const old = known.link && known.link !== from ? host.links.get(known.link) : null;
        known.link = from;
        known.connected = true;
        known.lastHeard = Date.now();
        known.name = cleanName(message.name);
        if (old) host.drop(old);
      } else if (room.phase !== "lobby") {
        refuse(from, "started");
        return;
      } else if (room.players.length >= MAX_PLAYERS[room.format]) {
        refuse(from, "full");
        return;
      } else {
        room.players.push({ cid: nextCid++, id: message.id, pid: validPlayerId(message.pid), name: cleanName(message.name), link: from, connected: true, lastHeard: Date.now(), entries: [], score: 0, correct: 0 });
      }
      if (room.phase === "lobby") setNetStatus(lobbyStatus());
      changed();
      return;
    }
    case "answer": {
      if (!p || message.round !== room.round || message.turn !== room.turn) return;
      const seat = room.players.indexOf(p);
      applyAnswer(seat, message.pick, message.ms, { misses: message.misses, hints: message.hints });
      return;
    }
    case "chat":
      if (p) relayChat(p, message.text);
      return;
    case "bye":
      if (p) {
        p.connected = false;
        p.link = null;
        if (room.phase === "lobby") room.players = room.players.filter((x) => x !== p);
        changed();
      }
      return;
    default:
      // ping, and anything this build does not know: ignored, never thrown on.
      return;
  }
}

function refuse(peerId, type) {
  host.send({ type }, peerId);
  const link = host.links.get(peerId);
  if (link) setTimeout(() => host?.links.get(peerId) === link && host.drop(link), 500);
}

/* ---- chat and removing a guest ---- */

// One message, from the host's own seat or a guest's: clean, rate limit, then
// to every connected guest (the sender too, so all screens show the cleaned
// text) and onto the host's own screen. The host relays whether or not its
// own screen shows chat.
function relayChat(p, raw) {
  if (!room || role !== "host") return;
  const result = room.chat.handle(p, raw);
  if (result.slow) {
    if (p.link) host?.send({ type: "chatSlow" }, p.link);
    else chatUi?.slow();
    return;
  }
  if (!result.msg) return;
  const out = { type: "chat", ...result.msg };
  for (const q of room.players) if (q.link) host.send(out, q.link);
  chatUi?.receive(out);
}

function sendChat(text) {
  if (role === "host" && room) relayChat(room.players[0], text);
  else if (role === "guest") guest?.send({ type: "chat", text });
}

// Host only. The guest is told, its link closed, its seat freed the way a
// leave frees it, and it is refused again for the rest of this game.
function kickSeat(seat) {
  if (role !== "host" || !room || seat < 1) return;
  const p = room.players[seat];
  if (!p) return;
  const peer = p.link;
  room.chat.remove(peer, p.id, p.pid);
  room.chat.saveBannedPids();
  if (peer) {
    host.send({ type: "kicked" }, peer);
    const link = host.links.get(peer);
    if (link) setTimeout(() => host?.links.get(peer) === link && host.drop(link), 400);
  }
  p.link = null;
  p.connected = false;
  room.chat.limit.forget(p.cid);
  if (room.phase === "lobby") room.players = room.players.filter((x) => x !== p);
  chatUi?.system(`${p.name} was removed`);
  if (room.phase === "lobby") setNetStatus(lobbyStatus());
  changed();
}

// The guest side of being removed: no reconnecting, and nothing to resume.
function onKicked() {
  rejoinBlocked = true;
  clearTimeout(rejoinTimer);
  leaveGuest();
  chatUi?.setActive(false);
  game.showPanel("net");
  $("hostView").classList.add("hidden");
  $("lobbyStartBtn").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  $("matchInfo").classList.add("hidden");
  $("lobbyPlayers").innerHTML = "";
  $("lobbySummary").textContent = "";
  $("netCancelLabel").textContent = "Back";
  setNetStatus("The host removed you from the game.", true);
  endMatch();
}

function syncChatPeople(s) {
  if (!chatUi) return;
  const list = s.players.map((p, seat) => ({ cid: p.cid, name: p.name, seat, connected: p.connected })).filter((p) => p.connected);
  chatUi.setPlayers(list, s.players[s.you]?.cid ?? -1, role === "host");
}

/* ---- running a game ---- */

async function startGame() {
  if (!room || (room.phase !== "lobby" && room.phase !== "over")) return;
  const players = connectedPlayers();
  if (players.length < 2 || (room.format === "duel" && players.length !== 2)) {
    setNetStatus(lobbyStatus(), true);
    return;
  }
  room.players = players.map((p) => ({ ...p, entries: [], score: 0, correct: 0 }));
  room.phase = "starting";
  changed();

  const plan = room.plan;
  let seed = plan.seed ? seedFromText(plan.seed) : null;
  room.roomId = null;
  room.ticket = null;
  room.serverSeed = false;
  room.unranked = seed ? PASTED : null;
  if (!seed) {
    try {
      if (navigator.onLine === false) throw { code: "offline" };
      const t = await api.start({ mode: room.format, players: room.players.length, difficulty: plan.difficulty, types: plan.types, count: plan.count });
      seed = seedFromText(t.seed);
      if (seed) {
        room.roomId = t.game_id;
        room.serverSeed = t.server_seed === true;
        room.ticket = { gameId: t.game_id, serverSeed: room.serverSeed };
      }
    } catch (err) {
      room.unranked = unrankedReason(err);
    }
    if (!room) return;
    seed ??= newSeed(plan.difficulty, plan.types, plan.count);
    room.unranked ??= room.ticket ? null : unrankedReason(null);
  }

  room.round++;
  room.seed = seed;
  room.game = buildGame(seed);
  room.phase = "countdown";
  room.phaseEnds = Date.now() + COUNTDOWN_MS;
  changed();
}

function startTurn(i) {
  const now = Date.now();
  room.turn = i;
  room.phase = "question";
  room.turnStart = now;
  room.turnEnds = now + turnLimitMs(room.plan.difficulty) + GRACE_MS;
  room.winner = -1;
  changed();
}

const activeSeat = () => (room.format === "turns" ? room.turn % room.players.length : -1);

function mayAnswer(seat) {
  if (room.phase !== "question") return false;
  if (room.players[seat]?.entries[room.turn] !== undefined) return false;
  return room.format !== "turns" || seat === activeSeat();
}

function applyAnswer(seat, pick, ms, help) {
  if (!room || !mayAnswer(seat)) return;
  const q = room.game.questions[room.turn];
  if (pick !== SKIP) {
    if (q.options && !(Number.isInteger(pick) && pick >= 0 && pick < q.options.length)) return;
    if (!q.options && (typeof pick !== "string" || !cleanTyped(pick))) return;
  }
  if (!Number.isFinite(ms) || ms < 0) return;
  // entry() cleans the counts; only Hard and Expert keep them, and no more
  // hints than the question has to give.
  const kept = q.retries ? { misses: help.misses, hints: Math.min(Number(help.hints) || 0, hintLimit(q)) } : undefined;
  const e = entry(pick, Math.min(ms, turnLimitMs(room.plan.difficulty)), kept);
  room.players[seat].entries[room.turn] = e;

  if (room.format === "duel" && isAnswer(e.pick) && isCorrect(q, e.pick)) {
    room.winner = seat;
    reveal();
    return;
  }
  const waiting =
    room.format === "turns"
      ? room.players[activeSeat()].entries[room.turn] === undefined
      : room.players.some((p) => p.connected && p.entries[room.turn] === undefined);
  if (waiting) changed();
  else reveal();
}

// The Pokemon's answers are in, or its time is up. Everyone without an entry
// gets the one the way of playing gives them.
function reveal() {
  const t = room.turn;
  const spent = Math.min(turnLimitMs(room.plan.difficulty), Date.now() - room.turnStart);
  room.players.forEach((p, seat) => {
    if (p.entries[t] !== undefined) return;
    const theirs = room.format === "turns" ? seat === activeSeat() : !(room.format === "duel" && room.winner >= 0);
    p.entries[t] = theirs ? entry(TIMEOUT, spent) : entry(NONE, 0);
  });
  rescore(false);
  room.phase = "reveal";
  room.phaseEnds = Date.now() + REVEAL_MS;
  changed();
}

function rescore(done) {
  for (const p of room.players) {
    const s = scoreLog(room.game, p.entries, { done });
    p.score = s.score;
    p.correct = s.correct;
  }
}

function over() {
  rescore(true);
  room.phase = "over";
  changed();
}

function hostTick() {
  if (role !== "host" || !room) return;
  const now = Date.now();
  if (room.online && room.phase === "lobby") {
    // Everyone is in, or the wait is up and enough are.
    const n = connectedPlayers().length;
    if (n >= room.online.size) startGame();
    else if (now - room.online.since >= MATCH_WAIT_MS) {
      if (n >= 2) startGame();
      else matchFailed("Nobody joined the match.");
      return;
    }
  }
  if (room.phase === "countdown" && now >= room.phaseEnds) startTurn(0);
  else if (room.phase === "question") {
    const active = room.format === "turns" ? room.players[activeSeat()] : null;
    if (now >= room.turnEnds || (active && !active.connected && now - room.turnStart > 1500)) reveal();
  } else if (room.phase === "reveal" && now >= room.phaseEnds) {
    if (room.turn + 1 < room.game.questions.length) startTurn(room.turn + 1);
    else over();
  }

  // A guest silent this long has probably gone. Its seat is kept in a game,
  // so it can come back.
  for (const p of [...(room?.players ?? [])]) {
    if (p.link && p.connected && now - p.lastHeard > HOST_SILENCE_MS) {
      const gone = p.link;
      const link = host?.links.get(gone);
      if (link) host.drop(link);
      onLinkGone(gone);
    }
  }
  if (room && room.phase !== "lobby") {
    render(snapshotFor(0));
    renderBar();
  }
}

// The game as seat `seat` sees it. Only its own answers travel, packed.
function snapshotFor(seat) {
  const now = Date.now();
  const t = room.turn;
  const inTurn = room.phase === "question" || room.phase === "reveal";
  const mine = room.players[seat]?.entries ?? [];
  const known = [];
  for (const e of mine) {
    if (e === undefined) break;
    known.push(e);
  }
  return {
    type: "state",
    v: PROTOCOL_VERSION,
    round: room.round,
    phase: room.phase,
    format: room.format,
    plan: { difficulty: room.plan.difficulty, types: room.plan.types, count: room.plan.count },
    seed: room.seed && room.phase !== "lobby" && room.phase !== "starting" ? room.seed.text : null,
    roomId: room.roomId,
    serverSeed: room.serverSeed,
    // Why nobody's game is scored, when the host has no ticket.
    unranked: room.unranked,
    turn: t,
    left: Math.max(0, room.phase === "question" ? room.turnEnds - GRACE_MS - now : room.phaseEnds - now),
    you: seat,
    winner: room.winner,
    players: room.players.map((p) => {
      const e = inTurn ? p.entries[t] : undefined;
      return {
        cid: p.cid,
        name: p.name,
        connected: p.connected,
        score: p.score,
        correct: p.correct,
        answered: e !== undefined && e.pick !== NONE,
        right: room.phase === "reveal" && e && e.pick !== NONE ? isAnswer(e.pick) && isCorrect(room.game.questions[t], e.pick) : null,
      };
    }),
    log: packLog(known),
  };
}

function broadcast() {
  if (role !== "host" || !host || !room) return;
  room.players.forEach((p, seat) => {
    if (p.link) host.send(snapshotFor(seat), p.link);
  });
}

function changed() {
  if (!room) return;
  broadcast();
  const mine = snapshotFor(0);
  syncChatPeople(mine);
  render(mine);
}

/* ======================================================================
   The guest
   ====================================================================== */

let guestGame = null; // { round, seed, game }
let lastState = 0;
let lastSnap = null;

// The relay fallback: one direct (STUN only) attempt, then at most one more
// with Cloudflare TURN in the ICE list.
const PREFETCH_AFTER_MS = 5000;
let mode = "direct"; // "direct" | "relay"
let attempts = 0; // bumped per attempt, so a stale one stops after awaiting
let fetchingRelay = false; // between the two attempts, with no Guest yet
let viaRelay = false; // the open link's selected pair goes through the relay
let prefetch = null;
let prefetchTimer = null;

function relayCode() {
  try {
    return sessionStorage.getItem(RELAY_KEY);
  } catch {
    return null;
  }
}

function rememberRelay(c) {
  try {
    if (c) sessionStorage.setItem(RELAY_KEY, c);
    else sessionStorage.removeItem(RELAY_KEY);
  } catch {
    // Storage refused: the next reconnect tries direct first, nothing more.
  }
}

// `forceRelay` skips the direct attempt; for testing the relay on purpose.
export async function join(input, { forceRelay = false, rejoin = false } = {}) {
  const c = normaliseCode(input);
  if (!isValidCode(c)) {
    setNetStatus(`A code is ${CODE_LENGTH} characters.`, true);
    const field = $("joinInput");
    field.classList.remove("shake");
    void field.offsetWidth;
    field.classList.add("shake");
    field.focus();
    return;
  }
  if (role !== "guest" || code !== c) reconnects = 0;
  if (!rejoin) resetRejoin();
  const inGame = role === "guest" && lastSnap && lastSnap.phase !== "lobby";
  closeAll();
  role = "guest";
  code = c;
  lastState = 0;

  if (!inGame) {
    game.showPanel("net");
    $("hostView").classList.add("hidden");
    $("newCodeBtn").classList.add("hidden");
    $("lobbyStartBtn").classList.add("hidden");
    $("lobbySummary").textContent = "";
    $("lobbyPlayers").innerHTML = "";
    $("netCancelLabel").textContent = "Leave";
    $("netTitle").textContent = matchInfo ? "Online match" : "Game with others";
  }
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  setNetStatus(navigator.onLine === false ? "Playing with others needs a connection to pair." : `Connecting to ${c}.`);

  // Skip the direct attempt if this code needed the relay last time.
  await attempt(forceRelay || relayCode() === c ? "relay" : "direct");
}

function resetRejoin() {
  clearTimeout(rejoinTimer);
  wasConnected = false;
  rejoinSince = 0;
  rejoinBlocked = false;
  hostGoneAt = 0;
  reconnects = 0;
}

// Ask for the same code again, backing off, for about two minutes. False
// when it is time to give up.
function scheduleRejoin() {
  if (role !== "guest" || rejoinBlocked) return false;
  const now = Date.now();
  rejoinSince ||= now;
  if (now - rejoinSince > REJOIN_FOR_MS) return false;
  const c = code;
  const delay = REJOIN_DELAYS[Math.min(reconnects, REJOIN_DELAYS.length - 1)];
  reconnects++;
  clearTimeout(rejoinTimer);
  rejoinTimer = setTimeout(() => role === "guest" && code === c && join(c, { rejoin: true }), delay);
  return true;
}

// The host is gone or silent: hang up the dead link and keep trying.
function hostGone() {
  if (role !== "guest" || rejoinBlocked) return;
  hostGoneAt ||= Date.now();
  attempts++;
  guest?.close();
  guest = null;
  if (!scheduleRejoin()) endRejoin("Host disconnected. Could not reconnect.");
  renderBar();
}

// No more asking: out of tries, or the host said no or left. Back to the
// join screen with the retry button.
function endRejoin(text, block = false) {
  if (block) rejoinBlocked = true;
  clearTimeout(rejoinTimer);
  clearTimeout(matchRetry);
  leaveGuest();
  chatUi?.setActive(false);
  game.showPanel("net");
  $("hostView").classList.add("hidden");
  $("lobbyStartBtn").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netCancelLabel").textContent = "Back";
  showFailure(text);
}

async function attempt(nextMode) {
  const token = ++attempts;
  mode = nextMode;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  guest?.close();
  guest = null;

  let iceServers; // undefined means STUN only
  if (mode === "relay") {
    fetchingRelay = true;
    if (!lastSnap || lastSnap.phase === "lobby") setNetStatus("Trying another route.");
    renderBar();
    iceServers = await (prefetch || getRelayIceServers());
    prefetch = null;
    fetchingRelay = false;
    if (token !== attempts || role !== "guest") return;
    if (!iceServers) {
      // Relay unavailable: report it as the STUN-only build does.
      onGuestStatus({ status: "unreachable" });
      return;
    }
  }

  const c = code;
  const mine = new Guest();
  guest = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (guest !== mine) return; // stale attempt
    if (detail.status === "connected") mine.send({ type: "hello", v: PROTOCOL_VERSION, id: playerId(), name: myName(), pid: getPlayerId() });
    onAttemptStatus(mine, detail);
  });
  mine.addEventListener("message", ({ detail }) => {
    if (guest === mine) onGuestMessage(detail.message);
  });

  try {
    await mine.connect(c, { sid: playerId() }, {
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    store.set(LAST_CODE_KEY, c);
  } catch {
    if (guest !== mine) return;
    guest = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
    $("netRetryBtn").classList.remove("hidden");
  }
}

function onAttemptStatus(mine, detail) {
  // Warm the relay credentials while a slow direct attempt is still running.
  if (detail.status === "connecting" && mode === "direct") {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (guest === mine && mode === "direct" && mine.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  }

  // One retry through the relay, never more. The person stays in
  // "connecting": the first unreachable is not shown.
  if (detail.status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  if (detail.status === "connected") {
    clearTimeout(prefetchTimer);
    rememberRelay(mode === "relay" ? code : null);
    if (mode === "relay") {
      isRelayed(mine.link).then((relayed) => {
        if (guest !== mine || mine.status !== "connected") return;
        viaRelay = relayed;
        if (!lastSnap || lastSnap.phase === "lobby") setNetStatus(connectedText());
        renderBar();
      });
    }
  }

  onGuestStatus(detail);
}

function connectedText() {
  return viaRelay ? "Connected via relay. Waiting for the host to start." : "Connected. Waiting for the host to start.";
}

const UNREACHABLE =
  "Could not reach the host. Try joining the same wifi, or turn on a hotspot on one device and join it from the others. Check the code is still the one on screen.";

// A failure before the lobby: a retry button, or, in an online match, a new search.
function showFailure(text) {
  clearOnlineMatch();
  setNetStatus(text, true);
  $("netRetryBtn").classList.toggle("hidden", Boolean(matchInfo));
  $("matchAgainBtn").classList.toggle("hidden", !matchInfo);
}

function onGuestStatus({ status, message, type }) {
  const inGame = lastSnap && lastSnap.phase !== "lobby";
  // The host of a match may not have reached the broker yet.
  if (status === "error" && type === "peer-unavailable" && matchInfo?.role === "guest" && !inGame) {
    if (Date.now() < matchInfo.joinUntil) {
      setNetStatus("Waiting for the host to get ready.");
      const c = code;
      const info = matchInfo;
      clearTimeout(matchRetry);
      matchRetry = setTimeout(() => matchInfo === info && role === "guest" && code === c && join(c), MATCH_RETRY_MS);
      renderBar();
      return;
    }
  }
  // Lost the host mid-game: peer-unavailable just means it has not
  // registered again yet. Keep asking.
  if ((status === "error" || status === "unreachable") && wasConnected && !rejoinBlocked) {
    hostGoneAt ||= Date.now();
    if (!scheduleRejoin()) endRejoin("Host disconnected. Could not reconnect.");
    renderBar();
    return;
  }
  if (status === "connected") {
    reconnects = 0;
    rejoinSince = 0;
    hostGoneAt = 0;
    wasConnected = true;
    acquireWakeLock();
    if (!inGame) setNetStatus(connectedText());
  } else if (status === "dropped") {
    // Probably coming back: ask again, backing off, for a couple of minutes.
    hostGoneAt ||= Date.now();
    if (!scheduleRejoin()) endRejoin("Host disconnected. Could not reconnect.");
  } else if (status === "unreachable" || status === "error") {
    const text = status === "unreachable" ? UNREACHABLE : message;
    if (inGame) renderBar(text);
    else showFailure(text);
  }
  renderBar();
}

function validSnapshot(s) {
  return (
    s.type === "state" &&
    Number.isInteger(s.round) &&
    s.round >= 0 &&
    PHASES.includes(s.phase) &&
    MP_MODES.includes(s.format) &&
    s.plan &&
    typeof s.plan === "object" &&
    isTypeMask(s.plan.types) &&
    difficultyById(s.plan.difficulty) !== null &&
    Number.isInteger(s.plan.count) &&
    s.plan.count >= 1 &&
    s.plan.count <= maxCount(s.plan.types) &&
    (s.seed === null || (typeof s.seed === "string" && s.seed.length <= 24)) &&
    (s.roomId === null || (typeof s.roomId === "string" && UUID.test(s.roomId))) &&
    typeof s.serverSeed === "boolean" &&
    (s.unranked === null || (typeof s.unranked === "string" && s.unranked.length <= 300)) &&
    Number.isInteger(s.turn) &&
    s.turn >= 0 &&
    s.turn < s.plan.count &&
    Number.isFinite(s.left) &&
    Number.isInteger(s.you) &&
    Number.isInteger(s.winner) &&
    Array.isArray(s.players) &&
    s.players.length >= 1 &&
    s.players.length <= 8 &&
    s.you >= 0 &&
    s.you < s.players.length &&
    s.players.every(
      (p) =>
        p &&
        typeof p.name === "string" &&
        p.name.length <= NAME_MAX * 2 &&
        typeof p.connected === "boolean" &&
        Number.isInteger(p.score) &&
        p.score >= 0 &&
        Number.isInteger(p.correct) &&
        typeof p.answered === "boolean" &&
        (p.right === null || typeof p.right === "boolean")
    ) &&
    typeof s.log === "string" &&
    s.log.length <= LOG_MAX_CHARS
  );
}

function onGuestMessage(message) {
  switch (message.type) {
    case "state": {
      if (!validSnapshot(message)) return;
      // Rebuilt field by field, so nothing unexpected rides along.
      const s = {
        ...message,
        plan: { difficulty: message.plan.difficulty, types: message.plan.types, count: message.plan.count },
        players: message.players.map((p, i) => ({ ...p, name: cleanName(p.name), cid: Number.isInteger(p.cid) ? p.cid : i })),
      };
      if (s.seed !== null) {
        const seed = seedFromText(s.seed);
        if (!seed || seed.types !== s.plan.types || seed.difficulty !== s.plan.difficulty || seed.count !== s.plan.count) return;
        if (!guestGame || guestGame.round !== s.round || guestGame.seed.text !== seed.text) {
          guestGame = { round: s.round, seed, game: buildGame(seed), ticket: null, unranked: null };
          requestTicket(guestGame, s);
        }
      }
      lastState = Date.now();
      lastSnap = s;
      syncChatPeople(s);
      render(s);
      renderBar();
      return;
    }
    case "chat": {
      const m = cleanIncoming(message);
      if (m) chatUi?.receive(m);
      return;
    }
    case "chatSlow":
      chatUi?.slow();
      return;
    case "kicked":
      onKicked();
      return;
    case "full":
      endRejoin("This game is full.", true);
      return;
    case "started":
      endRejoin("That game has already started. Join when the next one does.", true);
      return;
    case "old":
      endRejoin("The host's device is on a different version. Reload both and try again.", true);
      return;
    case "host-reload":
      hostGone();
      return;
    case "bye":
      endRejoin("Host left the game.", true);
      return;
    default:
      return;
  }
}

// A guest's own start ticket on the host's game, so its answers can go on
// the leaderboard under its own name.
async function requestTicket(g, s) {
  // No room: the host has no ticket either, and says why in `unranked`.
  if (!s.roomId) return;
  const held = savedTicket(s.roomId, s.you);
  if (held) {
    g.ticket = { gameId: held, serverSeed: s.serverSeed };
    return;
  }
  try {
    const t = await api.start({ room: s.roomId, seat: s.you });
    g.ticket = { gameId: t.game_id, serverSeed: t.server_seed === true };
    saveTicket(s.roomId, s.you, t.game_id);
  } catch (err) {
    g.unranked = unrankedReason(err);
  }
}

function leaveGuest() {
  clearTimeout(rejoinTimer);
  wasConnected = false;
  rejoinSince = 0;
  hostGoneAt = 0;
  attempts++;
  fetchingRelay = false;
  clearTimeout(prefetchTimer);
  guest?.leave();
  guest = null;
  rememberRelay(null);
  role = null;
  lastSnap = null;
  guestGame = null;
  store.remove(LAST_CODE_KEY);
  releaseWakeLock();
}

/* ======================================================================
   Both: drawing a snapshot
   ====================================================================== */

// What this device has on screen, so a snapshot 20 times a second only
// redraws what changed.
const drawn = { round: -1, phase: "", turn: -1, revealed: "", resultRound: -1, strip: "", shownAt: null, pending: null, live: null, tries: game.newTries(), line: null };

function localGame() {
  if (role === "host") return room?.game ? { seed: room.seed, game: room.game, round: room.round } : null;
  return guestGame;
}

function ownEntries(s, g) {
  if (role === "host") return room.players[0].entries.filter((e) => e !== undefined);
  return unpackLog(s.log, g.game, { partial: true }) ?? [];
}

function render(s) {
  if (s.phase === "lobby" || s.phase === "starting") {
    renderLobby(s);
    return;
  }
  const g = localGame();
  if (!g || g.round !== s.round) return;

  if (s.phase === "over") {
    if (drawn.resultRound !== s.round) showOver(s, g);
    return;
  }

  if (drawn.round !== s.round) {
    drawn.round = s.round;
    drawn.turn = -1;
    drawn.revealed = "";
    drawn.strip = "";
    game.enterPlay({ seedText: g.seed.text, others: true });
    $("skipBtn").classList.remove("hidden");
    view.setPickHandler(onLocalPick);
  }

  const mine = ownEntries(s, g);
  const count = g.game.questions.length;
  const score = s.players[s.you].score;
  const streak = scoreLog(g.game, mine, { done: false }).streak;
  game.hud({ turn: s.turn, count, scoreText: `${score.toLocaleString("en")} points`, streak, progress: (s.phase === "reveal" ? s.turn + 1 : s.turn) / count });
  renderStrip(s);

  const timer = $("turnTimer");
  timer.classList.toggle("hidden", s.phase !== "question");
  if (s.phase === "question") timer.firstElementChild.style.width = `${Math.round((100 * s.left) / turnLimitMs(s.plan.difficulty))}%`;

  if (s.phase === "countdown") {
    if (drawn.phase !== "countdown") {
      $("artStage").classList.remove("loaded");
      $("options").innerHTML = "";
      $("typedForm").classList.add("hidden");
      $("prompt").textContent = `${MODE_LABELS[s.format]}: ${game.describeSettings(s.plan)}.`;
    }
    view.setFeedback(`Starting in ${Math.max(1, Math.ceil(s.left / 1000))}.`);
    drawn.phase = s.phase;
    return;
  }

  const q = g.game.questions[s.turn];
  if (s.phase === "question") {
    if (drawn.turn !== s.turn || drawn.phase !== "question") {
      drawn.turn = s.turn;
      drawn.pending = null;
      drawn.shownAt = null;
      drawn.live = null;
      drawn.tries = game.newTries();
      drawn.line = null;
      const key = `${s.round}:${s.turn}`;
      view.showQuestion(q, { interactive: false, showKeys: getSettings().show_keys }).then(() => {
        if (`${drawn.round}:${drawn.turn}` === key && drawn.phase === "question") {
          drawn.shownAt = performance.now();
          syncLive(lastFor());
        }
      });
      const next = g.game.questions[s.turn + 1];
      if (next) view.preloadArt(next.answer);
    }
    drawn.phase = s.phase;
    syncLive(s);
    // Only when it changes, so Expert's word on a wrong guess or a hint
    // stays up between snapshots.
    const line = questionLine(s);
    if (line !== drawn.line) {
      drawn.line = line;
      view.setFeedback(line);
    }
    return;
  }

  // reveal
  const key = `${s.round}:${s.turn}`;
  if (drawn.revealed !== key) {
    drawn.revealed = key;
    drawn.phase = "reveal";
    drawn.live = false;
    const e = mine[s.turn];
    view.showResult(q, e ? e.pick : NONE, { say: revealLine(s, q, e), help: e });
  }
}

const lastFor = () => (role === "host" ? (room ? snapshotFor(0) : null) : lastSnap);


function myTurn(s) {
  if (s.format === "turns") return s.turn % s.players.length === s.you;
  return true;
}

// Whether this device can answer the Pokemon on screen now.
function canAnswer(s) {
  return (
    s &&
    s.phase === "question" &&
    drawn.shownAt !== null &&
    drawn.pending === null &&
    myTurn(s) &&
    !s.players[s.you].answered &&
    performance.now() - drawn.shownAt < turnLimitMs(s.plan.difficulty)
  );
}

function syncLive(s) {
  const live = Boolean(canAnswer(s));
  if (live === drawn.live) return;
  drawn.live = live;
  view.setInteractive(live);
  $("skipBtn").disabled = !live;
}

function questionLine(s) {
  const me = s.players[s.you];
  if (drawn.pending !== null || me.answered) {
    if (s.format === "duel") return "Answered. Waiting for the other player.";
    if (s.format === "turns") return "Answered.";
    return "Answered. Waiting for the others.";
  }
  if (s.format === "turns") {
    const active = s.players[s.turn % s.players.length];
    return myTurn(s) ? "Your Pokémon." : `${active.name}'s Pokémon.`;
  }
  if (drawn.shownAt !== null && performance.now() - drawn.shownAt >= turnLimitMs(s.plan.difficulty)) return "Out of time.";
  return "";
}

function revealLine(s, q, e) {
  const answer = pokemonName(q.answer);
  if (s.format === "duel" && s.winner >= 0) {
    return s.winner === s.you ? `You took it: ${answer}.` : `${s.players[s.winner].name} took it. It's ${answer}.`;
  }
  if (s.format === "turns" && !myTurn(s)) {
    const active = s.players[s.turn % s.players.length];
    return `${active.name} ${active.right ? "got it" : "missed it"}. It's ${answer}.`;
  }
  // The usual line for this player's own answer.
  return true;
}

function renderStrip(s) {
  const active = s.format === "turns" ? s.turn % s.players.length : -1;
  const html = s.players
    .map((p, i) => {
      const state =
        s.phase === "reveal" && p.right !== null ? (p.right ? "right" : "wrong") : s.phase === "question" && p.answered ? "answered" : "";
      const classes = [i === s.you ? "you" : "", i === active ? "active" : "", p.connected ? "" : "gone", state].filter(Boolean).join(" ");
      return `<li class="${classes}"><span class="mp-dot" aria-hidden="true"></span><span class="mp-name"></span><span class="mp-score">${p.score.toLocaleString("en")}</span></li>`;
    })
    .join("");
  const key = html + s.players.map((p) => p.name).join("|");
  if (key === drawn.strip) return;
  drawn.strip = key;
  const strip = $("mpStrip");
  strip.innerHTML = html;
  // Names come from other devices: text only, never markup.
  strip.querySelectorAll(".mp-name").forEach((el, i) => {
    const p = s.players[i];
    el.textContent = i === s.you ? `${p.name} (you)` : p.name;
  });
}

function onLocalPick(value) {
  const s = lastFor();
  if (!canAnswer(s)) return;
  const q = localGame().game.questions[s.turn];
  if (!game.guessIsFinal(drawn.tries, q, value)) return;
  const ms = performance.now() - drawn.shownAt;
  const { misses, hints } = drawn.tries;
  drawn.pending = value;
  drawn.live = false;
  view.setInteractive(false);
  $("skipBtn").disabled = true;
  view.markPending(value);
  view.setFeedback("Sent.");
  if (role === "host") applyAnswer(0, value, ms, { misses, hints });
  else guest?.send({ type: "answer", round: s.round, turn: s.turn, pick: value, ms: Math.round(ms), misses, hints });
}

function onLocalHint() {
  const s = lastFor();
  if (canAnswer(s)) game.takeHint(drawn.tries, localGame().game.questions[s.turn]);
}

function showOver(s, g) {
  drawn.resultRound = s.round;
  drawn.phase = "over";
  const entries = ownEntries(s, g);
  if (entries.length !== g.game.questions.length) return;
  const standings = s.players
    .map((p, i) => ({ name: p.name, score: p.score, you: i === s.you }))
    .sort((a, b) => b.score - a.score);
  const ticket = role === "host" ? room.ticket : g.ticket;
  const unranked =
    role === "host"
      ? room.unranked
      : s.unranked ?? g.unranked ?? (ticket ? null : "This device could not get a start ticket for the game, so it is not scored.");
  game.showResult({ seed: g.seed, game: g.game, entries, mode: s.format, ticket, unranked, standings }, { role });
}

function renderLobby(s) {
  game.showPanel("net");
  drawn.round = -1;
  drawn.resultRound = -1;
  $("lobbySummary").textContent = `${MODE_LABELS[s.format]}: ${game.describeSettings(s.plan)}.`;
  $("matchInfo").classList.toggle("hidden", !matchInfo);
  if (matchInfo) $("matchInfo").textContent = matchInfo.text;
  const list = $("lobbyPlayers");
  list.innerHTML = s.players.map(() => `<li><span class="mp-dot" aria-hidden="true"></span><span class="lobby-name"></span></li>`).join("");
  list.querySelectorAll("li").forEach((li, i) => {
    const p = s.players[i];
    li.classList.toggle("gone", !p.connected);
    li.querySelector(".lobby-name").textContent = `${p.name}${i === s.you ? " (you)" : ""}${i === 0 ? ", hosting" : ""}`;
    if (role === "host" && i > 0) {
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "chat-small lobby-kick";
      rm.textContent = "Remove";
      rm.setAttribute("aria-label", `Remove ${p.name} from the game`);
      rm.addEventListener("click", () => window.confirm(`Remove ${p.name}?`) && kickSeat(i));
      li.append(rm);
    }
  });
  const isHost = role === "host";
  const ready = s.players.filter((p) => p.connected).length;
  const enough = ready >= 2 && (s.format !== "duel" || ready === 2);
  $("lobbyStartBtn").classList.toggle("hidden", !isHost);
  $("lobbyStartBtn").disabled = !enough || s.phase === "starting";
  if (s.phase === "starting") setNetStatus("Starting the game.");
  else if (!isHost && guest?.status === "connected") setNetStatus(connectedText());
}

/* ======================================================================
   Online matches
   ====================================================================== */

let search = null; // MatchSearch while looking
let matchInfo = null; // { role, text, joinUntil } once matched
let matchRetry = null;

const pickedFormat = () => $("formatPick").querySelector('[aria-checked="true"]')?.dataset.format ?? "race";

// Head to head is for two, so there is nothing to pick.
function syncMatchPicker() {
  const duel = pickedFormat() === "duel";
  $("matchSize").classList.toggle("hidden", duel);
  $("matchNote").textContent = duel
    ? "Head to head matches are for two players."
    : "Pairs you with players who picked the same size. Online matches always use a fresh game.";
}

// Stops a search, and forgets a match; a host or guest already running stays.
function endMatch() {
  clearOnlineMatch();
  search?.cancel();
  search = null;
  matchInfo = null;
  clearTimeout(matchRetry);
  $("matchInfo").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
}

function findMatch() {
  if (game.soloActive()) return;
  const chosen = game.getSetup();
  if (!chosen) return;
  closeAll();
  role = null;
  endMatch();
  stopHostingState();
  const size = chosen.format === "duel" ? 2 : Number($("matchSize").value) || 2;
  const settings = {
    mode: MODE_LABELS[chosen.format],
    level: difficultyById(chosen.difficulty).label,
    types: describeTypes(chosen.types).slice(0, 40),
    pokemon: chosen.count,
  };
  const mine = new MatchSearch({ clientKey: clientKey(), size, code: generateCode(), name: getSettings().name ?? "", settings });
  search = mine;

  game.showPanel("net");
  $("netTitle").textContent = "Online match";
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("lobbyStartBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  $("matchInfo").classList.add("hidden");
  $("lobbyPlayers").innerHTML = "";
  $("netCancelLabel").textContent = "Cancel";
  $("lobbySummary").textContent = `Looking for ${size} players: ${MODE_LABELS[chosen.format]}, ${game.describeSettings(chosen)}.`;
  setNetStatus("Searching for players… 0:00");

  mine.addEventListener("status", ({ detail }) => {
    if (search !== mine) return;
    const others = detail.searching;
    setNetStatus(
      `Searching for players… ${formatWait(detail.waitedMs)}` +
        (others > 0 ? ` ${others} other${others === 1 ? " is" : "s are"} searching.` : "")
    );
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    setNetStatus(detail.message || MATCH_UNAVAILABLE, true);
    $("matchAgainBtn").classList.remove("hidden");
  });
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    onMatched(detail, chosen);
  });
  mine.start();
}

function stopHostingState() {
  if (role === "host") stopHosting();
}

function describeHostOptions(o) {
  const parts = [o.mode, o.level, o.types, o.pokemon !== undefined ? `${o.pokemon} Pokémon` : null].filter((x) => x !== undefined && x !== null && x !== "");
  return parts.length ? parts.join(", ") : "the host's options";
}

function onMatched(detail, chosen) {
  const names = detail.players.map((p) => cleanName(p.name));
  const text = `Online match found: ${names.join(", ")}. ${describeHostOptions(detail.settings)}.`;
  matchInfo = { role: detail.role, text, joinUntil: Date.now() + MATCH_JOIN_MS };
  // Remembered for this tab, so a reload can reopen it as a party.
  saveOnlineMatch({
    role: detail.role,
    code: detail.code,
    size: detail.size,
    players: names,
    settings: detail.settings,
    text,
    plan: detail.role === "host" ? { format: chosen.format, difficulty: chosen.difficulty, types: chosen.types, count: chosen.count } : null,
  });
  if (detail.role === "host") startHosting({ code: detail.code, size: detail.size });
  else join(detail.code);
  // The lobby paints from a snapshot; show the match now too.
  $("matchInfo").textContent = text;
  $("matchInfo").classList.remove("hidden");
}

// A host nobody reached: stop, and offer a new search.
function matchFailed(text) {
  clearOnlineMatch();
  if (role === "host") stopHosting();
  game.showPanel("net");
  $("hostView").classList.add("hidden");
  $("lobbyStartBtn").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("lobbyPlayers").innerHTML = "";
  $("matchAgainBtn").classList.remove("hidden");
  setNetStatus(text, true);
}

// After a reload: reopen the remembered online match as an ordinary party.
// So a reload hosts this code again, like a reopened online match.
function keepPartyForReload() {
  const base = loadOnlineMatch();
  if (base?.role === "host" && base.code === code) return;
  const { difficulty, types, count } = room.plan;
  saveOnlineMatch({ role: "host", code, size: MAX_PLAYERS[room.format], players: [], settings: {}, text: "", party: true, plan: { format: room.format, difficulty, types, count } });
}

// The host hosts the same code again; a guest rejoins it, retrying while the
// host (who may be reloading too) gets back to the broker. Never a new search.
function resumeOnlineMatch() {
  // A shared replay in the address never resumes a match.
  if (new URLSearchParams(location.search).has("watch")) return false;
  const m = loadOnlineMatch();
  if (!m) return false;
  if (m.role === "host") {
    startHosting(null, { code: m.code, plan: m.plan });
    const text = `Reopened your ${m.party ? "game" : "online match"}. Players can rejoin with code ${m.code}.`;
    // A party is not a matched game: no search to go back to.
    if (!m.party) matchInfo = { role: "host", text, joinUntil: 0 };
    $("matchInfo").textContent = text;
    $("matchInfo").classList.remove("hidden");
  } else {
    matchInfo = { role: "guest", text: m.text || "Online match.", joinUntil: Date.now() + MATCH_JOIN_MS };
    join(m.code);
    $("matchInfo").textContent = matchInfo.text;
    $("matchInfo").classList.remove("hidden");
  }
  return true;
}

/* ======================================================================
   Both: connection
   ====================================================================== */

function readCode(key) {
  const value = store.get(key);
  return isValidCode(value) ? normaliseCode(value) : null;
}

function closeAll() {
  clearTimeout(rejoinTimer);
  attempts++; // a relay fetch in flight finds itself stale
  fetchingRelay = false;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  host?.close();
  host = null;
  guest?.close();
  guest = null;
  room = null;
  lastSnap = null;
  guestGame = null;
  drawn.round = -1;
  drawn.resultRound = -1;
}

function setNetStatus(text, error = false) {
  const el = $("netStatus");
  el.textContent = text;
  el.classList.toggle("error", error);
}

// The line under the Pokemon during a game.
function renderBar(problem) {
  const bar = $("netBar");
  const playing = role && !$("play").classList.contains("hidden") && $("result").classList.contains("hidden");
  if (!playing) {
    bar.classList.add("hidden");
    return;
  }
  let tone = "busy";
  let text;
  if (role === "host") {
    const gone = room?.players.filter((p) => !p.connected).map((p) => p.name) ?? [];
    tone = gone.length ? "warn" : "ok";
    text = gone.length ? `${gone.join(", ")} disconnected. They can rejoin with ${code}.` : "Hosting";
  } else {
    const fresh = Date.now() - lastState < GUEST_STALE_MS;
    if (guest?.status === "connected" && fresh) {
      tone = "ok";
      text = viaRelay ? "Connected to the host via relay" : "Connected to the host";
    } else if (guest?.status === "connected") {
      tone = "warn";
      text = "The connection looks stale.";
    } else if (hostGoneAt) {
      text = "Host disconnected. Reconnecting.";
    } else if (fetchingRelay || guest?.status === "connecting" || guest?.status === "dropped") {
      text = "Reconnecting.";
    } else {
      tone = "error";
      text = "Disconnected from the host.";
    }
  }
  if (problem) {
    tone = "error";
    text = problem;
  }
  bar.dataset.tone = tone;
  $("netBarText").textContent = text;
  bar.classList.remove("hidden");
}

async function acquireWakeLock() {
  try {
    if (!wakeLock && "wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    }
  } catch {
    // Refused or unsupported: the screen may sleep, nothing else changes.
  }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function leave() {
  chatUi?.setActive(false);
  endMatch();
  if (role === "host") stopHosting();
  else if (role === "guest") leaveGuest();
  game.backToSetup();
}

const adapter = {
  active: () => role !== null,
  leave,
  again: () => {
    if (role !== "host" || !room) return;
    // A fresh seed for every game after the first, picked by the server.
    room.plan.seed = null;
    startGame();
  },
  skip: () => onLocalPick(SKIP),
  hint: onLocalHint,
};

export function initMultiplayer({ joinCode } = {}) {
  game.setMultiplayer(adapter);
  chatUi = initChat({ send: sendChat, kick: kickSeat });
  hydrateIcons($("chatRoot"));

  $("hostBtn").addEventListener("click", () => {
    if (game.soloActive()) return;
    endMatch();
    startHosting();
  });
  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    endMatch();
    join($("joinInput").value);
  });
  $("matchSize").innerHTML = Array.from({ length: MAX_PLAYERS.race - 1 }, (_, i) => `<option value="${i + 2}">${i + 2} players</option>`).join("");
  $("matchSize").value = "2";
  $("matchBtn").addEventListener("click", findMatch);
  $("matchAgainBtn").addEventListener("click", findMatch);
  $("formatPick").addEventListener("click", syncMatchPicker);
  syncMatchPicker();
  $("joinInput").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (c !== e.target.value) e.target.value = c;
  });
  $("copyLinkBtn").addEventListener("click", async () => {
    $("copyLinkLabel").textContent = (await copyText(joinLink(code))) ? "Copied" : "Copy failed";
  });
  $("newCodeBtn").addEventListener("click", () => {
    if (role !== "host") return;
    store.remove(HOST_CODE_KEY);
    clearBannedPidsStorage();
    room.players = room.players.slice(0, 1);
    reopenHost();
  });
  $("netRetryBtn").addEventListener("click", () => {
    endMatch();
    if (role === "guest" || code) join(code);
  });
  $("netCancelBtn").addEventListener("click", leave);
  $("lobbyStartBtn").addEventListener("click", startGame);

  // The steady beat, which doubles as the host's heartbeat.
  setInterval(() => role === "host" && broadcast(), SNAPSHOT_MS);
  setInterval(() => {
    chatUi?.setActive(role !== null);
    hostTick();
    if (role === "guest" && lastSnap && lastSnap.phase === "question") {
      // The timer bar between snapshots, and the end of this Pokemon's time.
      syncLive(lastSnap);
      const left = Math.max(0, lastSnap.left - (Date.now() - lastState));
      $("turnTimer").firstElementChild.style.width = `${Math.round((100 * left) / turnLimitMs(lastSnap.plan.difficulty))}%`;
    }
    if (role === "guest") {
      // A host that stopped sending snapshots is gone.
      if (guest?.status === "connected" && lastState && Date.now() - lastState > HOST_DEAD_MS) hostGone();
      renderBar();
    }
  }, TICK_MS);
  setInterval(() => role === "guest" && guest?.send({ type: "ping" }), PING_MS);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role) acquireWakeLock();
    // Back from the background with a channel that died meanwhile.
    if (role === "guest" && guest?.status === "dropped") join(code, { rejoin: true });
  });

  // Reloading or leaving: tell the guests, so they rejoin instead of freezing.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !host) return;
    if (room && (room.players.some((p) => p.link) || room.phase !== "lobby")) keepPartyForReload();
    else if (!room?.online && !room?.fixedCode) clearOnlineMatch();
    host.send({ type: "host-reload" });
  });

  // From a join link: a scanned QR code means "join this", so it joins.
  // Otherwise the last code is filled in, ready.
  const fromLink = normaliseCode(joinCode);
  if (isValidCode(fromLink)) {
    clearOnlineMatch();
    $("joinInput").value = fromLink;
    join(fromLink);
  } else if (resumeOnlineMatch()) {
    // Back in an online match after a reload.
  } else {
    const last = readCode(LAST_CODE_KEY);
    if (last) $("joinInput").value = last;
  }
  hydrateIcons($("net"));
}
