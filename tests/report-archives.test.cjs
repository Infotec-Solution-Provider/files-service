const { strict: assert } = require("node:assert");
const { test } = require("node:test");
const { isReportArchive, isScopedReportArchive, requireReportArchiveToken } = require("../dist/utils/report-archives");

test("public archives stay reserved and legacy files are never marked scoped", () => {
  assert.equal(isReportArchive("chats-120.relatorio.zip"), true);
  assert.equal(isReportArchive("chats-120.RELATORIO.ZIP"), true);
  assert.equal(isScopedReportArchive("chats-120.relatorio.zip"), false);
  assert.equal(isReportArchive("regular.zip"), false);
  assert.equal(isScopedReportArchive("chats-v2-550e8400-e29b-41d4-a716-446655440000.relatorio.zip"), true);
});

test("private report archive routes require a configured header token", () => {
  const env = process.env.FILES_REPORTS_INTERNAL_TOKEN;
  const call = (header) => {
    let status = 0, next = false;
    const request = { get: (key) => key === "x-files-report-token" ? header : undefined };
    const response = {
      set: (key, value) => { assert.equal(key, "Cache-Control"); assert.equal(value, "private, no-store"); },
      status: (value) => { status = value; return response; },
      send: () => {},
    };
    requireReportArchiveToken(request, response, () => { next = true; });
    return { status, next };
  };
  try {
    delete process.env.FILES_REPORTS_INTERNAL_TOKEN;
    assert.deepEqual(call("fixture"), { status: 401, next: false });
    process.env.FILES_REPORTS_INTERNAL_TOKEN = "fixture";
    assert.deepEqual(call(undefined), { status: 401, next: false });
    assert.deepEqual(call("wrong"), { status: 401, next: false });
    assert.deepEqual(call("fixture"), { status: 0, next: true });
  } finally {
    if (env === undefined) delete process.env.FILES_REPORTS_INTERNAL_TOKEN;
    else process.env.FILES_REPORTS_INTERNAL_TOKEN = env;
  }
});
