import { Logger } from "@in.pulse-crm/utils";
import { createHash, timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";
import { pipeline } from "node:stream/promises";
import { Router, type Request, type RequestHandler, type Response } from "express";
import { deleteProfilePhoto, isProfilePhotoType, readProfilePhoto, writeProfilePhoto } from "../services/whatsapp-profile-photos.service";

function authorized(req: Request): boolean {
	const expected = process.env["FILES_WHATSAPP_PROFILE_PHOTO_TOKEN"]?.trim();
	const actual = req.get("Authorization");
	const digest = (token: string) => createHash("sha256").update(token).digest();
	return !!expected && Buffer.byteLength(expected) >= 32 && !!actual &&
		timingSafeEqual(digest("Bearer " + expected), digest(actual));
}

type PhotoHandler = (req: Request, res: Response, directory: string, instance: string, key: string) => Promise<void>;

function forPhoto(handler: PhotoHandler): RequestHandler {
	return async (req, res) => {
		res.set("Cache-Control", "private, no-store");
		res.set("X-Content-Type-Options", "nosniff");
		if (!authorized(req)) {
			res.sendStatus(401);
			return;
		}
		const directory = process.env["FILES_WHATSAPP_PROFILE_PHOTO_DIR"];
		if (!directory || !isAbsolute(directory)) {
			res.sendStatus(503);
			return;
		}
		const { instance, key } = req.params;
		if (typeof instance !== "string" || !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(instance) ||
			/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(instance) ||
			typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) {
			res.sendStatus(400);
			return;
		}
		try {
			await handler(req, res, directory, instance, key);
		} catch (error) {
			if (req.aborted || res.destroyed) return;
			Logger.error("Operação de foto do WhatsApp: " + (error instanceof Error ? error.name : "Error"));
			if (res.headersSent) res.destroy();
			else res.sendStatus(500);
		}
	};
}

const router = Router();
router.route("/api/internal/whatsapp/profile-photos/:instance/:key")
	.put(forPhoto(async (req, res, directory, instance, key) => {
		const type = req.get("Content-Type");
		const encoding = req.get("Content-Encoding");
		if (!isProfilePhotoType(type) || (encoding && encoding.toLowerCase() !== "identity")) {
			res.sendStatus(415);
			return;
		}
		const stored = await writeProfilePhoto(directory, instance, key, type, req);
		res.sendStatus(stored ? 204 : 415);
	}))
	.get(forPhoto(async (_req, res, directory, instance, key) => {
		const photo = await readProfilePhoto(directory, instance, key);
		if (!photo) {
			res.sendStatus(404);
			return;
		}
		res.set("Content-Type", photo.type);
		res.set("Content-Length", String(photo.size));
		await pipeline(photo.stream, res);
	}))
	.delete(forPhoto(async (_req, res, directory, instance, key) => {
		await deleteProfilePhoto(directory, instance, key);
		res.sendStatus(204);
	}));

export default router;
