// A browser's skill for online matches: its percentile (0..1, 1 = best) on
// this game's leaderboard, from its own ranked games only (linked through
// the start tickets it was given, never by name). Null when it has none, or
// when the function in migrations/003 is not applied yet.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("pokeguess_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? null : Math.min(1, Math.max(0, n));
  } catch {
    return null;
  }
}
