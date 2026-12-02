import type { PrismaClient } from "@prisma/client";
import { setTimeout } from "node:timers";
import storages from "../services/storages.service";
import { healthCheck, unverifiedAgent, type AgentHealth, type HealthCheck } from "../services/storage-agent-health";

type Inventory = ReturnType<typeof storages.healthInventory>;
type HealthRow = { id: number; instance: string; type: "client" | "server"; is_default: boolean };
type FilesHealth = {
  service: HealthCheck;
  defaultStorage: HealthCheck;
  agents: Array<{ id: number; isDefault: boolean } & AgentHealth>;
};

const maxCatalogQueries = 6;
const maxAgentProbes = 8;
const catalogTimeoutMs = 1800;
const agentQueueTimeoutMs = 2800;
const activeAgents = new Map<Inventory["clients"][number], Promise<AgentHealth>>();
const waitingAgents = new Set<() => void>();
let catalogQueries = 0;

async function catalog(db: PrismaClient, tenant: string): Promise<HealthRow[] | undefined> {
  if (catalogQueries >= maxCatalogQueries) return undefined;
  catalogQueries++;
  let timer: NodeJS.Timeout | undefined;
  const read = Promise.resolve().then(() => db.storage.findMany({
    where: { instance: tenant },
    select: { id: true, type: true, instance: true, is_default: true },
  })).catch(() => undefined).finally(() => { catalogQueries--; });
  const result = await Promise.race([
    read,
    new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), catalogTimeoutMs); }),
  ]);
  clearTimeout(timer);
  return result?.filter(row => row.instance === tenant);
}

function checkAgent(agent: Inventory["clients"][number]): Promise<AgentHealth> {
  const previous = activeAgents.get(agent);
  if (previous) return previous;
  if (activeAgents.size < maxAgentProbes) {
    const work = agent.health().finally(() => {
      activeAgents.delete(agent);
      waitingAgents.values().next().value?.();
    });
    activeAgents.set(agent, work);
    return work;
  }
  if (waitingAgents.size >= maxAgentProbes) return Promise.resolve(unverifiedAgent("probe_capacity"));
  return new Promise(resolve => {
    const start = () => {
      waitingAgents.delete(start);
      clearTimeout(timeout);
      resolve(checkAgent(agent));
    };
    const timeout = setTimeout(() => {
      waitingAgents.delete(start);
      resolve(unverifiedAgent("probe_capacity"));
    }, agentQueueTimeoutMs);
    waitingAgents.add(start);
  });
}

export async function readFilesHealth(
  db: PrismaClient,
  tenant: string,
  inventory = (value: string) => storages.healthInventory(value),
): Promise<FilesHealth> {
  const rows = await catalog(db, tenant);
  const { defaultStorage, clients } = inventory(tenant);
  const agentById = new Map(clients.map(agent => [agent.data.id, agent]));
  const ids = [...new Set([...agentById.keys(), ...(rows ?? []).filter(row => row.type === "client").map(row => row.id)])];
  const agents = await Promise.all(ids.sort((left, right) => left - right).map(async id => {
    const client = agentById.get(id);
    const isDefault = client ? defaultStorage?.data.id === id : Boolean(rows?.some(row => row.id === id && row.is_default));
    const check = client ? await checkAgent(client) : unverifiedAgent("storage_agent_inactive");
    return { id, isDefault, ...check };
  }));
  return {
    service: rows ? healthCheck("ok") : healthCheck("warning", "files_catalog_unavailable"),
    defaultStorage: defaultStorage ? healthCheck("ok")
      : !rows ? healthCheck("unknown", "files_catalog_unavailable")
      : rows.some(row => row.is_default) ? healthCheck("warning", "default_storage_inactive")
      : healthCheck("not_configured", "default_storage_not_configured"),
    agents,
  };
}
