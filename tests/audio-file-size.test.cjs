const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test } = require("node:test");
const express = require("express");

test("records the converted audio size and streams older records using their actual size", async () => {
  const original = Buffer.from("input WebM");
  const converted = Buffer.from("converted MP3");
  let record;
  let owner = "test";
  let expectedBytes = converted;
  const ramStorage = {
    data: { id: 1, type: "server" },
    write: async (_dirType, file) => {
      assert.deepEqual(file.buffer, expectedBytes);
      assert.equal(file.size, expectedBytes.length);
      return { id: "stored-audio" };
    },
    read: async () => converted,
  };
  const dependencies = {
    "../dist/services/prisma.service": {
      file: {
        findUnique: async () => ({ storage: { instance: owner } }),
        findFirst: async ({ where }) => where.id === record?.id && where.storage?.instance === "test" ? record : null,
        findFirstOrThrow: async () => record,
        findUniqueOrThrow: async () => record,
        update: async () => record,
        create: async ({ data }) => (record = { id: 1, ...data }),
      },
    },
    "../dist/services/storages.service": {
      getDefaultStorageInstance: () => ramStorage,
      getStorageInstance: () => ramStorage,
    },
    "../dist/services/convert-audio.service": {
      convertToCompatible: async () => ({
        buffer: converted,
        size: converted.length,
        mimeType: "audio/mpeg",
        extension: "mp3",
      }),
    },
  };

  for (const [path, exports] of Object.entries(dependencies)) {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }

  const files = require("../dist/services/files.service").default;
  const file = await files.uploadFile("test", "public", {
    originalname: "audio.webm",
    mimetype: "audio/webm",
    buffer: original,
    size: original.length,
  });
  assert.equal(file.size, converted.length);
  assert.equal(file.name, "audio.mp3");

  record = { ...record, size: original.length };
  const app = express();
  app.use(require("../dist/controllers/files.controller").default.routes);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    for (const path of ["/public/test/files/audio", "/api/files/1/view"]) {
      const response = await fetch(origin + path, { headers: { Range: "bytes=0-" } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get("content-range"), `bytes 0-${converted.length - 1}/${converted.length}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), converted);
    }
    const scopedPath = origin + "/api/files/1/scoped";
    const matching = await fetch(scopedPath + "?instance=test");
    assert.equal(matching.status, 200);
    assert.deepEqual(Buffer.from(await matching.arrayBuffer()), converted);
    const differentInstance = await fetch(scopedPath + "?instance=another");
    assert.equal(differentInstance.status, 404);
    const missingInstance = await fetch(scopedPath);
    assert.equal(missingInstance.status, 400);
    owner = "ciag";
    assert.equal((await fetch(scopedPath + "?instance=test")).status, 401);
    expectedBytes = original;
    const preserved = await files.uploadFile("ciag", "public", {
      originalname: "audio.webm", mimetype: "audio/webm", buffer: original, size: original.length,
    });
    assert.equal(preserved.name, "audio.webm");
    assert.equal(preserved.size, original.length);
  } finally {
    server.close();
  }
});
