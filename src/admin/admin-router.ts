import { Router } from "express";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import { withStorageTokens, type AdminStorage as Storage } from "./storage-token-state";
import prisma from "../services/prisma.service";
import storages from "../services/storages.service";
import { sealStorageToken } from "./storage-secrets";
import { AdminProtocolError, createAdminHandler, opaqueRevision, requireRevision, type AdminCommand, type AdminContext, type AdminDiff, type AdminSetting, type AdminSnapshot, type Json } from "./admin-protocol";
import { applyMutation, commitMutation, getReceipt, replayMutation, requireTenant } from "./admin-persistence";

export const storageCatalog: AdminSetting[] = [
  { key: "type", label: "Tipo de armazenamento", type: "enum", options: [{ label: "Servidor", value: "server" }, { label: "Cliente Windows", value: "client" }], description: "Alterar a configuração não move arquivos existentes.", category: "Arquivos", applyMode: "reload" },
  { key: "client_url", label: "URL do storage-client", type: "string", description: "Endereço HTTP/HTTPS do agente do tenant, sem credenciais na URL.", category: "Arquivos", applyMode: "reload" },
  { key: "timeout", label: "Tempo limite", type: "number", unit: "ms", min: 1000, max: 300000, description: "Tempo limite de acesso ao agente.", category: "Arquivos", applyMode: "reload" },
  { key: "is_default", label: "Armazenamento padrão", type: "boolean", description: "Seleciona o destino para novos arquivos deste tenant.", category: "Arquivos", applyMode: "reload" },
  { key: "token", label: "Token do storage-client", type: "secret", description: "Novos tokens ficam cifrados. Deixe sem alteração para preservar o token.", category: "Arquivos", applyMode: "reload" },
].map(field => ({ ...field, canReset: false })) as AdminSetting[];
const schema = z.object({ type: z.enum(["server", "client"]), client_url: z.string().url().nullable(), timeout: z.number().int().min(1000).max(300000).nullable(), is_default: z.boolean() }).strict();
export function selectStorage(command: AdminCommand, rows: Storage[]): Storage | undefined {
  const id = command.target?.resourceId;
  if (id === undefined) return rows.find(row => row.is_default) ?? rows[0];
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw new AdminProtocolError(400, "Selecione um armazenamento válido.");
  const row = rows.find(item => item.id === Number(id));
  if (!row) throw new AdminProtocolError(404, "O armazenamento não pertence ao tenant selecionado.");
  return row;
}
export function storageSnapshot(command: AdminCommand, rows: Storage[], applied: boolean): AdminSnapshot {
  const tenant = requireTenant(command), row = selectStorage(command, rows), values: Record<string, Json> = {};
  if (row) {
    let safeUrl = row.client_url ?? "";
    try { const url = new URL(safeUrl); url.username = ""; url.password = ""; for (const key of [...url.searchParams.keys()]) if (/token|key|secret|password|authorization/i.test(key)) url.searchParams.delete(key); safeUrl = url.toString(); } catch { safeUrl = ""; }
    Object.assign(values, { type: row.type, client_url: safeUrl, timeout: row.timeout ?? 10000, is_default: row.is_default });
  }
  const catalog = storageCatalog.map(field => field.key === "token" && row?.tokenColumnAvailable === false
    ? { ...field, unavailableReason: "A coluna protegida de credenciais ainda não foi preparada neste banco." } : { ...field });
  return { source: "storage", tenant, ...(row ? { target: { resourceId: row.id } } : {}), revision: opaqueRevision({ source: "storage", tenant, resourceId: row?.id ?? null }, rows), catalog, values,
    secrets: { token: { configured: Boolean(row?.token_enc || row?.token) } }, resources: rows.map(item => ({ id: item.id, label: `${item.id} · ${item.type}${item.is_default ? " · padrão" : ""}` })),
    ...(row ? {} : { unavailableReason: "Nenhum armazenamento cadastrado para este tenant." }), application: { state: applied ? "applied" : "pending", message: "Aplicar recarrega apenas os clientes de armazenamento deste tenant; não move arquivos." } };
}
export function createStorageAdminAdapter(db: PrismaClient = prisma, apply = (tenant: string) => storages.applyTenant(tenant), matches = (tenant: string, rows: Storage[]) => storages.stateMatches(tenant, rows)) {
  const read = async (tenant: string) => withStorageTokens(db, await db.storage.findMany({ where: { instance: tenant }, orderBy: { id: "asc" } }));
  return async (command: AdminCommand, context: AdminContext): Promise<unknown> => {
    if (command.action === "getReceipt") return getReceipt(db, command, context);
    const tenant = requireTenant(command);
    if (command.source !== "storage") throw new AdminProtocolError(400, "Fonte de arquivos inválida.");
    if (command.action === "saveSettings" || command.action === "applySettings") { const previous = await replayMutation(db, command, context); if (previous) return previous; }
    if (command.target?.scope && command.target.scope !== "INSTANCE") throw new AdminProtocolError(400, "O armazenamento pertence ao tenant.");
    const rows = await read(tenant), snapshot = storageSnapshot(command, rows, matches(tenant, rows));
    if (command.action === "getSettings") return snapshot;
    if (command.action === "getTargets") return { targets: snapshot.resources ?? [] };
    if (command.action === "applySettings") {
      if (!rows.length) throw new AdminProtocolError(409, "Cadastre o armazenamento antes de aplicar seus parâmetros.");
      requireRevision(command.revision, snapshot.revision);
      return applyMutation(db, command, context, async () => {
        // Recheck after the durable intent, before any cache replacement.
        requireRevision(command.revision, storageSnapshot(command, await read(tenant), false).revision);
        await apply(tenant);
        const afterRows = await read(tenant), after = storageSnapshot(command, afterRows, matches(tenant, afterRows));
        requireRevision(command.revision, after.revision);
        if (after.application?.state !== "applied") throw new AdminProtocolError(409, "A configuração mudou durante a aplicação.");
        return { operationId: command.operationId!, state: "COMMITTED", revision: after.revision, snapshot: after, application: after.application };
      });
    }
    if (command.action !== "saveSettings") throw new AdminProtocolError(400, "Ação de armazenamento inválida.");
    return commitMutation(db, command, context, ["storages"], async tx => {
      const before = await withStorageTokens(tx, await tx.storage.findMany({ where: { instance: tenant }, orderBy: { id: "asc" } })), selected = selectStorage(command, before);
      if (!selected) throw new AdminProtocolError(409, "Cadastre o armazenamento antes de editar seus parâmetros.");
      const current = storageSnapshot(command, before, false);
      requireRevision(command.revision, current.revision);
      const data: Record<string, unknown> = { type: selected.type, client_url: selected.client_url, timeout: selected.timeout, is_default: selected.is_default }, changes: AdminDiff[] = [];
      let token: string | null | undefined;
      for (const change of command.changes ?? []) {
        if (!storageCatalog.some(field => field.key === change.key)) throw new AdminProtocolError(400, "Parâmetro de armazenamento inválido.");
        if (change.key === "token") {
          if (selected.tokenColumnAvailable === false) throw new AdminProtocolError(503, "Prepare a coluna protegida de credenciais antes desta alteração.");
          if (change.action === "remove") token = null;
          else if (change.action === "set" && typeof change.value === "string" && change.value.length > 0 && change.value.length <= 4096) token = change.value;
          else throw new AdminProtocolError(400, "Informe ou remova explicitamente o token.");
          changes.push({ key: "token", secretAction: token === null ? "removed" : selected.token_enc || selected.token ? "replaced" : "defined" });
        } else {
          if (change.action !== "set") throw new AdminProtocolError(400, "Este campo não possui restauração automática.");
          data[change.key] = change.key === "client_url" && change.value === "" ? null : change.value;
          changes.push({ key: change.key, before: current.values[change.key] ?? null, after: change.value! });
        }
      }
      const parsed = schema.safeParse(data);
      if (!parsed.success || (parsed.data.type === "client" && !parsed.data.client_url)) throw new AdminProtocolError(400, "Revise tipo, URL e tempo limite do armazenamento.");
      if (parsed.data.client_url) { const url = new URL(parsed.data.client_url); if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new AdminProtocolError(400, "Use uma URL HTTP/HTTPS sem credenciais."); }
      if (!parsed.data.is_default && !before.some(row => row.id !== selected.id && row.is_default)) throw new AdminProtocolError(409, "O tenant precisa manter um armazenamento padrão.");
      if (parsed.data.is_default) {
        for (const previousDefault of before.filter(row => row.id !== selected.id && row.is_default)) changes.push({ key: `storage:${previousDefault.id}:is_default`, before: true, after: false });
        await tx.storage.updateMany({ where: { instance: tenant, id: { not: selected.id } }, data: { is_default: false } });
      }
      await tx.storage.update({ where: { id: selected.id }, data: parsed.data });
      if (token !== undefined) {
        const changed = await tx.$executeRawUnsafe("UPDATE storages SET token=NULL,token_enc=? WHERE id=? AND instance=?", token === null ? null : sealStorageToken(token, `${tenant}:storage:${selected.id}`), selected.id, tenant);
        if (changed !== 1) throw new AdminProtocolError(409, "O armazenamento mudou durante a gravação.");
      }
      const after = storageSnapshot(command, await withStorageTokens(tx, await tx.storage.findMany({ where: { instance: tenant }, orderBy: { id: "asc" } })), false);
      return { operationId: command.operationId!, state: "COMMITTED", revision: after.revision, snapshot: after, changes, application: after.application! };
    });
  };
}
const router = Router();
router.post("/api/internal/admin", createAdminHandler("files", createStorageAdminAdapter()));
export default router;
