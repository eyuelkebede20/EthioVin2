/**
 * Single source of truth for "which browser origins may talk to this API".
 *
 * Used by BOTH the CORS middleware (index.ts) and better-auth's
 * `trustedOrigins` (auth.ts) — if those two lists ever drift, a browser ends up
 * allowed to send a request but blocked from reading the response (or vice
 * versa), which is exactly the class of bug that is invisible locally.
 *
 * FRONTEND_URL is a comma-separated list. Two normalisations matter in prod:
 *
 *  1. Trailing slashes are stripped, so "https://site.com/" matches the
 *     browser's Origin header "https://site.com" (which never has a slash).
 *  2. "www." is treated as interchangeable with the apex host. cPanel serves the
 *     SPA on BOTH ethiovin.senaycreatives.com and www.ethiovin.senaycreatives.com,
 *     so without this a visitor who lands on the www host gets every auth call
 *     CORS-blocked — sign-in just says "Network error". Same registrable site,
 *     so trusting both is not a widening of the boundary.
 */

const parseOrigins = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);

/** "https://www.site.com" -> "https://site.com" (already-bare origins pass through). */
const stripWww = (origin: string): string => origin.replace(/^(https?:\/\/)www\./i, "$1");

export const allowedOrigins: string[] = parseOrigins(process.env.FRONTEND_URL);

// Fail fast at boot rather than silently rejecting every browser request.
if (allowedOrigins.length === 0) {
  throw new Error("FRONTEND_URL environment variable is required");
}

// Every allowed origin plus its www/apex twin, used for O(1) membership checks.
const allowedKeys = new Set(allowedOrigins.flatMap((o) => [o, stripWww(o)]));

/**
 * True when a request's Origin header is acceptable. A missing Origin (curl,
 * server-to-server, same-origin navigation) is always allowed — only browsers
 * send Origin, and they are the only thing CORS constrains.
 */
export const isAllowedOrigin = (origin: string | undefined): boolean => {
  if (!origin) return true;
  const normalized = origin.replace(/\/+$/, "");
  return allowedKeys.has(normalized) || allowedKeys.has(stripWww(normalized));
};

/** The list handed to better-auth, expanded to include each www/apex twin. */
export const trustedOrigins: string[] = Array.from(allowedKeys);
