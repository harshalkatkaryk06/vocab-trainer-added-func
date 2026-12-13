# VocabTrainer codebase audit

**Review date:** 2026-12-13  
**Scope:** Current backend, frontend, package manifests and lockfiles, tests, and project documentation.  
**Status:** Audit and low-risk cleanup complete. Payment, authentication, environment-secret, and dependency-upgrade risks are documented for a separately reviewed change.

## Architecture verified

- The frontend is React 19 with Vite, Tailwind, React Router, React Query, and a shared Axios client. `App.jsx` owns routes; `AuthContext.jsx` owns session state. Google OAuth is provided at the app entry point.
- The backend is Express 5 with Mongoose and MongoDB. Routes apply authentication, role checks, and Zod request validation before controllers. There is no PostgreSQL driver, connection, schema, or query code in this repository.
- Vocabulary and quiz generation call OpenAI. Subscription, payment, cancellation, and refund records use MongoDB models; Razorpay order/payment operations and signed webhooks live in the payment controller. Admin and alert routes use role middleware and retain audit/security event models.
- The backend serves `frontend/auth-client/dist`. The frontend must be built before deployment; the backend package has no build script.

## Phase A — findings

### High priority

| Priority | Location | Finding and evidence | Recommended action | Benefit and change risk |
|---|---|---|---|---|
| High | `backend/src/controllers/paymentController.js`, `verifyPayment` | The lookup uses `razorpayOrderId` without the authenticated user ID. The `paid` early return happens before signature validation and returns the transaction document. A signed-in user who knows another order ID can retrieve its payment record. | Bind the lookup to the requesting user and define a minimal idempotent response; add authorization tests before changing this financial endpoint. | Closes a payment-record ownership gap. Changes affect payment verification and require focused regression tests. |
| High | `backend/src/app.js`; `backend/src/controllers/paymentController.js`, `razorpayWebhook` | `express.json()` parses the body without preserving raw bytes; webhook verification hashes `JSON.stringify(req.body)`. Razorpay signs the original request bytes, so whitespace or serialization differences can reject a valid webhook. | Verify the provider signature against the original raw request body and test captured/failed/refund events with signed fixtures. | Restores reliable webhook verification without weakening signatures. Middleware ordering and webhook idempotency make this payment-sensitive. |
| High | `backend/package-lock.json`; `frontend/auth-client/package-lock.json` | `npm audit` reported 9 backend advisories (3 critical, 3 high, 3 moderate) and 17 frontend advisories (1 critical, 11 high, 5 moderate). Findings include MongoDB driver/proxy address, Axios, React Router, Vite, and Zod. `npm audit fix --dry-run` proposed dozens of transitive updates; no versions were changed. | Review and apply targeted security updates in a separate change, prioritizing patched versions within existing ranges and validating database, auth, build, and payment flows. | Reduces known dependency exposure. Lockfile updates can change database, auth, and request behavior; avoid a blind bulk update. |

### Medium / low priority

| Priority | Location | Finding and evidence | Recommended action | Benefit and change risk |
|---|---|---|---|---|
| Medium | `backend/src/utils/asyncHandler.js`; controller modules | Controllers wrap async handlers with a promise-to-`next` wrapper, while the installed Express 5 runtime forwards rejected handler promises automatically. | Consider removing the wrapper in small groups after route-level error tests; preserve the custom global error response. | Removes a redundant layer. Broad changes include payment/auth controllers and can alter error behavior if any handler does not return its promise. |
| Medium | `backend/src/controllers/paymentController.js` (846 lines), `subscriptionController.js` (626), `authController.js` (522) | These controllers contain multiple closely related workflows and are difficult to review as single units. Payment logic includes atomic claims, webhook handling, refunds, and audit events. | Split only when a focused behavior change or tests justify it; keep ownership and idempotency explicit. | Improves reviewability. Untargeted extraction could break financial state transitions or API contracts. |
| Medium | Frontend and backend test setup | The frontend has build/lint scripts but no automated test script. The backend has no test/lint scripts; the refund calculation is a standalone check. Email scripts send real messages, and no automated OAuth, MongoDB, Razorpay, or webhook integration suite is present. | Add isolated tests around authorization and payment transitions before modifying those paths; make live email checks opt-in and clearly separated from unit tests. | Enables safe regression work. External workflows were not verified in this review. |
| Medium | `frontend/auth-client/src/App.jsx`; production build | All page modules are imported eagerly; Vite reports a 547.60 kB minified JS chunk, over its 500 kB warning threshold. | Consider lazy-loading admin pages if startup performance is a measured concern. | Reduces initial transfer for users who do not visit admin pages. Route loading behavior needs a UI smoke check. |
| Low | `PROJECT_AUDIT.md`, `SECURITY_AUDIT.md`, `IMPLEMENTATION_ROADMAP.md`, `REFUND_SUMMARY.md` | Older notes describe removed or changed implementations, including obsolete auth/validation observations and a stale local repository path. | Treat these as historical records; current source and this audit are authoritative. | Prevents future work from following superseded findings. Historical context remains available. |
| Low | `backend/src/app.js` | Helmet content security policy is explicitly disabled to avoid a Google script/CSP conflict. Other headers and API rate limits remain configured. | Revisit a restrictive CSP with Google OAuth and production asset tests before enabling it. | Adds defense in depth. A misconfigured policy can break OAuth or frontend assets. |

The local `backend/.env` is ignored and is not tracked in the Git index. The earlier `SECURITY_AUDIT.md` claim that it was committed is stale. This review did not inspect or reproduce its values.

### Database review

Only MongoDB/Mongoose is implemented. No PostgreSQL package or connection path exists, so no dual-database synchronization was found. Existing schemas and indexes support current user, subscription, payment, refund, audit, alert, and quiz records. No schema, index, or data migration was made; index changes require production query and data review.

### Confirmed safe cleanup candidates

- `frontend/auth-client/src/pages/Login.jsx` had no route, static import, or dynamic-import reference; unauthenticated users are routed through `AuthPage.jsx`.
- `frontend/auth-client/src/App.css` was empty and unimported.
- The frontend lint run confirmed unused imports/constants in `main.jsx` and `admin/AdminCreatePlan.jsx`, unused catch bindings in `context/AuthContext.jsx`, and a component created inside `AdminWords` render.
- `admin/AdminSystemHealth.jsx` had a literal `{colors[colorKey]}` inside a normal string, so the intended gradient class was never applied.
- 6,503 tracked files were generated copies under `backend/node_modules`; `backend/.gitignore` already excludes them and deployment installs dependencies from package manifests/lockfiles. They were removed from the Git index only; the local directory remains available.

## Phase B — prioritized cleanup plan

1. **Safe deletions/simplifications:** remove the two confirmed unused frontend files, unused bindings, and the render-local component wrapper; keep package manifests and lockfiles intact.
2. **Repository hygiene:** remove tracked `node_modules` copies from Git while retaining local installs.
3. **Regression-tested refactors:** defer the Express 5 `asyncHandler` cleanup and oversized controller splits until focused route/payment/auth tests exist.
4. **Architectural improvements:** consider admin route code splitting and CSP hardening after UI/OAuth checks.
5. **Approval-sensitive:** change payment ownership/webhook verification; update dependency locks affecting MongoDB, auth, or payment paths.

## Cleanup executed

- Deleted 2 source files: the unrouted `Login.jsx` stub and empty `App.css`.
- Removed 6,503 vendored dependency files from the Git index; local `backend/node_modules` was retained.
- Modified 5 frontend source files: `AuthContext.jsx`, `main.jsx`, `AdminWords.jsx`, `admin/AdminCreatePlan.jsx`, and `admin/AdminSystemHealth.jsx`.
- Updated deployment instructions and marked 4 older audit/roadmap/refund documents as historical.
- Added no dependencies; removed no package dependencies; changed no database schema/index, API contract, payment rule, or security check.

## Repository inventory

- 6,638 tracked paths were enumerated at the start: 6,503 under `backend/node_modules` and 135 project-owned files. The dependency-vendor paths were audited for tracking/ignore status, not reviewed as application source.
- The source inventory was 114 JS/JSX/CSS files before cleanup and 112 after; 2 source files were deleted.
- 10 existing files were modified (5 source and 5 documentation files), and this audit report was added. No package dependency was removed.

## Verification and measured comparison

| Check | Before cleanup | After cleanup |
|---|---|---|
| Frontend production build | Pass; 547.48 kB JS chunk warning | Pass; 547.60 kB JS chunk warning |
| Frontend lint | 11 errors, 1 warning | 3 errors, 1 warning (remaining errors are the pre-existing context-export and profile-effect rules) |
| Refund calculation script | Pass | Pass |
| Backend JavaScript syntax | Not run at baseline | Pass for all `backend/src/**/*.js` files |
| Dependency audit | Not run at baseline | 9 backend and 17 frontend advisories; updates deferred |
| Source lines (`backend/src` + `frontend/auth-client/src`, JS/JSX/CSS) | 19,984 | 19,928 (-56) |
| Direct dependencies in both manifests | 33 | 33 |

The email scripts were not run because they send real email. No live MongoDB, Google OAuth, Razorpay, subscription, refund, webhook, or admin integration flow was available for end-to-end testing. The build validates bundling, not those runtime workflows.

## Remaining debt

Payment verification ownership and raw-body webhook signature handling; targeted dependency patches; remaining lint errors; automated route and integration coverage; optional controller decomposition, lazy routes, and CSP hardening.
