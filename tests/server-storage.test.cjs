const { strict: assert } = require("node:assert");
const { access, mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join, resolve, sep } = require("node:path");
const { test } = require("node:test");
const ServerStorage = require("../dist/classes/storage-instance/server-storage-instance").default;

const id = "6095e718-5c00-4a37-997e-c465a8fde77e";
const name = "anexo de teste.txt";
const data = Buffer.from("payload");
const legacyOnly = { skip: sep !== "/" };

async function fixture(t) {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, "inpulse-files-"));
  assert.equal(dirname(root), temp);
  t.after(() => rm(root, { recursive: true, force: true }));
  const template = join(root, ":instance", ":type", ":id");
  return { root, storage: new ServerStorage({ instance: "infotec" }, template) };
}

test("writes, reads and deletes an attachment in the native attachment directory", async (t) => {
  const { root, storage } = await fixture(t);
  const { id: idStorage } = await storage.write("models", { originalname: name, buffer: data });
  const metadata = { id_storage: idStorage, dir_type: "models", name };
  const directory = join(root, "infotec", "models", idStorage);

  assert.deepEqual(await readFile(join(directory, name)), data);
  assert.deepEqual(await storage.read(metadata), data);

  await storage.delete(metadata);
  await assert.rejects(access(directory), { code: "ENOENT" });
});

test("reads and deletes a legacy Linux payload even if its empty directory is already gone", legacyOnly, async (t) => {
  const { root, storage } = await fixture(t);
  const parent = join(root, "infotec", "public");
  const legacyPath = join(parent, id + "\\" + name);
  const metadata = { id_storage: id, dir_type: "public", name };
  await mkdir(parent, { recursive: true });
  await writeFile(legacyPath, data);

  assert.deepEqual(await storage.read(metadata), data);
  await storage.delete(metadata);
  await assert.rejects(access(legacyPath), { code: "ENOENT" });
});

test("prefers the native payload and deletes both copies while preserving other files", legacyOnly, async (t) => {
  const { root, storage } = await fixture(t);
  const directory = join(root, "infotec", "public", id);
  const nativePath = join(directory, name);
  const legacyPath = directory + "\\" + name;
  const neighborPath = join(root, "suprimaxxi", "public", id, name);
  const unrelatedPath = join(directory, "other.txt");
  await mkdir(directory, { recursive: true });
  await mkdir(dirname(neighborPath), { recursive: true });
  await writeFile(nativePath, data);
  await writeFile(legacyPath, "old");
  await writeFile(neighborPath, "neighbor");
  await writeFile(unrelatedPath, "unrelated");
  const metadata = { id_storage: id, dir_type: "public", name };

  assert.deepEqual(await storage.read(metadata), data);
  await storage.delete(metadata);
  await assert.rejects(access(nativePath), { code: "ENOENT" });
  await assert.rejects(access(legacyPath), { code: "ENOENT" });
  assert.equal(await readFile(neighborPath, "utf8"), "neighbor");
  assert.equal(await readFile(unrelatedPath, "utf8"), "unrelated");
});

test("deletes a valid native filename longer than the old Linux sibling could hold", legacyOnly, async (t) => {
  const { storage } = await fixture(t);
  const longFilename = "a".repeat(240) + ".txt";
  const { id: idStorage } = await storage.write("public", { originalname: longFilename, buffer: data });
  const metadata = { id_storage: idStorage, dir_type: "public", name: longFilename };

  assert.deepEqual(await storage.read(metadata), data);
  await storage.delete(metadata);
  await assert.rejects(storage.read(metadata), { code: "ENOENT" });
});

test("rejects path separators and parent traversal in metadata", async (t) => {
  const { storage } = await fixture(t);

  await assert.rejects(storage.write("public", { originalname: "../outside.txt", buffer: data }),
    /Invalid storage path segment/);
  for (const metadata of [
    { id_storage: "..", dir_type: "public", name },
    { id_storage: id, dir_type: "public", name: "..\\outside.txt" },
    { id_storage: id, dir_type: "../public", name },
  ]) {
    await assert.rejects(storage.read(metadata), /Invalid storage/);
    await assert.rejects(storage.delete(metadata), /Invalid storage/);
  }
});
