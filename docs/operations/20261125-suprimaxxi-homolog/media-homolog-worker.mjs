import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, createReadStream, createWriteStream, mkdtempSync, readFileSync } from "node:fs";
import { link, lstat, mkdir, open, realpath, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const root = "/home/inpulse/htdocs/homolog";
const storageRoot = root + "/storage/suprimaxxi";
const hsql = root + "/bin/hsql.sh";
const filesDatabase = "homolog-files";
const storageId = 2;
const origin = "http://172.22.197.228:3001";
const maximumDriftFileBytes = 128 * 1024 * 1024;
const referenceFields = [
  ["wpp_runtime_messages", "file_id"], ["wpp_runtime_internalmessages", "file_id"],
  ["wpp_runtime_internalchats", "group_image_file_id"], ["wpp_runtime_ready_messages", "file_id"],
];

function sql(database, statement) {
  if (![filesDatabase, "homolog-crm-suprimaxxi", "homolog-crm-suprimaxxi-stage-20261125"].includes(database)) {
    throw new Error("Banco fora da lista permitida");
  }
  try {
    return execFileSync(hsql, [database, "-B", "-N", "--raw", "--binary-mode"], {
      input: statement, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 20 * 1024 * 1024,
    }).trimEnd();
  } catch (error) {
    const code = error.stderr?.match(/ERROR\s+(\d+)/)?.[1];
    throw new Error(code ? `Consulta homolog MySQL ${code}` : "Falha na consulta homolog");
  }
}

function hex(value) {
  if (typeof value !== "string" || !/^(?:[0-9A-F]{2})+$/i.test(value)) throw new Error("Texto de metadado inválido");
  return value.toUpperCase();
}

function utf8(value) {
  const bytes = Buffer.from(hex(value), "hex");
  const string = bytes.toString("utf8");
  if (!Buffer.from(string).equals(bytes)) throw new Error("UTF-8 inválido no metadado");
  return string;
}

function utf8Sql(value) {
  return `CONVERT(X'${hex(value)}' USING utf8mb4)`;
}

function publicKey(publicHex) {
  return Buffer.from(publicHex, "hex").toString("ascii").toLowerCase();
}

function fileMetadata(source) {
  const id = Number(source.id);
  const size = Number(source.size);
  const originalFilename = source.name_hex === "" ? "" : utf8(source.name_hex);
  const safeFilename = originalFilename.replace(/[/\\\u0000-\u001f\u007f]/gu, "_");
  const filename = safeFilename && safeFilename !== "." && safeFilename !== ".." ? safeFilename : `arquivo-${id}`;
  const publicId = utf8(source.public_hex);
  const sourceHash = source.content_hash?.toLowerCase() ?? null;
  const contentHash = /^[0-9a-f]{64}$/.test(sourceHash ?? "") ? sourceHash : null;
  const hashKind = sourceHash === null ? "absent" : contentHash === null ? "invalid" : "verified";
  const created = utf8(source.created_hex);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647 || !Number.isSafeInteger(size) || size < 0 || size > 2147483647) {
    throw new Error("ID ou tamanho fora da faixa permitida");
  }
  if (!/^[-\w]{1,36}$/.test(source.source_id) || !["public", "models"].includes(source.dir_type)) {
    throw new Error("ID interno ou diretório inválido");
  }
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?$/.test(created)) throw new Error("Data de origem inválida");
  const legacyPublicId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(publicId);
  if (!legacyPublicId && !/^[-\w]{21}$/.test(publicId)) throw new Error("ID público de origem inválido");
  // Old production public IDs are UUIDs. Preserve the numeric message reference
  // and derive a stable alias for homolog's CHAR(21) public URL.
  const homologPublicId = legacyPublicId
    ? "s" + createHash("sha256").update("suprimaxxi:legacy-public:" + publicId.toLowerCase()).digest("hex").slice(0, 20)
    : publicId;
  const hash = createHash("sha256").update(`suprimaxxi:prod-files:${id}`).digest("hex");
  // The installed Linux adapter appends a literal backslash to this template.
  const localId = [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join("-");
  const parent = join(storageRoot, source.dir_type);
  if (Buffer.byteLength(localId + "\\" + filename, "utf8") > 255) throw new Error("Nome de arquivo excede o limite do storage local");
  return {
    id, size, filename, localId, contentHash, parent, path: join(parent, localId + "\\" + filename),
    dirType: source.dir_type, sourceId: source.source_id, legacyPublicId, hashKind,
    filenameAliased: originalFilename !== filename,
    publicHex: Buffer.from(homologPublicId, "ascii").toString("hex").toUpperCase(),
    nameHex: Buffer.from(filename, "utf8").toString("hex").toUpperCase(),
    mime: utf8(source.mime_hex).toLowerCase(),
    mimeHex: hex(source.mime_hex), createdHex: hex(source.created_hex),
  };
}

async function ensureDirectory(path) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw new Error("Não foi possível preparar o diretório do storage");
  }
  if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) throw new Error("Diretório de storage inesperado");
}

async function digestFile(path) {
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error("Arquivo local do storage inesperado");
  const hash = createHash("sha256");
  for await (const data of createReadStream(path)) hash.update(data);
  return { bytes: stat.size, sha256: hash.digest("hex") };
}

function checkFile(receipt, file, acceptSizeDrift) {
  const hashMismatch = !receipt.transcoded && file.contentHash !== null && file.contentHash !== receipt.sha256;
  if ((!acceptSizeDrift && receipt.bytes !== file.size) || hashMismatch) {
    throw Object.assign(new Error("Tamanho ou SHA-256 não confere"), { permanent: hashMismatch });
  }
  return receipt;
}

async function verifyTranscodedMp3(path) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(10);
    if ((await file.read(header, 0, 10, 0)).bytesRead !== 10) throw new Error("Cabeçalho MP3 incompleto");
    let offset = 0;
    if (header.toString("ascii", 0, 3) === "ID3") {
      const size = [...header.subarray(6, 10)];
      if (size.some(value => value > 127)) throw new Error("Tamanho inválido no cabeçalho ID3");
      offset = 10 + size.reduce((total, value) => total * 128 + value, 0) + (header[3] === 4 && header[5] & 0x10 ? 10 : 0);
    }
    const frame = Buffer.alloc(4);
    const { bytesRead } = await file.read(frame, 0, 4, offset);
    const version = (frame[1] >> 3) & 3;
    const bitrateIndex = frame[2] >> 4;
    if (bytesRead !== 4 || frame[0] !== 0xff || (frame[1] & 0xe6) !== 0xe2 ||
        version === 1 || ((frame[2] >> 2) & 3) === 3 || bitrateIndex !== (version === 3 ? 5 : 8)) {
      throw new Error("Primeiro quadro MP3 de 64 kbps ausente");
    }
  } finally {
    await file.close();
  }
  try {
    const raw = execFileSync("/usr/bin/ffprobe",
      ["-v", "error", "-f", "mp3", "-show_entries", "stream=codec_name,codec_type,bit_rate", "-of", "json", path],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000, maxBuffer: 65536 });
    const { streams } = JSON.parse(raw);
    const stream = streams.length === 1 ? streams[0] : null;
    const bitrate = Number(stream?.bit_rate);
    if (stream?.codec_name !== "mp3" || stream.codec_type !== "audio" ||
        !Number.isFinite(bitrate) || bitrate < 62000 || bitrate > 66000) {
      throw new Error("Formato ou bitrate diferente do conversor legado");
    }
  } catch {
    throw new Error("MP3 transcodificado não confirmado pelo ffprobe");
  }
}

function unexpectedText(contentType, prefix) {
  const mime = contentType?.split(";")[0].trim().toLowerCase() ?? "";
  if (mime === "text/html" || mime === "application/xhtml+xml" || /(?:\/|\+)json$/.test(mime)) return true;
  const text = prefix.toString("utf8").trimStart();
  if (/^[{\[]/.test(text) || (/^</.test(text) && /(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<title\b)/i.test(text))) return true;
  return /^(?:internal server error|bad gateway|service unavailable|not found|unauthorized|forbidden)(?:\s|$)/i.test(text);
}

async function download(file, acceptSizeDrift, acceptTranscodedAudio) {
  await ensureDirectory(file.parent);
  await ensureDirectory(join(file.parent, file.localId));
  if (!acceptSizeDrift) {
    try {
      return checkFile(await digestFile(file.path), file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const cap = acceptSizeDrift ? maximumDriftFileBytes : file.size;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const temp = join(file.parent, `.${file.localId}.${randomUUID()}.part`);
    try {
      const response = await fetch(`${origin}/api/storage/${file.sourceId}`, {
        redirect: "error", signal: AbortSignal.timeout(120000),
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        if (response.status === 404) throw Object.assign(new Error("Arquivo indisponível na origem"), { permanent: true });
        throw new Error(`Storage de origem respondeu HTTP ${response.status}`);
      }
      const lengthHeader = response.headers.get("content-length");
      const encoding = response.headers.get("content-encoding");
      const contentLength = (encoding === null || encoding === "identity") && /^\d+$/.test(lengthHeader ?? "")
        ? Number(lengthHeader) : null;
      if (contentLength !== null && contentLength > cap) {
        await response.body.cancel();
        throw new Error(acceptSizeDrift ? "Resposta excedeu o limite de 128 MiB" : "Resposta excedeu o tamanho registrado");
      }
      const hash = createHash("sha256");
      let prefix = Buffer.alloc(0);
      let bytes = 0;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > cap) {
            callback(new Error(acceptSizeDrift ? "Resposta excedeu o limite de 128 MiB" : "Resposta excedeu o tamanho registrado"));
            return;
          }
          if (acceptSizeDrift && (!file.contentHash || acceptTranscodedAudio) && prefix.length < 1024) {
            prefix = Buffer.concat([prefix, chunk.subarray(0, 1024 - prefix.length)]);
          }
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(temp, { flags: "wx", mode: 0o600 }));
      if (contentLength !== null && bytes !== contentLength) throw new Error("Resposta HTTP incompleta");
      if (acceptSizeDrift && !file.contentHash) {
        if (bytes === 0 && file.size !== 0) throw new Error("Resposta inesperadamente vazia");
        if (unexpectedText(response.headers.get("content-type"), prefix)) throw new Error("Resposta HTML, JSON ou texto de erro inesperada");
      }
      const sha256 = hash.digest("hex");
      const transcoded = acceptTranscodedAudio && file.mime === "audio/mpeg" && Boolean(file.contentHash) && file.contentHash !== sha256;
      if (transcoded) {
        if (unexpectedText(response.headers.get("content-type"), prefix)) throw new Error("Resposta HTML, JSON ou texto de erro inesperada");
        try {
          await verifyTranscodedMp3(temp);
        } catch (error) {
          error.permanent = true;
          throw error;
        }
      }
      const verified = checkFile({ bytes, sha256, transcoded }, file, acceptSizeDrift);
      try {
        await link(temp, file.path);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const existing = checkFile({ ...await digestFile(file.path), transcoded }, file, acceptSizeDrift);
        if (existing.bytes !== verified.bytes || existing.sha256 !== verified.sha256) {
          throw new Error("Arquivo local concorrente com conteúdo diferente");
        }
      }
      return verified;
    } catch (error) {
      if (error.permanent || attempt === 3) throw new Error(error.code ?? error.message);
      await new Promise(resolve => setTimeout(resolve, attempt * 400));
    } finally {
      await unlink(temp).catch(error => {
        if (error.code !== "ENOENT") throw new Error("Falha ao limpar arquivo temporário privado");
      });
    }
  }
}

function readDestination(files) {
  const ids = files.map(file => file.id).join(",");
  const publicIds = files.map(file => utf8Sql(file.publicHex) + " COLLATE utf8mb4_unicode_ci").join(",");
  const values = sql(filesDatabase, `SELECT id,storage_id,HEX(public_id),id_storage,HEX(name),size,dir_type
    FROM files WHERE id IN (${ids}) OR public_id IN (${publicIds});`);
  const byId = new Map();
  const byPublic = new Map();
  for (const line of values.split("\n").filter(Boolean)) {
    const [id, storage, publicHex, localId, nameHex, size, dirType] = line.split("\t");
    const row = { id: Number(id), storage: Number(storage), publicHex, localId, nameHex, size: Number(size), dirType };
    byId.set(row.id, row);
    byPublic.set(publicKey(row.publicHex), row);
  }
  return { byId, byPublic };
}

function matches(row, file, expectedSize = file.size) {
  return row?.id === file.id && row.storage === storageId && row.publicHex === file.publicHex && row.localId === file.localId &&
    row.nameHex === file.nameHex && (expectedSize === null || row.size === expectedSize) && row.dirType === file.dirType;
}

function insert(files) {
  if (!files.length) return;
  const statements = files.map(({ file, verified }) => {
    const storedHash = verified.transcoded ? verified.sha256 : file.contentHash;
    const hash = storedHash ? `'${storedHash}'` : "NULL";
    const hashForStorage = storedHash
      ? `IF(EXISTS(SELECT 1 FROM files WHERE storage_id=${storageId} AND dir_type='${file.dirType}' AND content_hash=${hash}),NULL,${hash})`
      : "NULL";
    return `INSERT INTO files (id,public_id,id_storage,name,mime_type,size,content_hash,dir_type,storage_id,created_at)
      SELECT ${file.id},${utf8Sql(file.publicHex)},'${file.localId}',${utf8Sql(file.nameHex)},${utf8Sql(file.mimeHex)},
        ${verified.bytes},${hashForStorage},'${file.dirType}',${storageId},${utf8Sql(file.createdHex)}
      ON DUPLICATE KEY UPDATE id=id;`;
  });
  sql(filesDatabase, `SET SESSION time_zone='+00:00'; START TRANSACTION;\n${statements.join("\n")}\nCOMMIT;`);
}

function reserveIds(refMaximum) {
  const freshStats = "SET SESSION information_schema_stats_expiry=0;";
  const identity = sql(filesDatabase, `${freshStats} SELECT DATABASE(), SUBSTRING_INDEX(CURRENT_USER(),'@',1),@@port;\n
    SELECT id,instance,type,is_default FROM storages WHERE id=${storageId};\n
    SELECT c.column_type,t.auto_increment FROM information_schema.columns c JOIN information_schema.tables t
      USING(table_schema,table_name) WHERE c.table_schema=DATABASE() AND c.table_name='files' AND c.column_name='id' AND c.extra='auto_increment';`);
  const [connection, storage, range] = identity.split("\n");
  const [columnType, autoIncrement] = range?.split("\t") ?? [];
  if (connection !== "homolog-files\thomolog\t3306" || storage !== "2\tsuprimaxxi\tserver\t1" ||
      !/^int(?:\(\d+\))?$/i.test(columnType ?? "") || !/^\d+$/.test(autoIncrement ?? "")) {
    throw new Error("Identidade, storage ou faixa de IDs de homologação inesperada");
  }
  if (refMaximum >= 2147483646) throw new Error("Não há faixa segura acima das referências importadas");
  const next = Number(autoIncrement);
  if (next <= refMaximum) sql(filesDatabase, `ALTER TABLE files AUTO_INCREMENT = ${refMaximum + 1};`);
  const [verified] = sql(filesDatabase, `${freshStats} SELECT auto_increment FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='files';`).split("\n");
  if (Number(verified) <= refMaximum) throw new Error("Reserva de IDs não confirmada");
  console.log(JSON.stringify({ file_reference_max: refMaximum, auto_increment_before: next, auto_increment_after: Number(verified) }));
}

async function main() {
  const request = JSON.parse(readFileSync(0, "utf8"));
  if (!Array.isArray(request.rows) || (request.limit !== null && (!Number.isSafeInteger(request.limit) || request.limit < 1)) ||
      !["homolog-crm-suprimaxxi", "homolog-crm-suprimaxxi-stage-20261125"].includes(request.history)) {
    throw new Error("Manifesto ou banco de atendimentos inválido");
  }
  const acceptSizeDrift = request.acceptSizeDrift === true;
  const acceptTranscodedAudio = request.acceptTranscodedAudio === true;
  if (acceptTranscodedAudio && !acceptSizeDrift) throw new Error("A recuperação de MP3 transcodificado exige a tolerância de tamanho e IDs explícitos");
  if (acceptSizeDrift) {
    if (!Array.isArray(request.ids) || request.ids.length < 1 || request.ids.length > 300 ||
        request.ids.some(id => !Number.isSafeInteger(id) || id < 1 || id > 2147483647)) {
      throw new Error("A tolerância de tamanho exige IDs explícitos válidos");
    }
    const ids = new Set(request.ids);
    if (!request.rows.every(row => ids.has(Number(row.id)))) throw new Error("O manifesto excede os IDs da solicitação");
  }
  if (await realpath(storageRoot) !== storageRoot) throw new Error("Caminho absoluto do storage diferente do esperado");
  const selectRefs = referenceFields.map(([table, column]) =>
    `SELECT ${column} AS id FROM ${table} WHERE instance='suprimaxxi' AND ${column}>0`).join(" UNION ");
  const refs = new Set(sql(request.history, selectRefs + ";").split("\n").filter(Boolean).map(Number));
  if (refs.size === 0 || [...refs].some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error("Referências de atendimentos indisponíveis");
  const candidates = request.rows.filter(row => refs.has(Number(row.id))).slice(0, request.limit ?? Infinity);
  if (acceptSizeDrift && !candidates.length) throw new Error("O recorte não contém arquivos próprios referenciados em homologação");
  const free = await statfs(storageRoot);
  const requiredBytes = acceptSizeDrift ? candidates.length * maximumDriftFileBytes
    : candidates.reduce((total, file) => total + Number(file.size), 0);
  if (free.bavail * free.bsize < requiredBytes) {
    throw new Error("O storage de homologação não tem espaço livre suficiente para o recorte");
  }
  reserveIds(Math.max(...refs));
  const receiptPath = join(mkdtempSync(root + "/tmp/media-suprimaxxi-"), "receipt.jsonl");
  const totals = { imported: 0, present: 0, failed: 0, conflicts: 0 };
  const record = (status, fileId, details = {}) => {
    totals[status]++;
    appendFileSync(receiptPath, JSON.stringify({ status, file_id: fileId, ...details }) + "\n", { mode: 0o600 });
  };
  const fileDetails = (file, verified) => ({
    ...verified,
    original_bytes: file.size,
    actual_bytes: verified.bytes,
    legacy_public_alias: file.legacyPublicId,
    filename_alias: file.filenameAliased,
    source_hash: verified.transcoded ? "input_pre_transcode" : file.hashKind,
    ...(verified.transcoded ? { catalog_input_sha256: file.contentHash, reason: "mp3_transcoded_before_storage" } : {}),
  });
  console.log(JSON.stringify({ requested: candidates.length, receipt: receiptPath }));
  for (let offset = 0; offset < candidates.length; offset += 30) {
    const group = [];
    for (const source of candidates.slice(offset, offset + 30)) {
      try {
        const file = fileMetadata(source);
        if (acceptTranscodedAudio && (file.mime !== "audio/mpeg" || !file.contentHash)) {
          throw new Error("O recorte transcodificado exige áudio MPEG com SHA-256 de catálogo");
        }
        group.push(file);
      } catch (error) {
        record("failed", Number(source.id), { reason: error.message });
      }
    }
    if (!group.length) continue;
    const destination = readDestination(group);
    const ready = [];
    let index = 0;
    await Promise.all(Array.from({ length: acceptTranscodedAudio ? 4 : acceptSizeDrift ? 2 : 6 }, async () => {
      while (index < group.length) {
        const file = group[index++];
        const existing = destination.byId.get(file.id);
        const existingPublic = destination.byPublic.get(publicKey(file.publicHex));
        if ((existing && !matches(existing, file, acceptSizeDrift ? null : file.size)) || (existingPublic && existingPublic.id !== file.id)) {
          record("conflicts", file.id);
          continue;
        }
        try {
          const verified = await download(file, acceptSizeDrift, acceptTranscodedAudio);
          if (existing && !matches(existing, file, verified.bytes)) record("conflicts", file.id);
          else if (existing) record("present", file.id, fileDetails(file, verified));
          else ready.push({ file, verified });
        } catch (error) {
          const reason = /^(?:[A-Z_]+|Storage de origem respondeu HTTP \d+|Arquivo indisponível na origem|Tamanho ou SHA-256 não confere|Resposta excedeu o tamanho registrado|Resposta excedeu o limite de 128 MiB|Resposta HTTP incompleta|Resposta inesperadamente vazia|Resposta HTML, JSON ou texto de erro inesperada|Cabeçalho MP3 incompleto|Tamanho inválido no cabeçalho ID3|Primeiro quadro MP3 de 64 kbps ausente|MP3 transcodificado não confirmado pelo ffprobe)$/.test(error.message)
            ? error.message : "Falha na conferência ou cópia física";
          record("failed", file.id, { reason });
        }
      }
    }));
    if (ready.length) {
      insert(ready);
      const verifiedRows = readDestination(ready.map(entry => entry.file)).byId;
      for (const { file, verified } of ready) {
        if (matches(verifiedRows.get(file.id), file, verified.bytes)) record("imported", file.id, fileDetails(file, verified));
        else record("conflicts", file.id);
      }
    }
    if ((offset + 30) % 300 === 0) console.log(JSON.stringify(totals));
  }
  console.log(JSON.stringify({ ...totals, receipt: receiptPath }));
  if (totals.failed || totals.conflicts) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
