import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type ProfilePhotoType = "image/jpeg" | "image/png" | "image/webp";

export function isProfilePhotoType(type: string | undefined): type is ProfilePhotoType {
	return type === "image/jpeg" || type === "image/png" || type === "image/webp";
}

const noFollow = constants.O_NOFOLLOW ?? 0;

async function readPhotoType(file: FileHandle): Promise<ProfilePhotoType | null> {
	const bytes = Buffer.alloc(12);
	const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
	if (bytesRead >= 3 && bytes.toString("hex", 0, 3) === "ffd8ff") return "image/jpeg";
	if (bytesRead >= 8 && bytes.toString("hex", 0, 8) === "89504e470d0a1a0a") return "image/png";
	if (bytesRead === 12 && bytes.toString("ascii", 0, 4) === "RIFF" &&
		bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	return null;
}

async function tenantDirectory(directory: string, instance: string, create: boolean): Promise<string | null> {
	const tenant = join(directory, instance);
	try {
		if (create) await mkdir(tenant, { recursive: true, mode: 0o700 });
		// A tenant directory must not be a symlink to another directory.
		return (await lstat(tenant)).isDirectory() ? tenant : null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export async function writeProfilePhoto(
	directory: string, instance: string, key: string, type: ProfilePhotoType, body: Readable,
): Promise<boolean> {
	const tenant = await tenantDirectory(directory, instance, true);
	if (!tenant) throw new Error("Profile photo directory unavailable");
	const scratch = join(tenant, ".upload-" + randomUUID());
	try {
		await pipeline(body, createWriteStream(scratch, { flags: "wx", mode: 0o600 }));
		const file = await open(scratch, constants.O_RDONLY | noFollow);
		try {
			if (await readPhotoType(file) !== type) return false;
		} finally {
			await file.close();
		}
		await rename(scratch, join(tenant, key));
		return true;
	} finally {
		await rm(scratch, { force: true });
	}
}

export async function readProfilePhoto(directory: string, instance: string, key: string) {
	const tenant = await tenantDirectory(directory, instance, false);
	if (!tenant) return null;
	const path = join(tenant, key);
	let file: FileHandle;
	try {
		if (!(await lstat(path)).isFile()) return null;
		file = await open(path, constants.O_RDONLY | noFollow);
	} catch (error) {
		if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
		throw error;
	}
	try {
		const type = await readPhotoType(file);
		if (type) {
			const { size } = await file.stat();
			return { size, type, stream: file.createReadStream({ start: 0 }) };
		}
	} catch (error) {
		await file.close();
		throw error;
	}
	await file.close();
	return null;
}

export async function deleteProfilePhoto(directory: string, instance: string, key: string): Promise<void> {
	const tenant = await tenantDirectory(directory, instance, false);
	if (tenant) await rm(join(tenant, key), { force: true });
}
