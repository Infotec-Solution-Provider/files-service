const { strict: assert } = require("node:assert");
const { test } = require("node:test");
const { Prisma } = require("@prisma/client");
const { Logger } = require("@in.pulse-crm/utils");
const { ReportArchiveUnavailable } = require("../dist/utils/report-archives");

const servicePath = require.resolve("../dist/services/files.service");
const filesService = { getFileMetadata: async () => {} };
require.cache[servicePath] = { exports: filesService };
const controller = require("../dist/controllers/files.controller").default;
delete require.cache[servicePath];

async function getMetadata() {
  const result = {};
  const response = {
    status(code) {
      result.status = code;
      return this;
    },
    send(body) {
      result.body = body;
    },
  };

  await controller.getFileMetadata({ params: { id: "123" } }, response);
  return result;
}

test("missing and private files have the same metadata response", async (t) => {
  const missing = new Prisma.PrismaClientKnownRequestError("File not found", {
    code: "P2025",
    clientVersion: "test",
  });
  const metadata = t.mock.method(filesService, "getFileMetadata", async () => { throw missing; });
  const expected = { status: 404, body: { message: "Arquivo não encontrado" } };

  assert.deepEqual(await getMetadata(), expected);
  metadata.mock.mockImplementation(async () => { throw new ReportArchiveUnavailable(); });
  assert.deepEqual(await getMetadata(), expected);
});

test("other Prisma failures still return a server error", async (t) => {
  const timeout = new Prisma.PrismaClientKnownRequestError("Pool timeout", {
    code: "P2024",
    clientVersion: "test",
  });
  t.mock.method(filesService, "getFileMetadata", async () => { throw timeout; });
  const logs = t.mock.method(Logger, "error", () => {});

  assert.equal((await getMetadata()).status, 500);
  assert.equal(logs.mock.callCount(), 1);
});
