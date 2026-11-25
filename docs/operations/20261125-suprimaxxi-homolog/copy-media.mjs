// Reads approved production metadata and starts the isolated homolog writer only with --apply.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";

const helper = join(homedir(), ".agents/skills/investigar-producao/scripts/prod-sql.mjs");
const origin = "http://172.22.197.228:3001";
const pageSize = 2000;
const database = {
  stage: "homolog-crm-suprimaxxi-stage-20261125",
  final: "homolog-crm-suprimaxxi",
};
const allowed = new Set(["--apply", "--final", "--limit", "--ids", "--accept-size-drift", "--accept-transcoded-audio"]);
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const sample = args.indexOf("--limit");
const explicit = args.indexOf("--ids");
const acceptSizeDrift = args.includes("--accept-size-drift");
const acceptTranscodedAudio = args.includes("--accept-transcoded-audio");
const limit = sample === -1 ? Infinity : Number(args[sample + 1]);
const ids = explicit === -1 ? [] : (args[explicit + 1] ?? "").split(",");
if ((acceptSizeDrift && explicit === -1) || (acceptTranscodedAudio && !acceptSizeDrift) ||
    (sample !== -1 && (!Number.isSafeInteger(limit) || limit < 1)) ||
    (explicit !== -1 && (ids.length > 300 || ids.some(id => !/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647))) ||
    args.some((value, index) => !allowed.has(value) && ![sample, explicit].some(flag => flag >= 0 && index === flag + 1))) {
  throw new Error("Use [--apply] [--final] [--limit N] [--ids ID,ID [--accept-size-drift [--accept-transcoded-audio]]]");
}

const tenantCondition = "instance='suprimaxxi'";
const relationSources = [
  ["messages", "file_id"], ["internalmessages", "file_id"],
  ["internalchats", "group_image_file_id"], ["ready_messages", "file_id"],
];

function production(sql) {
  let result;
  try {
    const raw = execFileSync(process.execPath, [helper, "files", sql, "--json", "--max-rows", String(pageSize), "--timeout-ms", "20000"],
      { encoding: "utf8", maxBuffer: 10 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    result = JSON.parse(raw);
  } catch {
    throw new Error("Consulta de mídias recusada, interrompida ou ilegível");
  }
  if (result.conexao !== "files" || !result.destino.endsWith("/inpulse-files") ||
      !result.protecoes_sessao.includes("sessão READ ONLY") || result.truncado || result.timeout) {
    throw new Error("Conexão de produção inesperada ou resposta parcial");
  }
  return result.rows;
}

function references(after = 0) {
  return relationSources.map(([table, field]) =>
    `SELECT ${field} AS id FROM \`inpulse-whatsapp\`.${table} WHERE ${tenantCondition} AND ${field}>${after}` +
      (ids.length ? ` AND ${field} IN (${ids.join(",")})` : "")).join(" UNION ");
}

function plan() {
  const rows = production(`WITH refs AS (${references()})
    SELECT COUNT(*) AS refs,COALESCE(SUM(s.id=6 AND s.instance='suprimaxxi' AND s.type='client'),0) AS owned,
      COALESCE(SUM(s.id=6 AND s.instance='suprimaxxi' AND s.type='client' AND f.content_hash IS NULL),0) AS owned_without_hash,
      COALESCE(SUM(IF(s.id=6 AND s.instance='suprimaxxi' AND s.type='client',f.size,0)),0) AS owned_bytes
    FROM refs r LEFT JOIN files f ON f.id=r.id LEFT JOIN storages s ON s.id=f.storage_id`);
  const [storage] = production(`SELECT id FROM storages WHERE id=6 AND instance='suprimaxxi' AND type='client'
    AND TRIM(TRAILING '/' FROM client_url)='${origin}'`);
  if (Number(storage?.id) !== 6) throw new Error("A origem configurada no storage 6 não corresponde à rota permitida");
  console.log(JSON.stringify({ source: "storage Suprimaxxi #6", target: "homolog-files storage #2", ...rows[0] }));
}

async function main() {
  plan();
  if (!apply) return;
  const rows = [];
  let previous = 0;
  for (;;) {
    const page = production(`WITH refs AS (${references(previous)})
      SELECT f.id, f.id_storage AS source_id, HEX(f.public_id) AS public_hex, HEX(f.name) AS name_hex,
        HEX(f.mime_type) AS mime_hex, f.size, f.content_hash, f.dir_type, HEX(CAST(f.created_at AS CHAR)) AS created_hex
      FROM refs r JOIN files f ON f.id=r.id JOIN storages s ON s.id=f.storage_id
      WHERE s.id=6 AND s.instance='suprimaxxi' AND s.type='client' AND TRIM(TRAILING '/' FROM s.client_url)='${origin}'
      ORDER BY f.id LIMIT ${pageSize}`);
    for (const file of page) {
      const id = Number(file.id);
      if (!Number.isSafeInteger(id) || id <= previous || id > 2147483647) throw new Error("Ordem de IDs da origem inválida");
      previous = id;
      rows.push(file);
    }
    if (page.length < pageSize) break;
  }
  const worker = readFileSync(new URL("./media-homolog-worker.mjs", import.meta.url)).toString("base64");
  const command = `export PATH=$HOME/.nvm/versions/node/v22.14.0/bin:$PATH; node --input-type=module -e "$(printf '%s' '${worker}' | base64 -d)"`;
  const child = spawn("ssh", ["-T", "-o", "BatchMode=yes", "inpulse-prod", command],
    { stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
  child.stdin.on("error", () => {});
  const outcome = once(child, "close");
  child.stdin.end(JSON.stringify({
    history: args.includes("--final") ? database.final : database.stage,
    limit: Number.isFinite(limit) ? limit : null,
    ids: ids.map(Number), acceptSizeDrift, acceptTranscodedAudio, rows,
  }));
  if ((await outcome)[0] !== 0) throw new Error("Cópia de mídias incompleta, consulte o recibo privado do staging");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
