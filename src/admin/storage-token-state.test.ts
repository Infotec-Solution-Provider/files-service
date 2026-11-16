import { test } from "node:test";
import assert from "node:assert/strict";
import { withStorageTokens, type AdminStorage, type RawStorageQuery } from "./storage-token-state";

const row: AdminStorage = { id: 7, instance: "tenant-a", type: "client", client_url: "http://fixture.invalid", timeout: 10000, token: "legacy", is_default: true };
test("missing schema never projects token_enc; schema changes produce explicit capability state", async () => {
  let projections = 0;
  const absent = { $queryRawUnsafe: async () => [] } as RawStorageQuery;
  const before = await withStorageTokens(absent, [row]);
  assert.equal(before[0]?.tokenColumnAvailable, false); assert.equal(before[0]?.token, "legacy");
  const present = { $queryRawUnsafe: async (statement: string, ...bindings: unknown[]) => {
    if (statement.includes("information_schema.COLUMNS")) return [{ available: 1 }];
    projections++; assert.deepEqual(bindings, [7, "tenant-a"]); assert.ok(statement.includes("id=? AND instance=?"));
    return [{ id: 7, token_enc: "ciphertext-fixture" }];
  } } as RawStorageQuery;
  const after = await withStorageTokens(present, [row]);
  assert.equal(projections, 1); assert.equal(after[0]?.tokenColumnAvailable, true); assert.equal(after[0]?.token_enc, "ciphertext-fixture");
});
test("database errors propagate and a missing target is a conflict, never a secret fallback", async () => {
  const failure = new Error("metadata unavailable");
  await assert.rejects(withStorageTokens({ $queryRawUnsafe: async () => { throw failure; } }, [row]), error => error === failure);
  const removed = { $queryRawUnsafe: async (statement: string) => statement.includes("information_schema.COLUMNS") ? [{ available: 1 }] : [] } as RawStorageQuery;
  await assert.rejects(withStorageTokens(removed, [row]), { statusCode: 409 });
});
