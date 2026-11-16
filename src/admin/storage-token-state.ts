import type { Storage } from "@prisma/client";
import { AdminProtocolError } from "./admin-protocol";

export type AdminStorage = Storage & { token_enc?: string | null; tokenColumnAvailable?: boolean };
export interface RawStorageQuery { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> }
/** Read the additive field without replacing the production generated Prisma client. */
export async function withStorageTokens(db: RawStorageQuery, rows: Storage[]): Promise<AdminStorage[]> {
  if (!rows.length) return [];
  const columns = await db.$queryRawUnsafe<Array<{ available: number }>>(
    "SELECT 1 AS available FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='storages' AND COLUMN_NAME='token_enc' LIMIT 1");
  if (!columns.length) return rows.map(row => ({ ...row, token_enc: null, tokenColumnAvailable: false }));
  const encrypted = new Map<number, string | null>();
  // Bounded metadata-enriched reads; IDs and tenants originate from the owning model query.
  for (let offset = 0; offset < rows.length; offset += 100) {
    const batch = rows.slice(offset, offset + 100);
    const found = await db.$queryRawUnsafe<Array<{ id: number; token_enc: string | null }>>(
      `SELECT id,token_enc FROM storages WHERE ${batch.map(() => "(id=? AND instance=?)").join(" OR ")}`,
      ...batch.flatMap(row => [row.id, row.instance]));
    for (const row of found) encrypted.set(row.id, row.token_enc);
    if (found.length !== batch.length) throw new AdminProtocolError(409, "O armazenamento mudou durante a consulta. Recarregue.");
  }
  return rows.map(row => ({ ...row, token_enc: encrypted.get(row.id) ?? null, tokenColumnAvailable: true }));
}
