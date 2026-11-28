const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createCiagFilesGuard } = require("../dist/admin/ciag-files-guard");
const key = "synthetic";
const owners = { file: async id => id === 7 ? "ciag" : "other", publicFile: async () => "ciag",
  keyHash: () => createHash("sha256").update(key).digest("hex") };
async function status(path, headers = {}) {
  let code;
  await createCiagFilesGuard(owners)({path, headers, query:{}}, {status(n){code=n;return this},json(){}}, () => { code=200; });
  return code;
}
async function run(){
  assert.equal(await status("/api/files/7/scoped"), 401);
  assert.equal(await status("/api/files/7/scoped", {"x-ciag-files-key": key}), 200);
  assert.equal(await status("/api/files/8/scoped"), 200);
}
run().catch(e=>{console.error(e);process.exitCode=1});
