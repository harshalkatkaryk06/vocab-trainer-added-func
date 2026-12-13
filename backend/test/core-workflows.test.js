import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { OAuth2Client } from "google-auth-library";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import AIUsage from "../src/models/AIUsage.js";
import AuditLog from "../src/models/AuditLog.js";
import AlertEvent from "../src/models/AlertEvent.js";
import GenAISetting from "../src/models/GenAISetting.js";
import Plan from "../src/models/Plan.js";
import QuizAttempt from "../src/models/QuizAttempt.js";
import Subscription from "../src/models/Subscription.js";
import User from "../src/models/User.js";
import Word from "../src/models/Word.js";
import hashToken from "../src/utils/hashToken.js";
import { calculateRefund } from "../src/services/refundService.js";
import { seedDefaultPlans } from "../scripts/seed-default-plans.js";

const ACCESS_SECRET = "vocabtrainer-test-access-secret";
const googlePayloads = new Map();
const originalVerifyIdToken = OAuth2Client.prototype.verifyIdToken;
OAuth2Client.prototype.verifyIdToken = async function ({ idToken }) {
  const payload = googlePayloads.get(idToken);
  if (!payload) throw new Error("Unknown test Google token");
  return { getPayload: () => payload };
};
const originalFetch = globalThis.fetch;
const sentEmails = [];
const aiRequests = [];
let mockAIStatus = 200;
let requestCount = 0;
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.hostname === "127.0.0.1") return originalFetch(input, init);
  if (url.hostname === "api.openai.com" || url.hostname === "api.groq.com") {
    const body = JSON.parse(init.body);
    aiRequests.push({ host: url.hostname, ...body });
    if (mockAIStatus !== 200) {
      return new Response(JSON.stringify({ error: { message: "simulated provider failure" } }), {
        status: mockAIStatus, headers: { "Content-Type": "application/json" },
      });
    }
    const content = body.messages[1].content.includes("\nWords:\n")
      ? JSON.stringify({ results: [{ word: "lucid", wrongDefinitions: ["Wrong one", "Wrong two", "Wrong three"] }] })
      : JSON.stringify({
          word: "sonder", corrected: "sonder", type: "word", partOfSpeech: "noun",
          primaryDefinition: "The feeling that others have lives as vivid as yours.",
          pronunciation: "/ˈsɒndər/", pronunciationReadable: "son-der", examples: ["A test example."],
        });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }
  if (url.hostname === "api.brevo.com") {
    sentEmails.push(JSON.parse(init.body));
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }
  throw new Error(`Unexpected external request in test: ${url.hostname}`);
};

const { default: app } = await import("../src/app.js");
let mongo;
let server;
let baseUrl;

const request = (path, { method = "GET", body, token, cookie } = {}) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      "X-Forwarded-For": `198.51.100.${(requestCount++ % 250) + 1}`,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const makeUser = async (role = "user", overrides = {}) => {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
  return User.create({
    username: `u${suffix}`,
    email: `${suffix}@example.invalid`,
    password: await bcrypt.hash("initial-pass-123", 4),
    provider: "local",
    role,
    isEmailVerified: true,
    ...overrides,
  });
};

const tokenFor = (user, role = user.role) =>
  jwt.sign({ userId: user._id, email: user.email, role }, ACCESS_SECRET, { expiresIn: "10m" });
const cookieFrom = (response) => response.headers.get("set-cookie")?.split(";")[0];
const clearCollections = async () => Promise.all([
  AIUsage.deleteMany({}),
  GenAISetting.deleteMany({}),
  AlertEvent.deleteMany({}),
  Plan.deleteMany({}),
  QuizAttempt.deleteMany({}),
  Subscription.deleteMany({}),
  User.deleteMany({}),
  Word.deleteMany({}),
]);

before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri("vocabtrainer_test"));
  await Promise.all([
    AIUsage.init(), AuditLog.init(), AlertEvent.init(), GenAISetting.init(), Plan.init(), QuizAttempt.init(),
    Subscription.init(), User.init(), Word.init(),
  ]);
  server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await clearCollections();
  sentEmails.length = 0;
  aiRequests.length = 0;
  mockAIStatus = 200;
  googlePayloads.clear();
});

test("explicit plan seeding preserves an administrator-managed paid plan", async () => {
  const paidPlan = await Plan.create({
    name: "paid",
    displayName: "Organization Plan",
    description: "Customized by an administrator",
    aiCalls: 25,
    durationDays: 90,
    price: 123,
    currency: "INR",
    isActive: false,
    isPublic: false,
    sortOrder: 7,
  });

  const first = await seedDefaultPlans();
  const second = await seedDefaultPlans();
  const preserved = await Plan.findById(paidPlan._id).lean();

  assert.deepEqual(first, [
    { name: "free", created: true },
    { name: "paid", created: false },
  ]);
  assert.ok(second.every(({ created }) => created === false));
  assert.equal(await Plan.countDocuments({ name: "paid" }), 1);
  assert.equal(preserved.displayName, "Organization Plan");
  assert.equal(preserved.price, 123);
  assert.equal(preserved.isActive, false);
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo?.stop();
  OAuth2Client.prototype.verifyIdToken = originalVerifyIdToken;
  globalThis.fetch = originalFetch;
});

test("registration normalizes account fields, hashes passwords, and rejects duplicate identities", async () => {
  const username = `NewUser${randomUUID().slice(0, 8)}`;
  const email = `${randomUUID().slice(0, 8)}@example.invalid`;
  const response = await request("/api/v1/auth/register", {
    method: "POST",
    body: { username: ` ${username} `, email: ` ${email.toUpperCase()} `, password: "new-pass-123" },
  });
  assert.equal(response.status, 201);
  const created = await User.findOne({ email: email.toLowerCase() });
  assert.equal(created.username, username.toLowerCase());
  assert.notEqual(created.password, "new-pass-123");
  assert.equal(await bcrypt.compare("new-pass-123", created.password), true);

  const duplicate = await request("/api/v1/auth/register", {
    method: "POST",
    body: { username: "different-name", email, password: "new-pass-123" },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(await User.countDocuments({ email: email.toLowerCase() }), 1);
});

test("registration validation rejects short passwords without creating an account", async () => {
  const email = `${randomUUID().slice(0, 8)}@example.invalid`;
  const response = await request("/api/v1/auth/register", {
    method: "POST",
    body: { username: "validname", email, password: "short" },
  });
  assert.equal(response.status, 400);
  assert.equal(await User.countDocuments({ email }), 0);
});

test("login issues an httpOnly refresh cookie and refresh rotates then revokes a reused session", async () => {
  const user = await makeUser();
  const login = await request("/api/v1/auth/login", {
    method: "POST", body: { email: user.email.toUpperCase(), password: "initial-pass-123" },
  });
  assert.equal(login.status, 200);
  const loginBody = await login.json();
  assert.ok(loginBody.accessToken);
  const oldCookie = cookieFrom(login);
  assert.ok(oldCookie);
  assert.match(login.headers.get("set-cookie"), /HttpOnly/i);
  const beforeRefresh = await User.findById(user._id);
  assert.equal(beforeRefresh.refreshTokens.length, 1);
  assert.notEqual(beforeRefresh.refreshTokens[0].tokenHash, decodeURIComponent(oldCookie.split("=")[1]));

  const refresh = await request("/api/v1/auth/refresh", { method: "POST", cookie: oldCookie });
  assert.equal(refresh.status, 200);
  const newCookie = cookieFrom(refresh);
  assert.ok(newCookie);
  assert.notEqual(newCookie, oldCookie);
  const afterRefresh = await User.findById(user._id);
  assert.equal(afterRefresh.refreshTokens.length, 1);
  assert.equal(afterRefresh.refreshTokens[0].sessionId, beforeRefresh.refreshTokens[0].sessionId);

  const replay = await request("/api/v1/auth/refresh", { method: "POST", cookie: oldCookie });
  assert.equal(replay.status, 401);
  assert.equal((await User.findById(user._id)).refreshTokens.length, 0);
});

test("invalid credentials do not issue tokens", async () => {
  const user = await makeUser();
  const response = await request("/api/v1/auth/login", {
    method: "POST", body: { email: user.email, password: "wrong-password" },
  });
  assert.equal(response.status, 401);
  assert.equal((await User.findById(user._id)).refreshTokens.length, 0);
  assert.equal(response.headers.get("set-cookie"), null);
});

test("logout revokes the refresh session even when there is no valid access-token context", async () => {
  const user = await makeUser();
  const login = await request("/api/v1/auth/login", {
    method: "POST", body: { email: user.email, password: "initial-pass-123" },
  });
  const cookie = cookieFrom(login);
  assert.equal((await User.findById(user._id)).refreshTokens.length, 1);

  const logout = await request("/api/v1/auth/logout", { method: "POST", cookie });
  assert.equal(logout.status, 200);
  assert.equal((await User.findById(user._id)).refreshTokens.length, 0);
  assert.match(logout.headers.get("set-cookie"), /Expires=/i);
});

test("password reset uses a hashed expiring token and invalidates all refresh sessions", async () => {
  const user = await makeUser();
  user.refreshTokens.push({ tokenHash: hashToken("old-refresh"), sessionId: "session-1", expiresAt: new Date(Date.now() + 60_000) });
  await user.save();
  const forgot = await request("/api/v1/auth/forgot-password", {
    method: "POST", body: { email: user.email.toUpperCase() },
  });
  assert.equal(forgot.status, 200);
  assert.equal((await forgot.json()).message, "If an account exists for that email, a reset link has been sent.");
  assert.equal(sentEmails.length, 1);
  const match = sentEmails[0].textContent.match(/token=([^\s]+)/);
  assert.ok(match, "reset email should contain the one-time token");
  const rawToken = decodeURIComponent(match[1]);
  const pending = await User.findById(user._id);
  assert.equal(pending.resetTokenHash, hashToken(rawToken));
  assert.notEqual(pending.resetTokenHash, rawToken);
  assert.ok(pending.resetTokenExpiresAt > new Date());

  const reset = await request("/api/v1/auth/reset-password", {
    method: "POST", body: { token: rawToken, password: "replacement-pass-456" },
  });
  assert.equal(reset.status, 200);
  const updated = await User.findById(user._id);
  assert.equal(updated.resetTokenHash, null);
  assert.equal(updated.refreshTokens.length, 0);
  assert.equal(await bcrypt.compare("replacement-pass-456", updated.password), true);
  assert.equal((await request("/api/v1/auth/reset-password", {
    method: "POST", body: { token: rawToken, password: "replacement-pass-456" },
  })).status, 400);
});

test("Google rejects an unverified email cleanly and links a verified identity to the matching account", async () => {
  const unverified = `google_unverified_${randomUUID()}@example.invalid`;
  googlePayloads.set("google-unverified-token", { sub: "google-unverified", email: unverified, email_verified: false, name: "Unverified" });
  const rejected = await request("/api/v1/auth/google", {
    method: "POST", body: { idToken: "google-unverified-token" },
  });
  assert.equal(rejected.status, 401);
  assert.equal(await User.countDocuments({ email: unverified }), 0);

  const existing = await makeUser("user", { isEmailVerified: false });
  googlePayloads.set("google-verified-token", { sub: "google-linked", email: existing.email.toUpperCase(), email_verified: true, name: "Linked User" });
  const linked = await request("/api/v1/auth/google", {
    method: "POST", body: { idToken: "google-verified-token" },
  });
  assert.equal(linked.status, 200);
  const saved = await User.findById(existing._id);
  assert.equal(saved.provider, "google");
  assert.equal(saved.googleId, "google-linked");
  assert.equal(saved.isEmailVerified, true);
});

test("profile changes are authenticated and cannot modify another account", async () => {
  const first = await makeUser();
  const second = await makeUser();
  const unauthenticated = await request("/api/v1/auth/me", { method: "PATCH", body: { username: "newname" } });
  assert.equal(unauthenticated.status, 401);

  const changed = await request("/api/v1/auth/me", {
    method: "PATCH", token: tokenFor(first), body: { username: " NewName " },
  });
  assert.equal(changed.status, 200);
  assert.equal((await User.findById(first._id)).username, "newname");
  assert.notEqual((await User.findById(second._id)).username, "newname");
});

test("unknown JWT roles are denied by admin middleware", async () => {
  const user = await makeUser();
  for (const role of ["unknown", "toString", "constructor", "__proto__", undefined]) {
    const response = await request("/api/v1/admin/users", {
      token: role ? tokenFor(user, role) : jwt.sign({ userId: user._id, email: user.email }, ACCESS_SECRET),
    });
    assert.equal(response.status, 403);
  }
  assert.equal((await request("/api/v1/admin/users", { token: tokenFor(user) })).status, 403);
  const admin = await makeUser("admin");
  assert.equal((await request("/api/v1/admin/users", { token: tokenFor(admin) })).status, 200);
});

test("global AI provider is admin-controlled, persisted, audited, and used by vocabulary and quizzes", async () => {
  const admin = await makeUser("admin");
  const user = await makeUser();
  const adminToken = tokenFor(admin);
  const initial = await request("/api/v1/admin/genai-provider", { token: adminToken });
  assert.equal((await initial.json()).data.provider, "openai");
  assert.equal((await request("/api/v1/admin/genai-provider", { method: "PUT", body: { provider: "groq" } })).status, 401);
  assert.equal((await request("/api/v1/admin/genai-provider", {
    method: "PUT", token: tokenFor(user), body: { provider: "groq" },
  })).status, 403);
  assert.equal((await request("/api/v1/admin/genai-provider", {
    method: "PUT", token: adminToken, body: { provider: "gemini" },
  })).status, 400);
  const oldGroqKey = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  assert.equal((await request("/api/v1/admin/genai-provider", {
    method: "PUT", token: adminToken, body: { provider: "groq" },
  })).status, 503);

  const oldGroqModel = process.env.GROQ_MODEL;
  const oldOpenAIKey = process.env.OPENAI_API_KEY;
  process.env.GROQ_API_KEY = "test-groq-key";
  process.env.GROQ_MODEL = "test-groq-model";
  try {
    const switched = await request("/api/v1/admin/genai-provider", {
      method: "PUT", token: adminToken, body: { provider: "groq" },
    });
    assert.equal((await switched.json()).data.provider, "groq");
    const persisted = await request("/api/v1/admin/genai-provider", { token: adminToken });
    assert.equal((await persisted.json()).data.provider, "groq");

    const word = await request("/api/v1/words/search", {
      method: "POST", token: tokenFor(user), body: { word: "sonder" },
    });
    assert.equal(word.status, 200);
    await Word.create({ userId: user._id, word: "lucid", primaryDefinition: "Clear and easy to understand." });
    const quiz = await request("/api/v1/quiz/generate", {
      method: "POST", token: tokenFor(user), body: { count: 1 },
    });
    assert.equal(quiz.status, 200);
    assert.equal(aiRequests.length, 2);
    assert.ok(aiRequests.every((call) => call.host === "api.groq.com" && call.model === "test-groq-model"));
    assert.equal(await AuditLog.countDocuments({ action: "admin_update_genai_provider" }), 1);

    delete process.env.OPENAI_API_KEY;
    const missingCredential = await request("/api/v1/admin/genai-provider", {
      method: "PUT", token: adminToken, body: { provider: "openai" },
    });
    assert.equal(missingCredential.status, 503);
    assert.equal((await request("/api/v1/admin/genai-provider", { token: adminToken }).then((r) => r.json())).data.provider, "groq");
    if (oldOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldOpenAIKey;

    const openAIUser = await makeUser();
    const openAI = await request("/api/v1/admin/genai-provider", {
      method: "PUT", token: adminToken, body: { provider: "openai" },
    });
    assert.equal(openAI.status, 200);
    assert.equal((await request("/api/v1/words/search", {
      method: "POST", token: tokenFor(openAIUser), body: { word: "sonder" },
    })).status, 200);
    assert.equal(aiRequests.at(-1).host, "api.openai.com");
    mockAIStatus = 503;
    const failedUser = await makeUser();
    const failure = await request("/api/v1/words/search", {
      method: "POST", token: tokenFor(failedUser), body: { word: "unlisted" },
    });
    assert.equal(failure.status, 500);
    assert.ok(aiRequests.slice(-3).every((call) => call.host === "api.openai.com"));
  } finally {
    if (oldOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldOpenAIKey;
    if (oldGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = oldGroqKey;
    if (oldGroqModel === undefined) delete process.env.GROQ_MODEL;
    else process.env.GROQ_MODEL = oldGroqModel;
  }
});

test("admin user listings return bounded pages with a total count and no credential fields", async () => {
  const admin = await makeUser("admin");
  await User.insertMany(Array.from({ length: 7 }, (_, index) => ({
    username: `pageuser${index}`,
    email: `pageuser${index}@example.invalid`,
    provider: "local",
  })));

  const response = await request("/api/v1/admin/users?page=2&limit=5", {
    token: tokenFor(admin),
  });
  const result = await response.json();
  assert.equal(result.count, 8);
  assert.equal(result.page, 2);
  assert.equal(result.limit, 5);
  assert.equal(result.data.length, 3);
  assert.ok(result.data.every((user) => !("password" in user) && !("refreshTokens" in user)));
});

test("subscription history returns a bounded page and total record count", async () => {
  const user = await makeUser();
  const plan = await Plan.create({
    name: "paid",
    displayName: "History Test",
    description: "Test plan",
    aiCalls: 5,
    durationDays: 30,
    price: 500,
    currency: "INR",
    isActive: true,
    isPublic: true,
  });
  await Subscription.insertMany(Array.from({ length: 13 }, () => ({
    userId: user._id,
    planId: plan._id,
    type: "manual",
    status: "expired",
    startDate: new Date(),
  })));

  const response = await request("/api/v1/subscriptions/history?page=2&limit=5", {
    token: tokenFor(user),
  });
  const result = await response.json();
  assert.equal(result.count, 13);
  assert.equal(result.data.length, 5);
  assert.ok(result.data.every((subscription) => subscription.userId.toString() === user._id.toString()));
});

test("super-admin role changes and administrative grants enforce authorization and persist state", async () => {
  const root = await makeUser("super_admin");
  const admin = await makeUser("admin");
  const target = await makeUser();
  const rolePath = `/api/v1/admin/users/${target._id}/role`;

  assert.equal((await request(rolePath, {
    method: "PATCH", token: tokenFor(admin), body: { role: "admin" },
  })).status, 403);
  const invalidRole = await request(rolePath, {
    method: "PATCH", token: tokenFor(root), body: { role: "owner" },
  });
  assert.equal(invalidRole.status, 400);
  assert.equal((await User.findById(target._id)).role, "user");

  const promoted = await request(rolePath, {
    method: "PATCH", token: tokenFor(root), body: { role: "admin" },
  });
  assert.equal(promoted.status, 200);
  assert.equal((await User.findById(target._id)).role, "admin");

  const paidPlan = await Plan.create({
    name: "paid", displayName: "Test Pro", aiCalls: "unlimited", durationDays: 30,
    price: 999, currency: "INR", isActive: true, isPublic: true,
  });
  const grant = await request("/api/v1/subscriptions/grant", {
    method: "POST", token: tokenFor(admin),
    body: { email: target.email, durationDays: 30, planId: paidPlan._id },
  });
  assert.equal(grant.status, 200);
  const entitlement = await Subscription.findOne({ userId: target._id });
  assert.equal(entitlement.type, "manual");
  assert.equal(entitlement.status, "active");
  assert.equal(entitlement.planId.toString(), paidPlan._id.toString());
});

test("word library writes normalize input and reads/deletes stay scoped to the owner", async () => {
  const owner = await makeUser();
  const other = await makeUser();
  const saved = await request("/api/v1/words/save", {
    method: "POST", token: tokenFor(owner),
    body: { word: "  Serendipity ", primaryDefinition: "Finding something valuable by chance" },
  });
  assert.equal(saved.status, 201);
  const word = (await saved.json()).data;
  assert.equal(word.word, "serendipity");
  assert.equal((await request("/api/v1/words/library", { token: tokenFor(owner) })).status, 200);
  const otherLibrary = await (await request("/api/v1/words/library", { token: tokenFor(other) })).json();
  assert.equal(otherLibrary.count, 0);

  const deniedDelete = await request(`/api/v1/words/${word._id}`, { method: "DELETE", token: tokenFor(other) });
  assert.equal(deniedDelete.status, 404);
  assert.equal(await Word.countDocuments({ _id: word._id }), 1);
  assert.equal((await request(`/api/v1/words/${word._id}`, { method: "DELETE", token: tokenFor(owner) })).status, 200);
  assert.equal(await Word.countDocuments({ _id: word._id }), 0);

  const editor = await makeUser("admin");
  const editable = await Word.create({ userId: editor._id, word: "lucid", primaryDefinition: "Clear" });
  const updated = await request(`/api/v1/words/${editable._id}`, {
    method: "PATCH", token: tokenFor(editor),
    body: { word: "Lucid", primaryDefinition: "Easy to understand" },
  });
  assert.equal(updated.status, 200);
  assert.equal((await Word.findById(editable._id)).primaryDefinition, "Easy to understand");
});

test("word library paginates and filters only the authenticated user's records", async () => {
  const owner = await makeUser();
  const other = await makeUser();
  await Word.insertMany([
    ...Array.from({ length: 13 }, (_, index) => ({
      userId: owner._id,
      word: `entry-${String(index).padStart(2, "0")}`,
      partOfSpeech: index % 2 ? "noun" : "verb",
      primaryDefinition: "A test definition",
    })),
    { userId: other._id, word: "entry-foreign", primaryDefinition: "Other user's word" },
  ]);

  const pageResponse = await request("/api/v1/words/library?page=2&limit=5", {
    token: tokenFor(owner),
  });
  const page = await pageResponse.json();
  assert.equal(page.count, 13);
  assert.equal(page.page, 2);
  assert.equal(page.limit, 5);
  assert.equal(page.data.length, 5);
  assert.ok(page.data.every((word) => word.userId.toString() === owner._id.toString()));

  const filteredResponse = await request("/api/v1/words/library?search=entry-.*", {
    token: tokenFor(owner),
  });
  assert.equal((await filteredResponse.json()).count, 0, "search input is treated literally, not as a regex");
});

test("quiz history is owner-scoped and scores are derived from submitted answers", async () => {
  const owner = await makeUser();
  const other = await makeUser();
  const attempt = await request("/api/v1/quiz/attempts", {
    method: "POST", token: tokenFor(owner),
    body: { questions: [
      { word: "lucid", options: ["clear", "cloudy"], correctIndex: 0, chosenIndex: 0 },
      { word: "opaque", options: ["clear", "cloudy"], correctIndex: 1, chosenIndex: 0, isCorrect: true },
    ] },
  });
  assert.equal(attempt.status, 201);
  const stored = (await attempt.json()).data;
  assert.equal(stored.score, 1);
  assert.equal(stored.total, 2);
  assert.equal(stored.percentage, 50);
  assert.equal(stored.questions[1].isCorrect, false);
  assert.equal((await (await request("/api/v1/quiz/attempts", { token: tokenFor(other) })).json()).count, 0);
  assert.equal((await request("/api/v1/quiz/attempts", { token: tokenFor(owner) })).status, 200);
});

test("quiz history paginates attempts while returning complete owner-scoped summary statistics", async () => {
  const owner = await makeUser();
  const other = await makeUser();
  await QuizAttempt.insertMany([
    ...Array.from({ length: 13 }, (_, index) => ({
      userId: owner._id,
      score: index,
      total: 10,
      percentage: index * 5,
    })),
    { userId: other._id, score: 10, total: 10, percentage: 100 },
  ]);

  const response = await request("/api/v1/quiz/attempts?page=2&limit=5", {
    token: tokenFor(owner),
  });
  const result = await response.json();
  assert.equal(result.count, 13);
  assert.equal(result.page, 2);
  assert.equal(result.data.length, 5);
  assert.equal(result.summary.average, 30);
  assert.equal(result.summary.best, 60);
  assert.ok(result.data.every((attempt) => attempt.userId.toString() === owner._id.toString()));
});

test("quiz generation reports an empty library without contacting the AI provider", async () => {
  const user = await makeUser();
  const response = await request("/api/v1/quiz/generate", {
    method: "POST", token: tokenFor(user), body: { count: 5 },
  });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).message, "Your library is empty. Save some words before generating a quiz.");
});

test("AI search consumes the free daily quota and rejects requests after the limit", async () => {
  const user = await makeUser();
  await Word.create({ userId: user._id, word: "lucid", primaryDefinition: "Clear" });
  const first = await request("/api/v1/words/search", { method: "POST", token: tokenFor(user), body: { word: "lucid" } });
  const second = await request("/api/v1/words/search", { method: "POST", token: tokenFor(user), body: { word: "lucid" } });
  const third = await request("/api/v1/words/search", { method: "POST", token: tokenFor(user), body: { word: "lucid" } });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.headers.get("x-ai-remaining"), "1");
  assert.equal(second.headers.get("x-ai-remaining"), "0");
  assert.equal(third.status, 429);
  assert.equal(await AIUsage.countDocuments({ userId: user._id }), 1);
  assert.equal((await AIUsage.findOne({ userId: user._id })).callsConsumed, 3);
});

test("AI quota database failure fails closed and never reaches dictionary search", async () => {
  const user = await makeUser();
  await Word.create({ userId: user._id, word: "lucid", primaryDefinition: "Clear" });
  const original = AIUsage.findOneAndUpdate;
  AIUsage.findOneAndUpdate = () => { throw new Error("simulated quota database failure"); };
  try {
    const response = await request("/api/v1/words/search", {
      method: "POST", token: tokenFor(user), body: { word: "lucid" },
    });
    assert.equal(response.status, 503);
    assert.equal(await AIUsage.countDocuments({ userId: user._id }), 0);
  } finally {
    AIUsage.findOneAndUpdate = original;
  }
});

test("subscription refund calculations cover full-window, prorated, exhausted, and manual cases", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");
  const transaction = { amount: 10_000, currency: "INR", planSnapshot: { durationDays: 30 } };
  const startAt = (daysAgo) => new Date(now.getTime() - daysAgo * 86_400_000);

  const full = calculateRefund({ transaction, subscription: { type: "purchase", startDate: startAt(1) }, now });
  assert.equal(full.refundAmount, 10_000);
  assert.equal(full.isFullRefundWindow, true);

  const prorated = calculateRefund({ transaction, subscription: { type: "purchase", startDate: startAt(5) }, now });
  assert.equal(prorated.usedDays, 5);
  assert.equal(prorated.unusedDays, 25);
  assert.equal(prorated.refundAmount, 8_333);

  const exhausted = calculateRefund({ transaction, subscription: { type: "purchase", startDate: startAt(31) }, now });
  assert.equal(exhausted.refundAmount, 0);
  assert.equal(exhausted.unusedDays, 0);

  const manual = calculateRefund({ transaction, subscription: { type: "manual", startDate: startAt(1) }, now });
  assert.equal(manual.refundAmount, 0);
  assert.equal(manual.amountPaid, 0);
});
