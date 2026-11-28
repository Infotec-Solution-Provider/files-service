import { test } from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import type { UpdateStorageDTO } from "../schemas/storage.schema";
import { updateStorageCompatibly } from "./storage-legacy-update";
import { openStorageToken, sealStorageToken } from "./storage-secrets";
import type { Storage as AdminStorage } from "@prisma/client";

const key = "ab".repeat(32); process.env["FILES_SECRETS_KEY"] = key;
const patch = (data: Record<string, unknown>) => data as UpdateStorageDTO;
function fixture(options: { encrypted?: boolean; fail?: boolean } = {}) {
  const encrypted = options.encrypted !== false;
  let row: AdminStorage = { id: 7, instance: "tenant-a", type: "client", client_url: "http://fixture.invalid", timeout: 10000, is_default: true, token: encrypted ? null : "old-plain", token_enc: encrypted ? sealStorageToken("old-protected", "tenant-a:storage:7") : null };
  let rawWrites = 0;
  const db = { $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
    let next = structuredClone(row);
    const tx = { storage: {
      findUnique: async () => ({ ...next }),
      update: async ({ data }: { data: Partial<AdminStorage> }) => {
        if (Object.hasOwn(data, "token_enc")) rawWrites++;
        next = { ...next, ...data };
        return { ...next };
      },
      updateMany: async () => ({ count: 0 }),
    } };
    const result = await work(tx);
    if (options.fail) throw new Error("transaction failed before commit");
    row = next; return result;
  } } as unknown as PrismaClient;
  return { db, row: () => row, writes: () => rawWrites };
}

test("legacy blank and omitted token preserve the protected credential while updating ordinary fields", async () => {
  process.env["FILES_SECRETS_KEY"] = key;
  for (const token of [undefined, "", "   "]) {
    const f = fixture(), previous = f.row().token_enc;
    await updateStorageCompatibly(f.db, 7, patch({ timeout: 12000, ...(token === undefined ? {} : { token }) }));
    assert.equal(f.row().timeout, 12000); assert.equal(f.row().token_enc, previous); assert.equal(f.writes(), 0);
  }
});
test("a legacy nonempty token replaces the protected token in the same transaction, without returning it", async () => {
  process.env["FILES_SECRETS_KEY"] = key;
  const f = fixture(), previous = f.row().token_enc;
  const result = await updateStorageCompatibly(f.db, 7, patch({ timeout: 13000, token: "new-private" }));
  assert.equal(f.row().timeout, 13000); assert.notEqual(f.row().token_enc, previous); assert.equal(f.row().token, null);
  assert.equal(openStorageToken(f.row().token_enc!, "tenant-a:storage:7"), "new-private"); assert.equal(f.writes(), 1);
  assert.equal(result.stored.token, null); assert.equal(result.stored.token_enc, null); assert.doesNotMatch(JSON.stringify(result.stored), /new-private/);
});
test("legacy row and credential updates roll back together on transaction failure", async () => {
  process.env["FILES_SECRETS_KEY"] = key;
  const f = fixture({ fail: true }), previous = structuredClone(f.row());
  await assert.rejects(updateStorageCompatibly(f.db, 7, patch({ timeout: 14000, token: "not-committed" })), /transaction failed/);
  assert.deepEqual(f.row(), previous); assert.equal(f.writes(), 1);
});
test("a legacy plaintext row supports replacement without a vault and a protected row rejects downgrade", async () => {
  process.env["FILES_SECRETS_KEY"] = key;
  const legacy = fixture({ encrypted: false });
  delete process.env["FILES_SECRETS_KEY"];
  await updateStorageCompatibly(legacy.db, 7, patch({ token: "new-legacy" }));
  assert.equal(legacy.row().token, "new-legacy"); assert.equal(legacy.writes(), 0);
  process.env["FILES_SECRETS_KEY"] = key; const protectedStorage = fixture(), previous = protectedStorage.row().token_enc;
  delete process.env["FILES_SECRETS_KEY"];
  await assert.rejects(updateStorageCompatibly(protectedStorage.db, 7, patch({ token: "cannot-downgrade" })), { statusCode: 503 });
  assert.equal(protectedStorage.row().token_enc, previous); assert.equal(protectedStorage.row().token, null);
  process.env["FILES_SECRETS_KEY"] = key;
});

test("moving a protected storage requires an explicit replacement bound to the new tenant", async () => {
  process.env["FILES_SECRETS_KEY"] = key;
  const f = fixture();
  await assert.rejects(updateStorageCompatibly(f.db, 7, patch({ instance: "tenant-b" })), { statusCode: 409 });
  assert.equal(f.row().instance, "tenant-a");
  await updateStorageCompatibly(f.db, 7, patch({ instance: "tenant-b", token: "moved-private" }));
  assert.equal(openStorageToken(f.row().token_enc!, "tenant-b:storage:7"), "moved-private");
});


test("maps the legacy DTO and ignores direct attempts to overwrite the vault column", async () => {
  process.env["FILES_SECRETS_KEY"] = key;
  const f = fixture(), original = f.row().token_enc;
  await updateStorageCompatibly(f.db, 7, patch({ isDefault: false, details: { url: "http://fixture.invalid/new" }, token_enc: "ignored" }));
  assert.equal(f.row().is_default, false);
  assert.equal(f.row().client_url, "http://fixture.invalid/new");
  assert.equal(f.row().token_enc, original);
});
