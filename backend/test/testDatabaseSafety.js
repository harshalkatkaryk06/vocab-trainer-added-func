const TEST_DATABASE_NAME = "vocabtrainer_test";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const assertSafeTestDatabaseUri = (uri) => {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error("Test MongoDB URI must be a valid URL");
  }

  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol)) {
    throw new Error("Test MongoDB URI must use the MongoDB protocol");
  }
  if (!LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error("Tests may only connect to a local MongoDB instance");
  }
  if (decodeURIComponent(parsed.pathname.slice(1)) !== TEST_DATABASE_NAME) {
    throw new Error(`Tests must use the ${TEST_DATABASE_NAME} database`);
  }
  if (uri === process.env.MONGO_URI) {
    throw new Error("Tests must not use the application MongoDB URI");
  }

  return uri;
};
