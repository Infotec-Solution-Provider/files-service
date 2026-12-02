import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import axios from "axios";
import type { PrismaClient, Storage } from "@prisma/client";
import { createStorageAdminAdapter, storageSnapshot } from "./admin-router";
import { openStorageToken, sealStorageToken } from "./storage-secrets";
import type { AdminCommand, AdminContext, AdminMutationResult, AdminSnapshot } from "./admin-protocol";
import ClientStorage from "../classes/storage-instance/client-storage-instance";
import { probeStorageAgent } from "../services/storage-agent-health";
import { readFilesHealth } from "./storage-health";

process.env["ADMIN_REVISION_KEY"] = "fixture-key-at-least-thirty-two-characters";
process.env["FILES_SECRETS_KEY"] = "aa".repeat(32);
const context = { actor: { instance: "infotec", userId: 9, role: "ADMIN", name: "Admin" } } as AdminContext;
const base = (extra: Partial<AdminCommand> = {}): AdminCommand => ({ action: "getSettings", environment: "homolog", tenant: "acme", source: "storage", ...extra });
const initial: Storage[] = [{ id: 1, instance: "acme", type: "client", client_url: "http://127.0.0.1:3001", timeout: 10000, token: "legacy-secret", token_enc: null, is_default: true }, { id: 2, instance: "other", type: "server", client_url: null, timeout: null, token: null, token_enc: null, is_default: true }];
function fixture() {
  let rows = structuredClone(initial), receipts = new Map<string, { request_hash: string; result_json: string }>();
  const operations = (state: { rows: Storage[]; receipts: typeof receipts }) => ({
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => sql.includes("information_schema") ? params.map(TABLE_NAME => ({ TABLE_NAME, ENGINE: "InnoDB" })) : state.receipts.has(String(params[0])) ? [state.receipts.get(String(params[0]))] : [],
    $executeRawUnsafe: async (sql: string, first: string, second: string, third: string) => {
      if (sql.startsWith("INSERT")) state.receipts.set(first, { request_hash: second, result_json: third });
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
test("files remain available when tenant agents are inactive or have no compatible health response", async t => {
  const handler = createServer((req, res) => {
    assert.equal(req.headers.authorization, "private-test-token");
    assert.equal(req.url, "/api/health");
    res.setHeader("Content-Type", "application/json");
    res.writeHead(503).end(JSON.stringify({ service: "storage-client", version: 1, database: "failed", directory: "ok", path: "private-local-path" }));
  });
  handler.listen(0, "127.0.0.1");
  t.after(() => { handler.close(); });
  await once(handler, "listening");
  const address = handler.address();
  assert.ok(address && typeof address !== "string");
  const target = axios.create({ baseURL: `http://127.0.0.1:${address.port}`, headers: { authorization: "private-test-token" } });
  const active = new ClientStorage(initial[0]!, target);
  const result = await readFilesHealth(fixture().db, "acme", () => ({ defaultStorage: active, clients: [active] }));
  assert.equal(result.service.status, "ok");
  assert.equal(result.defaultStorage.status, "ok");
  assert.deepEqual(result.agents.map(agent => agent.id), [1]);
  assert.equal(result.agents[0]?.process.status, "ok");
  assert.equal(result.agents[0]?.readiness.reason, "storage_database_unavailable");
  assert.doesNotMatch(JSON.stringify(result), /private-|127\.0\.0\.1/);
  const inactive = await readFilesHealth(fixture().db, "acme", () => ({ defaultStorage: undefined, clients: [] }));
  assert.equal(inactive.service.status, "ok");
  assert.equal(inactive.defaultStorage.reason, "default_storage_inactive");
  assert.equal(inactive.agents[0]?.process.reason, "storage_agent_inactive");
});
test("agent probe keeps legacy, invalid, refused, and missing credentials distinct", async t => {
  let status = 404;
  const handler = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.writeHead(status).end(JSON.stringify({ service: "unrelated" }));
  });
  handler.listen(0, "127.0.0.1");
  t.after(() => { handler.close(); });
  await once(handler, "listening");
  const address = handler.address();
  assert.ok(address && typeof address !== "string");
  const baseURL = `http://127.0.0.1:${address.port}`;
  const target = axios.create({ baseURL, headers: { authorization: "test-credential" } });
  assert.equal((await probeStorageAgent(axios.create({ baseURL }))).process.reason, "storage_probe_not_configured");
  assert.equal((await probeStorageAgent(target)).process.reason, "storage_probe_unavailable");
  status = 401;
  assert.equal((await probeStorageAgent(target)).process.reason, "storage_probe_unauthorized");
  status = 200;
  assert.equal((await probeStorageAgent(target)).process.reason, "storage_probe_invalid");
  await new Promise<void>(resolve => handler.close(() => resolve()));
  assert.equal((await probeStorageAgent(target)).process.reason, "storage_agent_unreachable");
});
