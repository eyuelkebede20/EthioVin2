import express from "express";
import type { Request, Response, NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import vinRoutes from "./routes/vinRoutes.ts";
import adminRoutes from "./routes/adminRoutes.ts";
import decodeRoutes from "./routes/decodeRoutes.ts";
import garageRoutes from "./routes/garageRoutes.ts";
import insuranceRoutes from "./routes/insuranceRoutes.ts";
import paymentRoutes from "./routes/paymentRoutes.ts";
import publicRoutes from "./routes/publicRoutes.ts";
import devPortalRoutes from "./routes/devPortalRoutes.ts";
import { chapaWebhook } from "./controllers/billingController.ts";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./auth.ts";
import { attachUser, requireRole, requireOrg } from "./middleware/authMiddleware.ts";
import { errorHandler, notFound } from "./middleware/errorHandler.ts";
import { allowedOrigins, isAllowedOrigin } from "./utils/origins.ts";
import "dotenv/config";

// Allowed CORS origins come from FRONTEND_URL (comma-separated for multiple) and
// live in utils/origins.ts so better-auth's trustedOrigins can't drift from CORS.
// That module throws at boot if FRONTEND_URL is empty.

const app = express();

// Don't advertise the framework/version to clients.
app.disable("x-powered-by");

// Behind cPanel/LiteSpeed (and most hosts) requests arrive via a reverse proxy
// that sets X-Forwarded-For. Trust one proxy hop so req.ip is the real client IP
// — without this, express-rate-limit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
app.set("trust proxy", 1);

// Security headers (HSTS, X-Content-Type-Options, frameguard, referrer policy, …).
// This is a JSON API consumed by a SEPARATE frontend origin: CSP only governs HTML
// documents (we serve none) and helmet's default Cross-Origin-Resource-Policy of
// "same-origin" would needlessly complicate cross-origin use, so both are relaxed
// while every other hardening header is kept.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

// CORS preflight, answered explicitly BEFORE cors()/the limiters.
//
// Two hosted-only bugs came from letting cors() handle OPTIONS:
//   1. An origin we don't allow (e.g. the www host) fell through to the 404
//      handler with no CORS headers, so the browser reported the preflight as
//      "404" instead of a clean block.
//   2. That failed preflight still consumed an authLimiter slot (the limiter is
//      mounted by path, and OPTIONS matches the path), so a few page loads from
//      an untrusted host could lock sign-in out for everyone on that IP.
// Answering here fixes both: allowed origins get the full preflight, unknown
// origins get a bare 204 and nothing else, and no limiter is ever consulted.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.method !== "OPTIONS") return next();
  // Vary is set in every case: the 204 differs per origin, so a shared cache
  // must never replay one origin's preflight answer to another.
  res.setHeader("Vary", "Origin");
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin.replace(/\/+$/, ""));
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  return res.status(204).end();
});

app.use(
  cors({
    origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    // Identity must come from the better-auth session cookie, never a client
    // header — so x-user-id is deliberately NOT allowed.
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

// Liveness/readiness probe for the host + CI. Public and un-throttled so a
// monitor can hit it freely; reveals nothing beyond "the process is up".
app.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok" });
});

// better-auth's rate limiter reads the client IP straight from the request
// headers, not from Express. Behind a proxy that doesn't forward
// X-Forwarded-For it therefore can't identify anyone and falls back to ONE
// shared bucket for every visitor ("no-trusted-ip") — so a handful of attempts
// by any single person would 429 the entire site. Express has already resolved
// req.ip correctly via `trust proxy`, so pass that value along when the proxy
// gave us no header of its own. (An existing X-Forwarded-For is left untouched.)
app.use((req: Request, _res: Response, next: NextFunction) => {
  if (!req.headers["x-forwarded-for"] && req.ip) {
    req.headers["x-forwarded-for"] = req.ip;
  }
  next();
});

// Throttle credential endpoints to blunt brute-force / credential-stuffing.
// Scoped to sign-in/sign-up so it doesn't throttle session polling (get-session).
//
// `skipSuccessfulRequests` means only FAILED attempts count against the budget:
// a household/garage/carrier-NAT sharing one public IP can no longer lock
// itself out just by signing in normally, while password guessing is still
// capped. The response body uses better-auth's `{ message }` shape so the
// SPA's error banner actually shows it.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  skipSuccessfulRequests: true,
  message: { message: "Too many sign-in attempts. Please wait a few minutes and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use(["/api/auth/sign-in", "/api/auth/sign-up"], authLimiter);

// better-auth must see the raw body, so it runs before express.json().
// Match the mount exactly or as a path prefix — a bare startsWith("/api/auth")
// would also capture unrelated paths like "/api/auth-status".
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.url === "/api/auth" || req.url.startsWith("/api/auth/")) {
    return toNodeHandler(auth)(req, res);
  }
  next();
});

// Chapa webhook: the signature is an HMAC over the RAW payload, so this ONE route
// is registered BEFORE express.json() with a raw-body parser (same family as the
// better-auth handler above). It is unauthenticated (signature-verified) and lives
// outside the session-gated dev router by design.
app.post("/api/v1/dev/billing/webhook", express.raw({ type: "*/*" }), chapaWebhook);

app.use(express.json({ limit: "100kb" }));

// Public keyed API (/v1). Mounted BEFORE attachUser: /v1 uses API keys, never
// sessions — so it does no session work and the two identity channels stay
// disjoint. It carries its OWN limiters + notFound/error envelope internally.
app.use("/v1", publicRoutes);

// Resolve the session once and hang the user on req.user for everyone downstream.
app.use(attachUser);

// Rate limiting for app endpoints (incl. the paid Gemini/Serper ones).
const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 100, standardHeaders: true, legacyHeaders: false });

app.use("/api/v1/vin", apiLimiter, vinRoutes);

// Developer portal (session-authed, per-route). The Chapa webhook is NOT here — it's
// registered above, before the JSON parser.
app.use("/api/v1/dev", apiLimiter, devPortalRoutes);

// Public decode funnel: GET /api/v1/decode/:vin is intentionally un-authed (free
// tier). attachUser still ran, so a logged-in premium user's /full sub-route can
// resolve their tier. Rate-limited like the rest of the app surface.
app.use("/api/v1/decode", apiLimiter, decodeRoutes);

// Garage management — gated to garage-org members; every handler scopes by req.org.id.
app.use("/api/v1/garage", apiLimiter, requireOrg("garage"), garageRoutes);

// Insurance reciprocal exchange — gated to insurer-org members (+ an active
// data-sharing agreement, enforced per-handler). Minimized intake, insurer-view egress.
app.use("/api/v1/insurance", apiLimiter, requireOrg("insurer"), insuranceRoutes);

// Payments — /init + /me require auth; /webhook is public (provider callback,
// signature-gated and idempotent). Per-route guards, no router-wide auth.
app.use("/api/v1/payments", apiLimiter, paymentRoutes);

// Admin router is role-gated. requireRole already rejects unauthenticated users,
// so it's used alone (not stacked with requireAuth).
app.use("/api/v1/admin", requireRole("super_admin", "garage_admin"), adminRoutes);

// 404 + central error handler (must be last).
app.use(notFound);
app.use(errorHandler);

// Timestamp last-resort crash logs so the host's stderr/error log shows exactly
// WHEN the process died. NOTE: a module-resolution crash (ERR_MODULE_NOT_FOUND)
// happens during import BEFORE this file executes, so it cannot be timestamped
// here — run the bundled dist/index.js (self-contained) to avoid those entirely.
process.on("uncaughtException", (err) => {
  console.error(`[${new Date().toISOString()}] [uncaughtException]`, err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error(`[${new Date().toISOString()}] [unhandledRejection]`, reason);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[${new Date().toISOString()}] Server running on port ${PORT} (allowed origins: ${allowedOrigins.join(", ")})`);
});
