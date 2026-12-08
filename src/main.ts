import { ReportArchiveUnavailable } from "./utils/report-archives";
import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import filesController from "./controllers/files.controller";
import { Logger } from "@in.pulse-crm/utils";
import fileCleanupService from "./services/file-cleanup.service";
import adminRouter from "./admin/admin-router";
import whatsappProfilePhotosRouter from "./controllers/whatsapp-profile-photos.router";

const app = express();

app.use(cors());
app.use(whatsappProfilePhotosRouter);
app.use(express.json());
app.use(adminRouter);
app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
  if (req.path === "/api/internal/admin") { res.status((error as { status?: number })?.status === 413 ? 413 : 400).json({ message: "Requisição administrativa inválida." }); return; }
  next(error);
});

app.use(filesController.routes);

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
	if (err instanceof ReportArchiveUnavailable) {
		res.status(404).send({ message: "Arquivo não encontrado" });
		return;
	}
	if (_req.path.startsWith("/api/internal/reports/archives/")) {
		Logger.error("Operação de arquivo de relatório: " + err.constructor.name);
		res.status(500).send({ message: "Não foi possível acessar o arquivo de relatório" });
		return;
	}

	Logger.error("Internal server error", err);
	res.status(500).send({ message: "Internal server error", cause: err });
});

const LISTEN_PORT = Number(process.env["LISTEN_PORT"]) || 8003;

app.listen(LISTEN_PORT, () => {
	console.log("Server is running on port ", LISTEN_PORT);
	fileCleanupService.start();
});
