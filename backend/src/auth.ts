import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin } from "better-auth/plugins";
import { db } from "./db/index.ts";
import * as schema from "./db/schema.ts";
import { trustedOrigins } from "./utils/origins.ts";
import "dotenv/config";

export const auth = betterAuth({
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
    },
  }),
  baseURL: process.env.BETTER_AUTH_URL,
  trustedOrigins,
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
  },
  // Keep this — it's what surfaces req.user.role.
  user: {
    additionalFields: {
      role: { type: "string", input: false },
    },
  },
  // No adminRoles — your requireRole middleware handles authorization.
  plugins: [admin()],

  /**
   * better-auth ships rate limiting that is **production-only** and applies
   * 3 requests / 10s to every /sign-in* and /sign-up* path. Untouched, that
   * means local dev is wide open while the hosted app 429s real users after
   * three attempts (and, if the client IP can't be resolved, after three
   * attempts made by ANYONE — a site-wide login lockout).
   *
   * Keep the limiter on in every env so local matches prod, but give it a
   * budget a human can't trip while still blunting scripted abuse. The hard
   * brute-force cap stays in index.ts (authLimiter, per 15 minutes).
   */
  rateLimit: {
    enabled: true,
    window: 60,
    max: 60,
    customRules: {
      "/sign-in/email": { window: 60, max: 10 },
      "/sign-up/email": { window: 60, max: 10 },
    },
  },

  advanced: {
    /**
     * Client IP is only used for rate-limit bucketing. Behind cPanel/LiteSpeed
     * the real client arrives in X-Forwarded-For; the extra headers are
     * fallbacks. Without a resolvable IP, better-auth collapses every visitor
     * into one shared "no-trusted-ip" bucket — i.e. one person's retries lock
     * out everyone. Listing fallbacks makes that practically impossible.
     */
    ipAddress: {
      ipAddressHeaders: ["x-forwarded-for", "x-real-ip", "cf-connecting-ip"],
    },
    /**
     * ethiovin.* (SPA) and ethiovinapi.* (API) are the SAME SITE, different
     * origins, so SameSite=Lax is correct and the session cookie round-trips.
     * Secure in prod (the API is HTTPS-only); relaxed in dev for plain http.
     */
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
    },
  },

  /**
   * toNodeHandler(auth) bypasses our Express errorHandler, so any failure inside
   * better-auth (bad DB connection, schema drift, unexpected throw) used to
   * vanish — the browser got a bare 500 with an empty body and cPanel's stderr
   * was the only trace. Log it with a timestamp so the host's error log is
   * actually usable.
   */
  onAPIError: {
    onError: (error: unknown) => {
      console.error(`[${new Date().toISOString()}] [better-auth]`, error);
    },
  },
});
