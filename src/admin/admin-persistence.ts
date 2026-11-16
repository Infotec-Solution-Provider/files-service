import type { Prisma, PrismaClient } from "@prisma/client";
import { AdminProtocolError, canonical, requestFingerprint, type AdminCommand, type AdminContext, type AdminMutationResult } from "./admin-protocol";

export type AdminTransaction = Prisma.TransactionClient;
type ReceiptRow = { request_hash: string; result_json: string };
interface ReceiptEnvelope { actor: { instance: string; userId: number }; tenant: string; source: string; target: unknown; result: AdminMutationResult }
function envelope(command: AdminCommand, context: AdminContext, result: unknown): string {
  return canonical({ actor: { instance: context.actor.instance, userId: context.actor.userId }, tenant: command.tenant ?? "", source: command.source ?? "", target: command.target ?? null, result });
}
function unwrap(row: ReceiptRow, command: AdminCommand, context: AdminContext): AdminMutationResult {
  const stored = JSON.parse(row.result_json) as ReceiptEnvelope;
  if (stored.actor?.instance !== context.actor.instance || stored.actor.userId !== context.actor.userId || stored.tenant !== command.tenant || stored.source !== command.source || canonical(stored.target) !== canonical(command.target ?? null)) throw new AdminProtocolError(409, "O recibo pertence a outro ator ou recurso.");
  return stored.result;
}

export async function preflight(db: Pick<AdminTransaction, "$queryRawUnsafe">, tables: string[]): Promise<void> {
  const rows = await db.$queryRawUnsafe<Array<{ TABLE_NAME: string; ENGINE: string }>>(
    "SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (" + tables.map(() => "?").join(",") + ")", ...tables);
  if (tables.some(table => !rows.some(row => row.TABLE_NAME === table && row.ENGINE?.toLowerCase() === "innodb"))) {
    throw new AdminProtocolError(503, "O banco precisa do preflight e das migrações administrativas antes desta operação.");
  }
}

export async function getReceipt(db: Pick<AdminTransaction, "$queryRawUnsafe">, command: AdminCommand, context: AdminContext): Promise<AdminMutationResult | { found: false }> {
  await preflight(db, ["admin_operation_receipts"]);
  const rows = await db.$queryRawUnsafe<ReceiptRow[]>("SELECT request_hash, result_json FROM admin_operation_receipts WHERE operation_id = ?", command.operationId);
  if (!rows[0]) return { found: false };
  return unwrap(rows[0], command, context);
}

export async function replayMutation(db: Pick<AdminTransaction, "$queryRawUnsafe">, command: AdminCommand, context: AdminContext): Promise<AdminMutationResult | undefined> {
  await preflight(db, ["admin_operation_receipts"]);
  const rows = await db.$queryRawUnsafe<ReceiptRow[]>("SELECT request_hash, result_json FROM admin_operation_receipts WHERE operation_id = ?", command.operationId);
  if (!rows[0]) return undefined;
  if (rows[0].request_hash !== requestFingerprint(command)) throw new AdminProtocolError(409, "A operação já foi usada com outro conteúdo.");
  return unwrap(rows[0], command, context);
}

/** External/in-memory application is not ACID. A durable intent prevents retry after response loss or process death. */
export async function applyMutation(db: PrismaClient, command: AdminCommand, context: AdminContext, effect: () => Promise<AdminMutationResult>): Promise<unknown> {
  const previous = await replayMutation(db, command, context);
  if (previous) return previous;
  const intent = { operationId: command.operationId!, state: "UNKNOWN", message: "Aplicação iniciada; confirme o resultado antes de uma nova operação." };
  try { await db.$executeRawUnsafe("INSERT INTO admin_operation_receipts (operation_id, request_hash, result_json, created_at) VALUES (?, ?, ?, UTC_TIMESTAMP(3))", command.operationId, requestFingerprint(command), envelope(command, context, intent)); }
  catch (error) {
    if ((error as { code?: string }).code === "P2010") { const existing = await replayMutation(db, command, context); if (existing) return existing; }
    throw error;
  }
  try {
    const result = await effect();
    const updated = await db.$executeRawUnsafe("UPDATE admin_operation_receipts SET result_json = ? WHERE operation_id = ? AND request_hash = ?", envelope(command, context, result), command.operationId, requestFingerprint(command));
    if (updated !== 1) throw new Error("Application receipt was not persisted");
    return result;
  } catch { return intent; }
}

/** The receipt and configuration are committed in the owner's database together. No retry on uncertain COMMIT. */
export async function commitMutation(db: PrismaClient, command: AdminCommand, context: AdminContext, tables: string[], change: (tx: AdminTransaction) => Promise<AdminMutationResult>): Promise<AdminMutationResult> {
  if (!command.operationId) throw new AdminProtocolError(400, "Informe a operação.");
  await preflight(db, ["admin_operation_receipts", ...tables]);
  const hash = requestFingerprint(command);
  try {
    return await db.$transaction(async tx => {
      const previous = await tx.$queryRawUnsafe<ReceiptRow[]>("SELECT request_hash, result_json FROM admin_operation_receipts WHERE operation_id = ? FOR UPDATE", command.operationId);
      if (previous[0]) {
        if (previous[0].request_hash !== hash) throw new AdminProtocolError(409, "A operação já foi usada com outro conteúdo.");
        return unwrap(previous[0], command, context);
      }
      const result = await change(tx);
      await tx.$executeRawUnsafe("INSERT INTO admin_operation_receipts (operation_id, request_hash, result_json, created_at) VALUES (?, ?, ?, UTC_TIMESTAMP(3))", command.operationId, hash, envelope(command, context, result));
      return result;
    }, { isolationLevel: "Serializable", maxWait: 5000, timeout: 15000 });
  } catch (error) {
    if (error instanceof AdminProtocolError) throw error;
    if (["P2034", "P2002"].includes(String((error as { code?: string }).code))) throw new AdminProtocolError(409, "Outra operação alterou a configuração. Consulte o recibo e recarregue.");
    throw error;
  }
}

export function requireTenant(command: AdminCommand): string {
  if (!command.tenant || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,29}$/.test(command.tenant)) throw new AdminProtocolError(400, "Informe um tenant válido.");
  return command.tenant;
}
