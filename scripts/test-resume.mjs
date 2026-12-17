#!/usr/bin/env node
// Tests what a tab remembers of an online match (main-site/js/resume.js):
// saved, read back, stale after 15 minutes, junk refused and cleared.
//
// Run: node scripts/test-resume.mjs

import { saveOnlineMatch, loadOnlineMatch, clearOnlineMatch, ONLINE_MATCH_KEY, RESUME_MAX_MS } from "../main-site/js/resume.js";
import { ALL_TYPES } from "../main-site/js/rules.js";

let failed = 0;
function check(what, ok, detail = "") {
  if (!ok) {
    failed++;
    console.error(`FAIL ${what}${detail ? `: ${detail}` : ""}`);
  }
}

const fake = () => {
  const m = new Map();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
};

const plan = { format: "race", difficulty: "N", types: ALL_TYPES, count: 5 };
const host = { role: "host", code: "BCDFGH", size: 3, players: ["A", "B", "C"], settings: { mode: "Race" }, text: "Online match found", plan };
const t0 = 1_000_000;

let st = fake();
check("nothing saved reads as null", loadOnlineMatch(t0, st) === null);

saveOnlineMatch(host, t0, st);
let m = loadOnlineMatch(t0 + 60_000, st);
check("host match comes back", m?.role === "host" && m.code === "BCDFGH" && m.size === 3 && m.plan.count === 5 && m.players.length === 3);
check("host plan has the options", m?.plan.format === "race" && m.plan.types === ALL_TYPES);

saveOnlineMatch({ role: "guest", code: "bcdfgh", size: 2, players: ["A"], settings: {}, text: "x", plan: null }, t0, st);
m = loadOnlineMatch(t0 + 1000, st);
check("guest match comes back, code upper case", m?.role === "guest" && m.code === "BCDFGH" && m.plan === null);

saveOnlineMatch({ ...host, players: [], settings: {}, text: "", party: true }, t0, st);
m = loadOnlineMatch(t0 + 1000, st);
check("party host record comes back flagged", m?.role === "host" && m.party === true && m.plan.count === 5);
check("online record is not a party", (saveOnlineMatch(host, t0, st), loadOnlineMatch(t0, st)?.party) === false);

check("fresh just under 15 minutes", loadOnlineMatch(t0 + RESUME_MAX_MS - 1, st) !== null);
check("stale after 15 minutes", loadOnlineMatch(t0 + RESUME_MAX_MS, st) === null);
check("stale match is cleared", st.getItem(ONLINE_MATCH_KEY) === null);

saveOnlineMatch(host, t0, st);
clearOnlineMatch(st);
check("clear removes it", loadOnlineMatch(t0, st) === null);

saveOnlineMatch({ ...host, code: "ABC" }, t0, st);
check("bad code refused", loadOnlineMatch(t0, st) === null);
saveOnlineMatch({ ...host, plan: { ...plan, count: 9999 } }, t0, st);
check("bad host plan refused", loadOnlineMatch(t0, st) === null);
saveOnlineMatch({ ...host, role: "boss" }, t0, st);
check("bad role refused", loadOnlineMatch(t0, st) === null);
saveOnlineMatch(host, t0, st);
check("time in the future refused", loadOnlineMatch(t0 - 5000, st) === null);
st.setItem(ONLINE_MATCH_KEY, "{nope");
check("junk refused and cleared", loadOnlineMatch(t0, st) === null && st.getItem(ONLINE_MATCH_KEY) === null);
check("no storage is fine", loadOnlineMatch(t0, null) === null);
saveOnlineMatch(host, t0, null);

if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("resume ok: saved, fresh, stale, junk and cleared.");
