const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { ciagAccessGuard } = require("../dist/middlewares/ciag-files-access");
const key = "synthetic-service-key";
const digest = createHash("sha256").update(key).digest("hex");
async function status(request, hash = digest) {
  const owners = {
    file: async id => id === 17 ? "ciag" : "other",
    publicFile: async () => "ciag",
    upload: async () => "ciag",
  };
  let code;
  const req = { params: {}, body: {}, query: {}, headers: {}, ...request };
  await ciagAccessGuard(owners, () => hash)(req, { status(n) { code = n; return this; }, json() {} }, () => { code = 200; });
  return code;
}
test("preserves access for other tenants and requires service credentials on each CIAG ownership source", async () => {
  for (const request of [
    { params: { id: "17" }, query: { instance: "other" } },
    { params: { publicId: "opaque", instance: "other" } },
    { params: { uploadId: "fixture" } },
    { body: { fileId: "17" } },
    { body: { instance: "CIAG" } },
    { query: { instance: "ciag" } },
  ]) {
    assert.equal(await status(request), 401);
    assert.equal(await status({ ...request, headers: { "x-ciag-files-key": "incorrect" } }), 401);
    assert.equal(await status({ ...request, headers: { "x-ciag-files-key": key } }), 200);
    assert.equal(await status({ ...request, headers: { "x-ciag-files-key": key } }, ""), 401);
  }
  assert.equal(await status({ params: { id: "18" } }), 200);
});

