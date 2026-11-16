import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { createStorageAdminAdapter } from "./admin-router";
import { openStorageToken } from "./storage-secrets";
import type { AdminCommand, AdminContext, AdminSnapshot } from "./admin-protocol";
import { withStorageTokens } from "./storage-token-state";

const url = process.env["ADMIN_TEST_MYSQL_URL"];
test("storage MySQL: encrypted token and atomic receipt; save stays pending", { skip: !url }, async () => {
  const address = new URL(url!);
  assert.equal(address.hostname, "127.0.0.1"); assert.equal(address.port, "13379"); assert.equal(address.pathname, "/admin_integrations_files");
  const ddl = (statement: string) => execFileSync("docker", ["exec", "infotec-admin-integrations-20261111", "mysql", "--user=root", "--password=fixture-admin-local-only", `--database=${address.pathname.slice(1)}`, "--execute", statement], { stdio: "pipe" });
  process.env["ADMIN_REVISION_KEY"] = "fixture-revision-key-at-least-thirty-two-bytes"; process.env["FILES_SECRETS_KEY"] = "ab".repeat(32);
  const db = new PrismaClient({ datasources: { db: { url: url! } } });
  const tenant = `test_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const actor = { actor: { instance: "infotec", userId: 9, role: "ADMIN", name: "Fixture" } } as AdminContext;
  let applications = 0;
  const adapter = createStorageAdminAdapter(db, async () => { applications++; }, () => false);
  const read: AdminCommand = { action: "getSettings", environment: "homolog", source: "storage", tenant };
  try {
    await db.$executeRawUnsafe("CREATE TABLE IF NOT EXISTS admin_operation_receipts (operation_id CHAR(36) NOT NULL PRIMARY KEY, request_hash VARCHAR(64) NOT NULL, result_json LONGTEXT NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB");
    const storage = await db.storage.create({ data: { instance: tenant, type: "client", client_url: "http://127.0.0.1:9", timeout: 10000, token: "legacy", is_default: true } });
    const before = await adapter(read, actor) as AdminSnapshot;
    const save: AdminCommand = { ...read, action: "saveSettings", operationId: randomUUID(), revision: before.revision, changes: [{ key: "token", action: "set", value: "new-private-token" }] };
    const result = await adapter(save, actor) as { application: { state: string } };
    assert.equal(result.application.state, "pending"); assert.equal(applications, 0);
    const saved = (await withStorageTokens(db, [await db.storage.findUniqueOrThrow({ where: { id: storage.id } })]))[0]!;
    assert.equal(saved.token, null); assert.equal(openStorageToken(saved.token_enc!, `${tenant}:storage:${storage.id}`), "new-private-token");
    assert.doesNotMatch(JSON.stringify(result), /new-private-token|legacy/);
    assert.deepEqual(await adapter({ ...read, action: "getReceipt", operationId: save.operationId! }, actor), result);
    ddl("CREATE TRIGGER admin_fixture_fail_receipt BEFORE INSERT ON admin_operation_receipts FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture_receipt_rollback'");
    try {
      await assert.rejects(adapter({ ...save, operationId: randomUUID(), revision: (await adapter(read, actor) as AdminSnapshot).revision, changes: [{ key: "timeout", action: "set", value: 20000 }] }, actor));
      assert.equal((await db.storage.findUniqueOrThrow({ where: { id: storage.id } })).timeout, 10000);
    } finally { ddl("DROP TRIGGER admin_fixture_fail_receipt"); }
  } finally { await db.$disconnect(); }
});
