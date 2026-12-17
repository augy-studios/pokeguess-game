// What a tab remembers about an online match, so a reload can reopen it as an
// ordinary party: the host hosts the same code again and the guests rejoin it.
//
// Per tab (sessionStorage), gone after 15 minutes, and cleared whenever the
// player leaves, cancels, is removed or the match fails. No DOM here, so
// scripts/test-resume.mjs can run it.

import { isValidCode, normaliseCode } from "./net.js";
import { MP_MODES, difficultyById, isTypeMask, maxCount } from "./rules.js";

export const ONLINE_MATCH_KEY = "pokeguessr.onlineMatch";
export const RESUME_MAX_MS = 15 * 60 * 1000;

function tabStorage() {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

// `m` is { role, code, size, players: [names], settings, text, plan, party } where
// plan ({ format, difficulty, types, count }) is the host's own game options.
export function saveOnlineMatch(m, now = Date.now(), storage = tabStorage()) {
  try {
    storage?.setItem(ONLINE_MATCH_KEY, JSON.stringify({ ...m, at: now }));
  } catch {
    // Storage refused: a reload simply does not resume.
  }
}

export function clearOnlineMatch(storage = tabStorage()) {
  try {
    storage?.removeItem(ONLINE_MATCH_KEY);
  } catch {
    // Nothing to clear.
  }
}

const validPlan = (p) =>
  p &&
  typeof p === "object" &&
  MP_MODES.includes(p.format) &&
  difficultyById(p.difficulty) !== null &&
  isTypeMask(p.types) &&
  Number.isInteger(p.count) &&
  p.count >= 1 &&
  p.count <= maxCount(p.types);

// The saved match if it is fresh and sound, otherwise null (and cleared).
export function loadOnlineMatch(now = Date.now(), storage = tabStorage()) {
  let m = null;
  try {
    m = JSON.parse(storage?.getItem(ONLINE_MATCH_KEY) ?? "null");
  } catch {
    m = null;
  }
  const ok =
    m &&
    typeof m === "object" &&
    (m.role === "host" || m.role === "guest") &&
    isValidCode(m.code) &&
    Number.isFinite(m.at) &&
    now - m.at >= 0 &&
    now - m.at < RESUME_MAX_MS &&
    (m.role === "guest" || validPlan(m.plan));
  if (!ok) {
    if (m !== null || storage?.getItem(ONLINE_MATCH_KEY)) clearOnlineMatch(storage);
    return null;
  }
  return {
    role: m.role,
    code: normaliseCode(m.code),
    size: Number.isInteger(m.size) ? m.size : 2,
    players: Array.isArray(m.players) ? m.players.slice(0, 16).map((n) => String(n).slice(0, 40)) : [],
    settings: m.settings && typeof m.settings === "object" && !Array.isArray(m.settings) ? m.settings : {},
    party: m.party === true,
    text: typeof m.text === "string" ? m.text.slice(0, 300) : "",
    plan: m.role === "host" ? { format: m.plan.format, difficulty: m.plan.difficulty, types: m.plan.types, count: m.plan.count } : null,
    at: m.at,
  };
}
