import StorageInstance from "../classes/storage-instance/storage-instance";
import { CreateStorageDTO, UpdateStorageDTO } from "../schemas/storage.schema";
import * as p from "@prisma/client";
import prismaService from "./prisma.service";
import ClientStorage from "../classes/storage-instance/client-storage-instance";
import ServerStorage from "../classes/storage-instance/server-storage-instance";
import axios from "axios";
import { updateStorageCompatibly } from "../admin/storage-legacy-update";
import { openStorageToken } from "../admin/storage-secrets";

class StorageService {
	private readonly storageInstances = new Map<number, StorageInstance>();
	private readonly defaultInstances = new Map<string, StorageInstance>();
	private readonly appliedStates = new Map<string, string>();
	private readonly initialization: Promise<void>;

	constructor() {
		this.initialization = this.loadInstances().catch(() => console.error("Storage configuration could not be loaded; protected credentials remain unavailable."));
	}

	public async createStorage(data: CreateStorageDTO): Promise<p.Storage> {
		if (data.isDefault) {
			await this.resetDefaultStorage(data.instance);
		}

		const createdStorage = await prismaService.storage.create({
			data,
		});

		return createdStorage;
	}

	public async getStorageById(id: number): Promise<p.Storage> {
		const findStorage = await prismaService.storage.findUnique({
			where: { id },
		});

		if (!findStorage) {
			throw new Error(`Storage with id ${id} not found`);
		}

		return findStorage;
	}

	public async updateStorage(
		id: number,
		data: UpdateStorageDTO
	): Promise<p.Storage> {
		const updated = await updateStorageCompatibly(prismaService, id, data);
		this.reloadInstance(updated.active);
		return updated.stored;
	}

	public getDefaultStorageInstance(instance: string) {
		const findInstance = this.defaultInstances.get(instance);

		if (!findInstance) {
			throw new Error(`Default storage with instance ${instance} not found`);
		}

		return findInstance;
	}

	public getStorageInstance(id: number) {
		const findInstance = this.storageInstances.get(id);

		if (!findInstance) {
			throw new Error(`Storage with id ${id} not found`);
		}

		return findInstance;
	}

	public healthInventory(instance: string) {
		const clients = [...this.storageInstances.values()].filter(
			(storage): storage is ClientStorage => storage.instance === instance && storage instanceof ClientStorage,
		);
		return { defaultStorage: this.defaultInstances.get(instance), clients };
	}

	public stateMatches(instance: string, storages: p.Storage[]): boolean {
		return this.appliedStates.get(instance) === this.signature(storages);
	}

	/** Generate all candidates before replacing any live client, without moving or re-uploading files. */
	public async applyTenant(instance: string): Promise<void> {
		await this.initialization;
		const storages = await prismaService.storage.findMany({ where: { instance }, orderBy: { id: "asc" } });
		const candidates = storages.map(storage => ({ storage, client: this.generateInstance(storage) }));
		if (candidates.some(candidate => !candidate.client)) throw new Error("Unsupported storage configuration");
		if (storages.length && storages.filter(storage => storage.is_default).length !== 1) throw new Error("Exactly one default storage is required");
		for (const [id, client] of this.storageInstances) {
			if (client.instance === instance) this.storageInstances.delete(id);
		}
		this.defaultInstances.delete(instance);
		for (const { storage, client } of candidates) {
			this.storageInstances.set(storage.id, client!);
			if (storage.is_default) this.defaultInstances.set(instance, client!);
		}
		this.appliedStates.set(instance, this.signature(storages));
	}

	private signature(storages: p.Storage[]): string {
		return JSON.stringify([...storages].sort((a, b) => a.id - b.id));
	}

	private async loadInstances() {
		const storages = await prismaService.storage.findMany();
		const failedTenants = new Set<string>();

		for (const storage of storages) {
			let generatedStorage: StorageInstance | null;
			try { generatedStorage = this.generateInstance(storage); }
			catch { failedTenants.add(storage.instance); console.error(`Storage ${storage.id} could not load protected credentials.`); continue; }

			if (!!generatedStorage) {
				this.storageInstances.set(storage.id, generatedStorage);
			}
			if (!!generatedStorage && storage.is_default) {
				this.defaultInstances.set(storage.instance, generatedStorage);
			}
		}
		for (const instance of new Set(storages.map(storage => storage.instance))) {
			const tenantStorages = storages.filter(storage => storage.instance === instance);
			if (!failedTenants.has(instance) && tenantStorages.filter(storage => storage.is_default).length === 1) this.appliedStates.set(instance, this.signature(tenantStorages));
		}
	}

	private reloadInstance(storage: p.Storage) {
		const generatedStorage = this.generateInstance(storage);
		for (const [instance, client] of this.defaultInstances) {
			if (client.data.id === storage.id && (!storage.is_default || instance !== storage.instance)) {
				this.defaultInstances.delete(instance);
			}
		}

		if (!!generatedStorage) {
			this.storageInstances.set(storage.id, generatedStorage);
		}
		if (!!generatedStorage && storage.is_default) {
			this.defaultInstances.set(storage.instance, generatedStorage);
		}
	}

	private generateInstance(storage: p.Storage) {
		switch (storage.type) {
			case "client":
				return this.createClientInstance(storage);
			case "server":
				return this.createServerInstance(storage);
			default:
				return null;
		}
	}

	private createServerInstance(storage: p.Storage) {
		const filesPath = process.env["FILES_PATH_TEMPLATE"]!;
		return new ServerStorage(storage, filesPath);
	}

	private createClientInstance(storage: p.Storage) {
		const ax = axios.create({
			baseURL: storage.client_url || "",
			timeout: storage.timeout || 10000,
			headers: {
				authorization: storage.token_enc ? openStorageToken(storage.token_enc, `${storage.instance}:storage:${storage.id}`) : storage.token ?? "",
			},
		})

		return new ClientStorage(storage, ax);
	}

	private async resetDefaultStorage(instance: string): Promise<void> {
		await prismaService.storage.updateMany({
			where: {
				is_default: true,
				instance,
			},
			data: {
				is_default: false,
			},
		});
	}
}

export default new StorageService();
