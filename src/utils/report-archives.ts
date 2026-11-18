import { createHash, timingSafeEqual } from "node:crypto";
import { NextFunction, Request, Response } from "express";

export const reportArchiveSuffix = ".relatorio.zip";
export const isReportArchive = (name: string) => name.toLowerCase().endsWith(reportArchiveSuffix);
export const isScopedReportArchive = (name: string) => /^chats-v2-[0-9a-f-]{36}\.relatorio\.zip$/.test(name);

export class ReportArchiveUnavailable extends Error {
	constructor() {
		super("Arquivo não encontrado");
	}
}

export function requireReportArchiveToken(req: Request, res: Response, next: NextFunction) {
	res.set("Cache-Control", "private, no-store");
	const expected = process.env["FILES_REPORTS_INTERNAL_TOKEN"]?.trim();
	const actual = req.get("x-files-report-token")?.trim();
	const digest = (token: string) => createHash("sha256").update(token).digest();
	if (!expected || !actual || !timingSafeEqual(digest(expected), digest(actual))) {
		res.status(401).send({ message: "Autenticação obrigatória" });
		return;
	}
	next();
}
