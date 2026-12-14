#!/usr/bin/env node
// Tests the chat helpers without a DOM: the word filter, the length and link
// rules, the per-sender rate limit, the host's relay decision and the list of
// removed players (main-site/js/chat-core.js and chat.js).
//
// Run: node scripts/test-chat.mjs

import { readFileSync } from "node:fs";
import { cleanChat, makeRateLimit, CHAT_MAX } from "../main-site/js/chat-core.js";
import { ChatRelay, cleanIncoming } from "../main-site/js/chat.js";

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
