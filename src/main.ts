import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import filesController from "./controllers/files.controller";
import { Logger } from "@in.pulse-crm/utils";
import fileCleanupService from "./services/file-cleanup.service";
import adminRouter from "./admin/admin-router";

const app = express();

app.use(cors());
app.use(express.json());
app.use(adminRouter);
app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
  if (req.path === "/api/internal/admin") { res.status((error as { status?: number })?.status === 413 ? 413 : 400).json({ message: "Requisição administrativa inválida." }); return; }
  next(error);
});

const ciagFilesGuard = require("./admin/ciag-files-guard");
const ciagFilesDb = require("./services/prisma.service").default;
app.use(ciagFilesGuard.createCiagFilesGuard({
    file: async (id: number) => (await ciagFilesDb.file.findUnique({ where: { id }, select: { storage: { select: { instance: true } } } }))?.storage.instance ?? null,
    publicFile: async (public_id: string) => (await ciagFilesDb.file.findUnique({ where: { public_id }, select: { storage: { select: { instance: true } } } }))?.storage.instance ?? null,
    keyHash: () => process.env["CIAG_FILES_SERVICE_KEY_HASH"],
}));
app.use(filesController.routes);

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
	Logger.error("Internal server error", err);
	res.status(500).send({ message: "Internal server error", cause: err });
});

const LISTEN_PORT = Number(process.env["LISTEN_PORT"]) || 8003;

app.listen(LISTEN_PORT, () => {
	console.log("Server is running on port ", LISTEN_PORT);
	fileCleanupService.start();
});
