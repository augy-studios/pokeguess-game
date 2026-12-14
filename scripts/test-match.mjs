#!/usr/bin/env node
// Tests POST /api/match's input checks (main-site/api/match.js) with a stub
// database: sizes, codes, tickets, names, settings, and skill.
//
// Run: node scripts/test-match.mjs

process.env.SUPABASE_URL = "http://stub.invalid";
process.env.SUPABASE_SERVICE_KEY = "stub";

const calls = [];
globalThis.fetch = async (url, init) => {
  const name = String(url).split("/rpc/")[1];
  const args = JSON.parse(init.body);
  calls.push({ name, args });
  const body = name === "pokeguess_match_skill" ? 0.75 : { status: "waiting" };
  return new Response(JSON.stringify(body), { status: 200 });
};

const handler = (await import("../main-site/api/match.js")).default;

let failed = 0;
function check(what, ok, detail = "") {
  if (!ok) {
    failed++;
    console.error(`FAIL ${what}${detail ? `: ${detail}` : ""}`);
  }
}
console.error = () => {};

async function post(body) {
  let out = { status: 0, json: null };
  const res = {
    setHeader() {},
    headersSent: false,
    status(s) { out.status = s; return this; },
    json(j) { out.json = j; this.headersSent = true; },
  };
  await handler({ method: "POST", body, headers: {}, socket: {} }, res);
  return out;
}

const key = "k".repeat(20);
const base = { action: "poll", client_key: key, size: 2, code: "abcd23", name: " Ash <b> ", settings: { mode: "Race", pokemon: 10, "bad key": 1, x: {} } };

calls.length = 0;
let r = await post(base);
check("valid poll ok", r.status === 200 && r.json.status === "waiting");
const poll = calls.find((c) => c.name === "uwugames_match_poll");
check("app", poll?.args.p_app === "pokeguess");
check("code upper-cased", poll?.args.p_code === "ABCD23");
check("name cleaned", poll?.args.p_name === "Ash b", poll?.args.p_name);
check("settings cleaned", JSON.stringify(poll?.args.p_settings) === '{"mode":"Race","pokemon":10}');
check("skill from server", poll?.args.p_skill === 0.75);

check("size 8 ok", (await post({ ...base, size: 8 })).status === 200);
check("size 9 refused", (await post({ ...base, size: 9 })).json?.error === "bad_size");
check("size 1 refused", (await post({ ...base, size: 1 })).json?.error === "bad_size");
check("bad code refused", (await post({ ...base, code: "a!" })).json?.error === "bad_code");
check("bad ticket refused", (await post({ ...base, ticket: "nope" })).json?.error === "bad_ticket");
check("bad key refused", (await post({ ...base, client_key: "short" })).json?.error === "bad_client_key");
check("bad action refused", (await post({ ...base, action: "x" })).json?.error === "bad_action");

calls.length = 0;
await post({ ...base, ticket: "123e4567-e89b-12d3-a456-426614174000" });
check("no skill lookup with a ticket", !calls.some((c) => c.name === "pokeguess_match_skill"));
r = await post({ action: "cancel", client_key: key, ticket: "123e4567-e89b-12d3-a456-426614174000" });
check("cancel ok", r.json?.status === "cancelled" && calls.at(-1).name === "uwugames_match_cancel");

if (failed) process.exit(1);
console.log("match ok: sizes, codes, tickets, names, settings and skill.");
