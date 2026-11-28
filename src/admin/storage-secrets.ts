import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { AdminProtocolError } from "./admin-protocol";

export const storageSecretsConfigured = (): boolean => /^[0-9a-f]{64}$/i.test(process.env["FILES_SECRETS_KEY"] ?? "");

function key(): Buffer {
  const raw = process.env["FILES_SECRETS_KEY"] ?? "";
  if (!/^[0-9a-f]{64}$/i.test(raw)) throw new AdminProtocolError(503, "O cofre de credenciais de armazenamento não está configurado.");
  return Buffer.from(raw, "hex");
}
export function sealStorageToken(value: string, context: string): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}
export function openStorageToken(box: string, context: string): string {
  try {
    const [version, iv, tag, data, ...rest] = box.split(".");
    if (version !== "v1" || !iv || !tag || data === undefined || rest.length) throw new Error();
    const cipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
    cipher.setAAD(Buffer.from(context)); cipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([cipher.update(Buffer.from(data, "base64url")), cipher.final()]).toString("utf8");
  } catch { throw new AdminProtocolError(503, "Não foi possível abrir a credencial protegida deste armazenamento."); }
}
