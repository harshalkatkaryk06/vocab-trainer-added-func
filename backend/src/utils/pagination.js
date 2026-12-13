export function parsePagination(query, defaultLimit = 50, maxLimit = 100) {
  const requestedPage = Number.parseInt(query.page, 10);
  const limit = Math.min(
    Math.max(Number.parseInt(query.limit, 10) || defaultLimit, 1),
    maxLimit
  );
  const maxSafePage = Math.floor(Number.MAX_SAFE_INTEGER / limit) + 1;
  const page = Number.isSafeInteger(requestedPage)
    ? Math.min(Math.max(requestedPage, 1), maxSafePage)
    : 1;

  return { page, limit, skip: (page - 1) * limit };
}
