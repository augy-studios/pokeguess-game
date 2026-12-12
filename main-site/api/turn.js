// Short-lived Cloudflare TURN credentials for the guest's relay attempt,
// per docs/CFTURN-p2p-spec.md. Answers only pages on this same site (plus
// any origins in TURN_ALLOWED_ORIGINS). The per-IP rate limit is a Vercel
// Firewall rule on /api/turn, not code here. Without CF_TURN_KEY_ID and
// CF_TURN_API_TOKEN, or with TURN_DISABLED set, it answers 503 and the app
// stays STUN-only.

const TTL_SECONDS = 4 * 60 * 60; // longer than the longest session
const CF_URL = (id) =>
  `https://rtc.live.cloudflare.com/v1/turn/keys/${id}/credentials/generate-ice-servers`;

function extraOrigins() {
  return (process.env.TURN_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Same site always; extra origins only if listed.
function checkOrigin(req) {
  const origin = req.headers.origin || "";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  let originHost = "";
  try { originHost = new URL(origin).host; } catch {}
  if (host && originHost === host) return { ok: true, cross: false, origin };
  if (extraOrigins().includes(origin)) return { ok: true, cross: true, origin };
  return { ok: false };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");

  const check = checkOrigin(req);
  if (!check.ok) return res.status(403).json({ error: "forbidden" });

  // CORS only for listed extra origins
  if (check.cross) {
    res.setHeader("Access-Control-Allow-Origin", check.origin);
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Max-Age", "86400");
      return res.status(204).end();
    }
  }
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const { CF_TURN_KEY_ID, CF_TURN_API_TOKEN, TURN_DISABLED } = process.env;
  if (TURN_DISABLED || !CF_TURN_KEY_ID || !CF_TURN_API_TOKEN) {
    return res.status(503).json({ error: "unavailable" });
  }

  try {
    const r = await fetch(CF_URL(CF_TURN_KEY_ID), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CF_TURN_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl: TTL_SECONDS }),
    });
    if (!r.ok) return res.status(502).json({ error: "upstream" });

    const data = await r.json();
    const iceServers = Array.isArray(data.iceServers) ? data.iceServers : [];
    return res.status(200).json({ iceServers, ttl: TTL_SECONDS });
  } catch {
    return res.status(502).json({ error: "upstream" });
  }
}
