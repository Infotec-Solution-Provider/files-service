import type { PrismaClient, Storage } from "@prisma/client";
import type { UpdateStorageDTO } from "../schemas/storage.schema";
import { AdminProtocolError } from "./admin-protocol";
import { openStorageToken, sealStorageToken, storageSecretsConfigured } from "./storage-secrets";
import { withStorageTokens } from "./storage-token-state";

/** Preserve the legacy service's accepted data without exposing an extra public DTO field. */
export async function updateStorageCompatibly(db: PrismaClient, id: number, data: UpdateStorageDTO) {
  return db.$transaction(async tx => {
    const previous = await tx.storage.findUnique({ where: { id } });
    if (!previous) throw new Error(`Storage with id ${id} not found`);
    const before = (await withStorageTokens(tx, [previous]))[0]!;
    const mutation = { ...data } as typeof data & { token?: string | null };
    const supplied = (data as Record<string, unknown>)["token"];
    if (supplied !== undefined && supplied !== null && typeof supplied !== "string") throw new AdminProtocolError(400, "Credencial de armazenamento inválida.");
    const replacement = typeof supplied === "string" && supplied.trim().length ? supplied : undefined;
    if (replacement && replacement.length > 4096) throw new AdminProtocolError(400, "Credencial de armazenamento inválida.");
    // Blank fields are not an explicit removal command, including SDK callers.
    delete mutation.token;
    const encrypt = replacement !== undefined && before.tokenColumnAvailable !== false && storageSecretsConfigured();
    if (replacement !== undefined && before.token_enc && !encrypt) throw new AdminProtocolError(503, "O cofre precisa estar disponível para substituir uma credencial protegida.");
    if (replacement !== undefined) mutation.token = encrypt ? null : replacement;
    if (data.isDefault) await tx.storage.updateMany({ where: { instance: previous.instance, is_default: true }, data: { is_default: false } });
    const updated = await tx.storage.update({ where: { id }, data: mutation });
    if (before.token_enc && updated.instance !== previous.instance && replacement === undefined)
      throw new AdminProtocolError(409, "A mudança de tenant de um armazenamento protegido exige nova credencial.");
    if (encrypt) {
      const changed = await tx.$executeRawUnsafe("UPDATE storages SET token=NULL,token_enc=? WHERE id=? AND instance=?", sealStorageToken(replacement!, `${updated.instance}:storage:${id}`), id, updated.instance);
      if (changed !== 1) throw new AdminProtocolError(409, "O armazenamento mudou durante a gravação.");
    }
    const active = (await withStorageTokens(tx, [updated]))[0]!;
    if (active.token_enc) openStorageToken(active.token_enc, `${active.instance}:storage:${active.id}`);
    // Do not echo a submitted credential from the service result.
    const stored: Storage = replacement !== undefined ? { ...updated, token: null } : updated;
    return { stored, active };
  }, { isolationLevel: "Serializable", maxWait: 5000, timeout: 15000 });
}
