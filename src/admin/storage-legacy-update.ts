import type { PrismaClient, Storage } from "@prisma/client";
import type { UpdateStorageDTO } from "../schemas/storage.schema";
import { AdminProtocolError } from "./admin-protocol";
import { openStorageToken, sealStorageToken, storageSecretsConfigured } from "./storage-secrets";

/** Preserve the legacy service's accepted data without exposing an extra public DTO field. */
export async function updateStorageCompatibly(db: PrismaClient, id: number, data: UpdateStorageDTO) {
  return db.$transaction(async tx => {
    const previous = await tx.storage.findUnique({ where: { id } });
    if (!previous) throw new Error(`Storage with id ${id} not found`);
    const legacy = data as UpdateStorageDTO & Partial<Pick<Storage, "client_url" | "is_default" | "timeout" | "token">>;
    const mutation: Partial<Pick<Storage, "instance" | "type" | "client_url" | "is_default" | "timeout" | "token">> = {};
    if (data.instance !== undefined) mutation.instance = data.instance;
    if (data.type !== undefined) mutation.type = data.type;
    const url = data.details?.url ?? legacy.client_url;
    if (url !== undefined) mutation.client_url = url;
    const defaultStorage = data.isDefault ?? legacy.is_default;
    if (defaultStorage !== undefined) mutation.is_default = defaultStorage;
    if (legacy.timeout !== undefined) mutation.timeout = legacy.timeout;
    const supplied = legacy.token;
    if (supplied !== undefined && supplied !== null && typeof supplied !== "string") throw new AdminProtocolError(400, "Credencial de armazenamento inválida.");
    const replacement = typeof supplied === "string" && supplied.trim().length ? supplied : undefined;
    if (replacement && replacement.length > 4096) throw new AdminProtocolError(400, "Credencial de armazenamento inválida.");
    // Blank fields are not an explicit removal command, including SDK callers.
    const encrypt = replacement !== undefined && storageSecretsConfigured();
    if (replacement !== undefined && previous.token_enc && !encrypt) throw new AdminProtocolError(503, "O cofre precisa estar disponível para substituir uma credencial protegida.");
    if (replacement !== undefined) mutation.token = encrypt ? null : replacement;
    const instance = data.instance ?? previous.instance;
    if (previous.token_enc && instance !== previous.instance && replacement === undefined)
      throw new AdminProtocolError(409, "A mudança de tenant de um armazenamento protegido exige nova credencial.");
    const tokenFields = encrypt && replacement !== undefined
      ? { token_enc: sealStorageToken(replacement, `${instance}:storage:${id}`), token: null }
      : {};
    if (mutation.is_default || (instance !== previous.instance && (mutation.is_default ?? previous.is_default))) await tx.storage.updateMany({ where: { instance, is_default: true }, data: { is_default: false } });
    const active = await tx.storage.update({ where: { id }, data: { ...mutation, ...tokenFields } });
    if (active.token_enc) openStorageToken(active.token_enc, `${active.instance}:storage:${active.id}`);
    // Do not echo a submitted credential from the service result.
    const stored: Storage = { ...active, token: null, token_enc: null };
    return { stored, active };
  }, { isolationLevel: "Serializable", maxWait: 5000, timeout: 15000 });
}
