import { isAxiosError, type AxiosInstance } from "axios";

export type HealthStatus = "ok" | "warning" | "failed" | "unknown" | "not_configured";
export type HealthCheck = { status: HealthStatus; checkedAt: string; reason?: string };
export type AgentHealth = { process: HealthCheck; readiness: HealthCheck };

export function healthCheck(status: HealthStatus, reason?: string): HealthCheck {
  return { status, checkedAt: new Date().toISOString(), ...(reason ? { reason } : {}) };
}

export function unverifiedAgent(reason: string, status: "unknown" | "failed" = "unknown"): AgentHealth {
  return { process: healthCheck(status, reason), readiness: healthCheck("unknown", reason) };
}

const agentTimeoutMs = 2500;
const unreachable = new Set(["ECONNABORTED", "ETIMEDOUT", "ERR_CANCELED", "ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN"]);

type WireResult = {
  service: "storage-client";
  version: 1;
  database: "ok" | "failed" | "unknown";
  directory: "ok" | "failed" | "unknown" | "not_created";
};

function isAgentResult(body: unknown): body is WireResult {
  if (!body || typeof body !== "object") return false;
  const { service, version, database, directory } = body as Partial<WireResult>;
  return service === "storage-client" && version === 1 &&
    ["ok", "failed", "unknown"].includes(database ?? "") &&
    ["ok", "failed", "unknown", "not_created"].includes(directory ?? "");
}

function agentReadiness({ database, directory }: WireResult): HealthCheck {
  if (database === "failed" && directory === "failed") return healthCheck("failed", "storage_dependencies_unavailable");
  if (database === "failed") return healthCheck("failed", "storage_database_unavailable");
  if (directory === "failed") return healthCheck("failed", "storage_directory_unavailable");
  if (database === "unknown" || directory === "unknown") return healthCheck("unknown", "storage_dependencies_unverified");
  if (directory === "not_created") return healthCheck("warning", "storage_directory_not_created");
  return healthCheck("ok");
}

export async function probeStorageAgent(client: AxiosInstance): Promise<AgentHealth> {
  const authorization = client.defaults.headers["authorization"];
  if (typeof authorization !== "string" || !authorization.trim()) return unverifiedAgent("storage_probe_not_configured");
  try {
    const target = new URL(client.defaults.baseURL ?? "");
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password || target.search || target.hash) {
      return unverifiedAgent("storage_probe_not_configured");
    }
  } catch {
    return unverifiedAgent("storage_probe_not_configured");
  }
  try {
    const response = await client.get<unknown>("/api/health", {
      timeout: agentTimeoutMs,
      signal: AbortSignal.timeout(agentTimeoutMs),
      maxRedirects: 0,
      maxContentLength: 1024,
      proxy: false,
      validateStatus: () => true,
    });
    if (response.status === 404) return unverifiedAgent("storage_probe_unavailable");
    if (response.status === 401 || response.status === 403) return unverifiedAgent("storage_probe_unauthorized");
    if ((response.status !== 200 && response.status !== 503) || !isAgentResult(response.data)) {
      return unverifiedAgent("storage_probe_invalid");
    }
    const readiness = agentReadiness(response.data);
    if ((response.status === 200) !== (readiness.status === "ok")) return unverifiedAgent("storage_probe_invalid");
    return { process: healthCheck("ok"), readiness };
  } catch (error) {
    if (isAxiosError(error) && unreachable.has(error.code ?? "")) {
      return unverifiedAgent("storage_agent_unreachable", "failed");
    }
    return unverifiedAgent("storage_probe_invalid");
  }
}
