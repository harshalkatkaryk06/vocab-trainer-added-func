import assert from "node:assert/strict";
import test from "node:test";
import { assertSafeTestDatabaseUri } from "./testDatabaseSafety.js";

test("accepts only a local dedicated test database URI", () => {
  const uri = "mongodb://127.0.0.1:27017/vocabtrainer_test";
  const appUri = process.env.MONGO_URI;
  try {
    process.env.MONGO_URI = "mongodb://127.0.0.1:27017/vocabtrainer";
    assert.equal(assertSafeTestDatabaseUri(uri), uri);
  } finally {
    if (appUri === undefined) delete process.env.MONGO_URI;
    else process.env.MONGO_URI = appUri;
  }
});

test("rejects remote and non-test database URIs", () => {
  assert.throws(
    () => assertSafeTestDatabaseUri("mongodb+srv://cluster.example/app"),
    /local MongoDB/
  );
  assert.throws(
    () => assertSafeTestDatabaseUri("mongodb://127.0.0.1:27017/vocabtrainer"),
    /vocabtrainer_test/
  );
});
