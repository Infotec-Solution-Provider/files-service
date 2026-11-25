import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import StorageInstance from "./storage-instance";
import { File, FileDirType, Storage } from "@prisma/client";
import { randomUUID } from "node:crypto";

function assertPathSegment(segment: string): void {
	if (!segment || segment === "." || segment === ".." || /[/\\\0]/.test(segment)) {
		throw new Error("Invalid storage path segment");
	}
	if (sep === "\\" && (/[<>:"|?*\u0001-\u001f]|[. ]$/.test(segment) ||
		/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment))) {
		throw new Error("Invalid Windows storage path segment");
	}
}

class ServerStorageInstance implements StorageInstance {
	private _dirTemplate: string;
	private _storage: Storage;

	constructor(storage: Storage, filesDirTemplate: string) {
		this._dirTemplate = filesDirTemplate;
		this._storage = storage;
	}

	public get data(): Storage {
		return this._storage;
	}

	public get instance(): string {
		return this._storage.instance;
	}

	private filePaths(
		dirType: FileDirType,
		id: string,
		fileName: string
	) {
		assertPathSegment(this.instance);
		assertPathSegment(id);
		assertPathSegment(fileName);
		if (dirType !== "public" && dirType !== "models") {
			throw new Error("Invalid storage directory type");
		}

		const segments = { ":instance": this.instance, ":type": dirType, ":id": id };
		const directory = this._dirTemplate.replace(/:(?:instance|type|id)/g,
			(placeholder) => segments[placeholder as keyof typeof segments]);
		const oldPath = directory + "\\" + fileName;

		return {
			directory,
			file: join(directory, fileName),
			// Older Linux uploads and the historical media importer wrote a backslash in the filename.
			legacy: sep === "/" && Buffer.byteLength(basename(oldPath)) <= 255 ? oldPath : undefined,
		};
	}

	public async write(
		dirType: FileDirType,
		file: Express.Multer.File
	): Promise<{ id: string }> {
		const id = randomUUID();
		const paths = this.filePaths(dirType, id, file.originalname);

		await mkdir(paths.directory, { recursive: true });
		await writeFile(paths.file, file.buffer);

		return { id };
	}

	public async read(file: File): Promise<Buffer> {
		const paths = this.filePaths(file.dir_type, file.id_storage, file.name);
		try {
			return await readFile(paths.file);
		} catch (error) {
			if (paths.legacy && (error as NodeJS.ErrnoException).code === "ENOENT") {
				return await readFile(paths.legacy);
			}
			throw error;
		}
	}

	public async delete(file: File): Promise<void> {
		const paths = this.filePaths(file.dir_type, file.id_storage, file.name);
		await rm(paths.file, { force: true });
		if (paths.legacy) {
			await rm(paths.legacy, { force: true });
		}
		try {
			await rmdir(paths.directory);
		} catch (error) {
			if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) {
				throw error;
			}
		}
	}

	public async writeFromWabaMedia(_wabaMediaId: string): Promise<{ id: string; name: string; type: string; size: number; date: string; }> {
		throw new Error("Method not implemented.");
	}

	public async getMediaFromFileId(_fileId: string): Promise<string> {
		throw new Error("Method not implemented.");
	}
}

export default ServerStorageInstance;
