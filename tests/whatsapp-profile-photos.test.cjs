const assert = require("node:assert/strict");
const http = require("node:http");
const { existsSync } = require("node:fs");
const { mkdtemp, readdir, readFile, rm, symlink, utimes } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const express = require("express");
const router = require("../dist/controllers/whatsapp-profile-photos.router.js").default;

const prefix = "/api/internal/whatsapp/profile-photos";
const instance = "tenant-a";
const key = "a".repeat(64);
const interruptedKey = "b".repeat(64);
const token = "fixture-only-token-for-profile-photos";
const auth = { Authorization: "Bearer " + token };
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0XkAAAAASUVORK5CYII=",
	"base64",
);

async function waitForUploadState(path, expected) {
	const deadline = Date.now() + 3000;
	do {
		if ((await readdir(path)).some(name => name.startsWith(".upload-")) === expected) return;
		await delay(10);
	} while (Date.now() < deadline);
	assert.fail("The temporary photo did not reach the expected state");
}

test("original photos are private, streamed without a size cap and retained without expiry", async () => {
	const temporary = await mkdtemp(join(tmpdir(), "inpulse-whatsapp-profile-photo-"));
	const root = join(temporary, "private");
	const previousDirectory = process.env.FILES_WHATSAPP_PROFILE_PHOTO_DIR;
	const previousToken = process.env.FILES_WHATSAPP_PROFILE_PHOTO_TOKEN;
	process.env.FILES_WHATSAPP_PROFILE_PHOTO_DIR = root;
	process.env.FILES_WHATSAPP_PROFILE_PHOTO_TOKEN = token;
	const app = express();
	app.use(router);
	const server = app.listen(0, "127.0.0.1");
	await new Promise(resolve => server.once("listening", resolve));
	try {
		const origin = "http://127.0.0.1:" + server.address().port;
		const path = prefix + "/" + instance + "/" + key;
		const url = origin + path;
		const storedPath = join(root, instance, key);
		const write = (body, contentType = "image/png") =>
			fetch(url, { method: "PUT", headers: { ...auth, "Content-Type": contentType }, body });

		assert.equal((await fetch(url)).status, 401);
		assert.equal((await fetch(url, {
			method: "PUT", headers: { Authorization: "Bearer wrong", "Content-Type": "image/png" }, body: png,
		})).status, 401);
		assert.equal(existsSync(root), false);
		assert.equal((await fetch(origin + prefix + "/tenant%2Fescape/" + key, { headers: auth })).status, 400);
		assert.equal((await fetch(origin + prefix + "/" + instance + "/invalid", { headers: auth })).status, 400);

		const original = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024, 37)]);
		assert.equal((await write(original)).status, 204);
		assert.equal((await write(png, "image/jpeg")).status, 415);
		assert.equal((await write(Buffer.from("<html>"), "image/png")).status, 415);
		assert.deepEqual(await readFile(storedPath), original);
		const old = new Date("2020-01-01");
		await utimes(storedPath, old, old);
		const response = await fetch(url, { headers: auth });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), "image/png");
		assert.equal(response.headers.get("cache-control"), "private, no-store");
		assert.equal(response.headers.get("x-content-type-options"), "nosniff");
		assert.equal(response.headers.get("content-length"), String(original.length));
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), original);
		assert.equal((await fetch(origin + prefix + "/tenant-b/" + key, { headers: auth })).status, 404);

		const otherTenantDir = join(root, "linked-tenant");
		await symlink(join(root, instance), otherTenantDir, process.platform === "win32" ? "junction" : "dir");
		assert.equal((await fetch(origin + prefix + "/linked-tenant/" + key, { headers: auth })).status, 404);

		const upload = http.request(origin + prefix + "/" + instance + "/" + interruptedKey, {
			method: "PUT", headers: { ...auth, "Content-Type": "image/png", "Content-Length": original.length },
		});
		upload.on("error", () => {});
		try {
			upload.write(png);
			await waitForUploadState(join(root, instance), true);
		} finally {
			upload.destroy();
		}
		await waitForUploadState(join(root, instance), false);
		assert.equal(existsSync(join(root, instance, interruptedKey)), false);

		assert.equal((await fetch(url, { method: "DELETE", headers: auth })).status, 204);
		assert.equal((await fetch(url, { method: "DELETE", headers: auth })).status, 204);
		assert.equal((await fetch(url, { headers: auth })).status, 404);
	} finally {
		await new Promise(resolve => server.close(resolve));
		if (previousDirectory === undefined) delete process.env.FILES_WHATSAPP_PROFILE_PHOTO_DIR;
		else process.env.FILES_WHATSAPP_PROFILE_PHOTO_DIR = previousDirectory;
		if (previousToken === undefined) delete process.env.FILES_WHATSAPP_PROFILE_PHOTO_TOKEN;
		else process.env.FILES_WHATSAPP_PROFILE_PHOTO_TOKEN = previousToken;
		await rm(temporary, { recursive: true, force: true });
	}
});
