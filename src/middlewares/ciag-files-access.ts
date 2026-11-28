import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler } from "express";

export function isCiag(instance: unknown): boolean {
	return typeof instance === "string" && instance.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").trim().toLowerCase() === "ciag";
}

type Owners = {
	file: (id: number) => Promise<string | null>;
	publicFile: (id: string) => Promise<string | null>;
	upload: (id: string) => Promise<string | null>;
};

export function ciagAccessGuard(owners: Owners, expectedHash = () => process.env["CIAG_FILES_SERVICE_KEY_HASH"]): RequestHandler {
	return async (req, res, next) => {
		try {
			if (!await requiresServiceKey(req, owners)) return next();
			const supplied = req.headers["x-ciag-files-key"];
			const hash = expectedHash();
			if (typeof supplied === "string" && supplied.length > 0 && supplied.length <= 300 &&
				hash && /^[a-f0-9]{64}$/.test(hash) &&
				timingSafeEqual(createHash("sha256").update(supplied).digest(), Buffer.from(hash, "hex"))) return next();
			res.status(401).json({ message: "Arquivo CIAG requer autenticação de serviço." });
		} catch {
			res.status(503).json({ message: "Não foi possível conferir o acesso ao arquivo." });
		}
	};
}

async function requiresServiceKey(req: Request, owners: Owners): Promise<boolean> {
	if ([req.params["instance"], req.body?.instance, req.query["instance"]].some(isCiag)) return true;
	if (typeof req.params["publicId"] === "string") return isCiag(await owners.publicFile(req.params["publicId"]));
	if (typeof req.params["uploadId"] === "string") return isCiag(await owners.upload(req.params["uploadId"]));
	const id = Number(req.params["id"] ?? req.body?.fileId);
	return Number.isSafeInteger(id) && id > 0 && isCiag(await owners.file(id));
}

