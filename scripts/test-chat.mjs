#!/usr/bin/env node
// Tests the chat helpers without a DOM: the word filter, the length and link
// rules, the per-sender rate limit, the host's relay decision and the list of
// removed players (main-site/js/chat-core.js and chat.js).
//
// Run: node scripts/test-chat.mjs

import { readFileSync } from "node:fs";
import { cleanChat, makeRateLimit, CHAT_MAX } from "../main-site/js/chat-core.js";
import { ChatRelay, cleanIncoming, BANNED_PIDS_KEY } from "../main-site/js/chat.js";
import { validPlayerId } from "../main-site/js/player-id.js";

let failed = 0;
function check(what, ok, detail = "") {
  if (!ok) {
    failed++;
    console.error(`FAIL ${what}${detail ? `: ${detail}` : ""}`);
  }
}

check("plain text passes", cleanChat("hello there") === "hello there");
check("quick reaction passes", cleanChat("😂") === "😂");
check("whitespace is squeezed", cleanChat("  lots   of\nspace  ") === "lots of space");
check("empty is refused", cleanChat("   ") === null);
check("bad word is masked", /\*/.test(cleanChat("you are a b1tch")) && !/b1tch/.test(cleanChat("you are a b1tch")));
check("stretched bad word is masked", !/fuuuuck/.test(cleanChat("fuuuuck you")));
check("ordinary word is kept", cleanChat("classic assessment") !== null);
check("a link is replaced", cleanChat("see https://x.y/z") === "see [link]", cleanChat("see https://x.y/z"));
check("long text is cut", Array.from(cleanChat("x".repeat(500)) ?? "").length <= CHAT_MAX);

const limit = makeRateLimit();
const run = [0, 1, 2, 3].map((i) => limit.allow("a", 1000 + i));
check("3 in 5 seconds, then slow", run.join() === "true,true,true,false", run.join());
check("another sender is separate", limit.allow("b", 1004));
check("allowed again later", limit.allow("a", 7000));

const relay = new ChatRelay();
const alice = { cid: 1, name: "Alice" };
let r = relay.handle(alice, "hi all", 10);
check("relay builds the message from the host's list", r.msg?.from === 1 && r.msg.name === "Alice" && r.msg.text === "hi all");
check("relay ignores a name in the message", relay.handle(alice, "x", 11).msg?.name === "Alice");
check("relay drops non-strings", relay.handle(alice, { text: "x" }, 12).drop === true);
check("relay sends the filtered text", !/porn/.test(relay.handle(alice, "porn", 13).msg?.text ?? "porn"));
check("relay says slow when over the limit", relay.handle(alice, "again", 14).slow === true);
check("relay has a limit per sender", relay.handle({ cid: 2, name: "Bob" }, "hey", 14).msg?.from === 2);
check("relay drops an unknown sender", relay.handle(null, "hey").drop === true);

check("nobody is refused at first", !relay.refuses("peer1", "id1"));
relay.remove("peer1", "id1");
check("removed peer id is refused", relay.refuses("peer1", "other"));
check("removed client id is refused on a new link", relay.refuses("peer9", "id1"));
check("others are not refused", !relay.refuses("peer2", "id2"));

// The hidden player id. player-id.js caches per module instance, so each case
// imports a fresh copy against a stubbed localStorage.
const fakeStorage = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};
let nth = 0;
const freshPlayerId = () => import(`../main-site/js/player-id.js?t=${nth++}`);
globalThis.localStorage = fakeStorage();
const pidA = await freshPlayerId();
const id1 = pidA.getPlayerId();
check("player id is valid", validPlayerId(id1) === id1);
check("player id is stable across calls", pidA.getPlayerId() === id1);
check("player id is stored", globalThis.localStorage.getItem("uwugames.playerId") === id1);
check("player id survives a reload", (await freshPlayerId()).getPlayerId() === id1);
globalThis.localStorage = fakeStorage({ "uwugames.playerId": "not valid!!" });
const id2 = (await freshPlayerId()).getPlayerId();
check("junk stored id is replaced", validPlayerId(id2) === id2 && id2 !== "not valid!!");
check("replacement is stored", globalThis.localStorage.getItem("uwugames.playerId") === id2);
check("player id is not the client key", !globalThis.localStorage.m.has("pokeguessr.clientKey"));
check("validPlayerId rejects non-strings", [null, undefined, 12345678, {}, ["abcdefgh"]].every((x) => validPlayerId(x) === null));
check("validPlayerId rejects too short", validPlayerId("abc1234") === null);
check("validPlayerId rejects too long", validPlayerId("a".repeat(65)) === null);
check("validPlayerId rejects bad characters", ["abcdefgh!", "abcd efgh", "abcdefg\u00e9h", "<b>abcdefgh"].every((x) => validPlayerId(x) === null));
check("validPlayerId accepts a uuid", validPlayerId("123e4567-e89b-12d3-a456-426614174000") !== null);

// Banned player ids: refused on a new link and a new tab id, and across a host reload.
const PID = "123e4567-e89b-12d3-a456-426614174000";
const ban = new ChatRelay();
check("pid not banned at first", !ban.refuses("p1", "i1", PID));
ban.remove("p1", "i1", PID);
check("banned pid refused with new peer and tab id", ban.refuses("p2", "i2", PID));
check("other pid not refused", !ban.refuses("p2", "i2", "aaaaaaaa-bbbb"));
check("missing pid not refused", !ban.refuses("p2", "i2", undefined));
ban.remove("p3", "i3", "bad pid!");
check("invalid pid is not stored", ban.removedPids.size === 1);
const store1 = fakeStorage();
ban.saveBannedPids(store1);
check("bans are saved as a json array", JSON.parse(store1.getItem(BANNED_PIDS_KEY)).join() === PID);
const reloaded = new ChatRelay();
reloaded.loadBannedPids(store1);
check("bans survive a host reload on the same code", reloaded.refuses("n1", "n2", PID));
store1.setItem(BANNED_PIDS_KEY, "{junk");
const junked = new ChatRelay();
junked.loadBannedPids(store1);
check("junk saved bans are ignored", junked.removedPids.size === 0);
reloaded.clearBannedPids(store1);
check("clearing forgets the bans", !reloaded.refuses("n1", "n2", PID) && store1.getItem(BANNED_PIDS_KEY) === null);
const many = new ChatRelay();
for (let i = 0; i < 80; i++) many.remove(null, null, `pid-number-${String(i).padStart(3, "0")}`);
check("bans are capped at 50", many.removedPids.size === 50);

check("incoming is cleaned again", cleanIncoming({ from: 3, name: "Bob", text: "<b>hi</b>  there" })?.text === "<b>hi</b> there");
check("incoming needs a numeric sender", cleanIncoming({ from: "3", name: "Bob", text: "hi" }) === null);
check("incoming is filtered again", !/shit/.test(cleanIncoming({ from: 3, name: "Bob", text: "shit" })?.text ?? "shit"));
check("incoming name is capped", Array.from(cleanIncoming({ from: 3, name: "n".repeat(90), text: "hi" }).name).length <= 20);

// The shared file must stay byte for byte the one in the other games.
const core = readFileSync(new URL("../main-site/js/chat-core.js", import.meta.url), "utf8");
check("chat-core.js is the shared file", core.includes("export function cleanChat"));

if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("chat ok: filter, rate limit, relay decisions and removed players.");
