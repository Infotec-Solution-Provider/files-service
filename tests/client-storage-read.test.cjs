const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test } = require("node:test");
const { inspect } = require("node:util");
const { Logger } = require("@in.pulse-crm/utils");
const axios = require("axios");
const express = require("express");
const ClientStorage = require("../dist/classes/storage-instance/client-storage-instance").default;

const file = { id: 1, id_storage: "sample", storage_id: 2, name: "sample.png", mime_type: "image/png" };
const bytes = Buffer.from([0, 13, 127, 128, 255]);
const privateHeader = "Bearer synthetic-read-header";
const privateDetails = /synthetic-read-header|storage\.invalid|authorization|axioserror|\bconfig\b/i;

function storageClient(fail) {
  const xhr = axios.create({
    baseURL: "https://storage.invalid",
    headers: { Authorization: privateHeader },
    adapter: async (config) => {
      assert.equal(config.url, "/api/storage/sample");
      assert.equal(config.responseType, "arraybuffer");
      assert.equal(config.headers.get("Authorization"), privateHeader);
      if (fail) throw new axios.AxiosError("Read failed: " + privateHeader, "ERR_SYNTHETIC", config);
      return { status: 200, data: bytes };
    },
  });
  return new ClientStorage({ id: 2, instance: "fixture", type: "client" }, xhr);
}

test("client storage preserves binary reads and discards the original Axios error", async () => {
  assert.deepEqual(await storageClient(false).read(file), bytes);
  await assert.rejects(storageClient(true).read(file), (error) => {
    assert.equal(error.message, "Storage client read unavailable");
    assert.equal(error.cause, undefined);
    assert.equal(error.config, undefined);
    assert.doesNotMatch(inspect(error, { depth: null }), privateDetails);
    return true;
  });
});

test("file reads return bytes or HTTP 500 without exposing upstream details in the response or logs", async (t) => {
  let storage = storageClient(false);
  const dependencies = {
    "../dist/services/prisma.service": {
      file: {
        findUnique: async () => ({ storage: { instance: "fixture" } }),
        findUniqueOrThrow: async () => file,
        findFirst: async () => file,
        findFirstOrThrow: async () => file,
        update: async () => file,
      },
    },
    "../dist/services/storages.service": { getStorageInstance: () => storage },
  };
  for (const [path, exports] of Object.entries(dependencies)) {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports };
    t.after(() => { delete require.cache[id]; });
  }
  const info = t.mock.method(Logger, "info", () => {});
  const errors = t.mock.method(Logger, "error", () => {});
  const app = express();
  app.use(require("../dist/controllers/files.controller").default.routes);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const paths = ["/api/files/1", "/api/files/1/view", "/api/files/1/scoped?instance=fixture", "/public/fixture/files/sample"];

  for (const path of paths) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  assert.equal(errors.mock.callCount(), 0);

  storage = storageClient(true);
  for (const path of paths) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.message, path.includes("/scoped") ? "Erro ao buscar o arquivo" : "Internal server error");
    assert.doesNotMatch(JSON.stringify([Object.fromEntries(response.headers), body]), privateDetails);
  }
  assert.equal(errors.mock.callCount(), paths.length);
  for (const call of [...info.mock.calls, ...errors.mock.calls]) {
    assert.doesNotMatch(inspect(call.arguments, { depth: null }), privateDetails);
  }
  for (const call of errors.mock.calls) {
    assert.equal(call.arguments[1].message, "Storage client read unavailable");
  }
});
