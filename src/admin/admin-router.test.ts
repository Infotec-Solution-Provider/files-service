import { test } from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import type { AdminStorage as Storage } from "./storage-token-state";
import { createStorageAdminAdapter, storageSnapshot } from "./admin-router";
import { openStorageToken, sealStorageToken } from "./storage-secrets";
import type { AdminCommand, AdminContext, AdminMutationResult, AdminSnapshot } from "./admin-protocol";

process.env["ADMIN_REVISION_KEY"] = "fixture-key-at-least-thirty-two-characters";
process.env["FILES_SECRETS_KEY"] = "aa".repeat(32);
const context = { actor: { instance: "infotec", userId: 9, role: "ADMIN", name: "Admin" } } as AdminContext;
const base = (extra: Partial<AdminCommand> = {}): AdminCommand => ({ action: "getSettings", environment: "homolog", tenant: "acme", source: "storage", ...extra });
const initial: Storage[] = [{ id: 1, instance: "acme", type: "client", client_url: "http://127.0.0.1:3001", timeout: 10000, token: "legacy-secret", token_enc: null, is_default: true }, { id: 2, instance: "other", type: "server", client_url: null, timeout: null, token: null, token_enc: null, is_default: true }];
function fixture(options: { tokenColumnAvailable?: boolean; failReceipt?: boolean } = {}) {
  let rows = structuredClone(initial), receipts = new Map<string, { request_hash: string; result_json: string }>();
  const operations = (state: { rows: Storage[]; receipts: typeof receipts }) => ({
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => sql.includes("information_schema.COLUMNS") ? options.tokenColumnAvailable === false ? [] : [{ available: 1 }] : sql.startsWith("SELECT id,token_enc") ? state.rows.filter(row => params.some((value, index) => index % 2 === 0 && row.id === value && row.instance === params[index + 1])).map(row => ({ id: row.id, token_enc: row.token_enc })) : sql.includes("information_schema") ? params.map(TABLE_NAME => ({ TABLE_NAME, ENGINE: "InnoDB" })) : state.receipts.has(String(params[0])) ? [state.receipts.get(String(params[0]))] : [],
    $executeRawUnsafe: async (sql: string, first: string, second: string, third: string) => {
      if (sql.startsWith("UPDATE storages")) { state.rows = state.rows.map(row => row.id === Number(second) && row.instance === third ? { ...row, token: null, token_enc: first } : row); return 1; }
      if (sql.startsWith("INSERT")) { if (options.failReceipt) throw new Error("receipt persistence failed"); state.receipts.set(first, { request_hash: second, result_json: third }); }
      else state.receipts.set(second, { request_hash: third, result_json: first });
      return 1;
    },
    storage: {
      findMany: async ({ where }: { where: { instance: string } }) => state.rows.filter(row => row.instance === where.instance),
      updateMany: async ({ where, data }: { where: { instance: string; id: { not: number } }; data: Partial<Storage> }) => { state.rows = state.rows.map(row => row.instance === where.instance && row.id !== where.id.not ? { ...row, ...data } : row); return { count: 1 }; },
      update: async ({ where, data }: { where: { id: number }; data: Partial<Storage> }) => { state.rows = state.rows.map(row => row.id === where.id ? { ...row, ...data } : row); return state.rows.find(row => row.id === where.id); },
    },
  });
  const current = () => ({ rows, receipts });
  const db = { get storage() { return operations(current()).storage; },
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => operations(current()).$queryRawUnsafe(sql, ...params),
    $executeRawUnsafe: async (sql: string, a: string, b: string, c: string) => operations(current()).$executeRawUnsafe(sql, a, b, c),
    $transaction: async (effect: (tx: unknown) => Promise<unknown>) => { const state = { rows: structuredClone(rows), receipts: new Map(receipts) }; const result = await effect(operations(state)); rows = state.rows; receipts = state.receipts; return result; },
  } as unknown as PrismaClient;
  return { db, rows: () => rows.filter(row => row.instance === "acme") };
}

test("storage secrets are authenticated to tenant/resource and snapshots redact legacy URL credentials", () => {
  const box = sealStorageToken("private-token", "acme:storage:1");
  assert.equal(openStorageToken(box, "acme:storage:1"), "private-token");
  assert.throws(() => openStorageToken(box, "other:storage:1"));
  const rows = [{ ...initial[0]!, client_url: "https://private-user:private-password@example.test/?token=private-token", token_enc: box }];
  const result = storageSnapshot(base(), rows, false);
  assert.deepEqual(result.secrets, { token: { configured: true } });
  assert.doesNotMatch(JSON.stringify(result), /private-token|private-user|private-password|legacy-secret/);
  assert.ok(result.catalog.every(field => field.canReset === false));
});
test("storage save is pending, encrypts only the changed token, and does not affect another tenant", async () => {
  const f = fixture(); let applications = 0;
  const adapter = createStorageAdminAdapter(f.db, async () => { applications++; }, () => false);
  const before = await adapter(base(), context) as AdminSnapshot;
  const result = await adapter(base({ action: "saveSettings", operationId: "10000000-0000-4000-8000-000000000001", revision: before.revision, changes: [{ key: "token", action: "set", value: "new-private-token" }] }), context) as AdminMutationResult;
  assert.equal(result.application?.state, "pending"); assert.equal(applications, 0);
  assert.equal(f.rows()[0]?.token, null);
  assert.match(f.rows()[0]!.token_enc!, /^v1\./);
  assert.equal(openStorageToken(f.rows()[0]!.token_enc!, "acme:storage:1"), "new-private-token");
  assert.doesNotMatch(JSON.stringify(result), /new-private-token|legacy-secret/);
  await assert.rejects(adapter(base({ target: { resourceId: 2 } }), context), { statusCode: 404 });
});
test("apply records an intent and returns UNKNOWN without retry when cache application fails", async () => {
  const f = fixture(); let applications = 0;
  const adapter = createStorageAdminAdapter(f.db, async () => { applications++; throw new Error("cache failed"); }, () => false);
  const before = await adapter(base(), context) as AdminSnapshot;
  const operation = base({ action: "applySettings", operationId: "10000000-0000-4000-8000-000000000002", revision: before.revision });
  assert.equal((await adapter(operation, context) as { state: string }).state, "UNKNOWN");
  assert.equal((await adapter(operation, context) as { state: string }).state, "UNKNOWN");
  assert.equal(applications, 1);
  assert.equal((await adapter(base({ action: "getReceipt", operationId: operation.operationId! }), context) as { state: string }).state, "UNKNOWN");
});
test("apply is COMMITTED only after the live cache matches persisted configuration", async () => {
  const f = fixture(); let applied = false;
  const adapter = createStorageAdminAdapter(f.db, async () => { applied = true; }, () => applied);
  const before = await adapter(base(), context) as AdminSnapshot;
  const operation = base({ action: "applySettings", operationId: "10000000-0000-4000-8000-000000000003", revision: before.revision });
  assert.equal((await adapter(operation, context) as { state: string }).state, "COMMITTED");
  assert.equal((await adapter(base(), context) as AdminSnapshot).application?.state, "applied");
});

test("an absent additive token column keeps ordinary reads and edits working but refuses secret writes", async () => {
  const f = fixture({ tokenColumnAvailable: false });
  const adapter = createStorageAdminAdapter(f.db, async () => assert.fail("save cannot apply clients"), () => false);
  const before = await adapter(base(), context) as AdminSnapshot;
  assert.ok(before.catalog.find(field => field.key === "token")?.unavailableReason);
  assert.equal(before.secrets?.["token"]?.configured, true);
  const changed = await adapter(base({ action: "saveSettings", operationId: "10000000-0000-4000-8000-000000000004", revision: before.revision, changes: [{ key: "timeout", action: "set", value: 12000 }] }), context) as AdminMutationResult;
  assert.equal(f.rows()[0]?.timeout, 12000); assert.equal(f.rows()[0]?.token, "legacy-secret");
  await assert.rejects(adapter(base({ action: "saveSettings", operationId: "10000000-0000-4000-8000-000000000005", revision: changed.revision!, changes: [{ key: "token", action: "set", value: "new-secret" }] }), context), { statusCode: 503 });
  assert.equal(f.rows()[0]?.token, "legacy-secret");
});

test("raw additive token mutation rolls back with the same transaction when receipt persistence fails", async () => {
  const f = fixture({ failReceipt: true });
  const adapter = createStorageAdminAdapter(f.db, async () => assert.fail("save cannot apply clients"), () => false);
  const before = await adapter(base(), context) as AdminSnapshot;
  await assert.rejects(adapter(base({ action: "saveSettings", operationId: "10000000-0000-4000-8000-000000000006", revision: before.revision, changes: [{ key: "token", action: "set", value: "not-committed-secret" }] }), context), /receipt persistence failed/);
  assert.equal(f.rows()[0]?.token, "legacy-secret"); assert.equal(f.rows()[0]?.token_enc, null);
});
