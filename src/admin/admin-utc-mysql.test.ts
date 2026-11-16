import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { applyMutation, commitMutation } from "./admin-persistence";
import type { AdminCommand, AdminContext, AdminMutationResult } from "./admin-protocol";

const uri = process.env["ADMIN_AUDIT_UTC_TEST_MYSQL_URL"];
test("files administrative Save/Apply receipts use UTC with a -03:00 MySQL session", { skip: !uri }, async () => {
  const address = new URL(uri!);
  assert.equal(address.hostname, "mysql-admin-audit-utc-20261116");
  assert.equal(address.pathname, "/admin_audit_utc_files_test");
  address.searchParams.set("connection_limit", "1");
  const db = new PrismaClient({ datasources: { db: { url: address.toString() } } });
  try {
    await db.$executeRawUnsafe("SET SESSION time_zone = '-03:00'");
    const clock = await db.$queryRawUnsafe<Array<{ offset_seconds: bigint }>>("SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) AS offset_seconds");
    assert.equal(Number(clock[0]!.offset_seconds), -10800);
    await db.$executeRawUnsafe("CREATE TABLE admin_operation_receipts (operation_id CHAR(36) NOT NULL PRIMARY KEY,request_hash VARCHAR(64) NOT NULL,result_json LONGTEXT NOT NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB");
    const context = { actor: { instance: "infotec", userId: 9, role: "ADMIN", name: "UTC fixture" } } as AdminContext;
    const command: AdminCommand = { action: "saveSettings", environment: "production", source: "files", tenant: "fixture", operationId: randomUUID(), changes: [] };
    const result: AdminMutationResult = { operationId: command.operationId!, state: "COMMITTED" };
    const assertUtc = async (id: string) => {
      const rows = await db.$queryRawUnsafe<Array<{ created_at: Date; age_us: bigint }>>("SELECT created_at, TIMESTAMPDIFF(MICROSECOND, created_at, UTC_TIMESTAMP(3)) AS age_us FROM admin_operation_receipts WHERE operation_id=?", id);
      assert.equal(rows.length, 1);
      assert.ok(Number(rows[0]!.age_us) >= 0 && Number(rows[0]!.age_us) < 5000000);
      assert.ok(Math.abs(rows[0]!.created_at.getTime() - Date.now()) < 5000);
    };
    await commitMutation(db, command, context, [], async () => result);
    await assertUtc(command.operationId!);
    const apply: AdminCommand = { ...command, action: "applySettings", operationId: randomUUID() };
    let effects = 0;
    await applyMutation(db, apply, context, async () => { effects++; await assertUtc(apply.operationId!); return { ...result, operationId: apply.operationId! }; });
    await assertUtc(apply.operationId!);
    await applyMutation(db, apply, context, async () => { effects++; throw new Error("must not replay"); });
    assert.equal(effects, 1);
  } finally { await db.$disconnect(); }
});
