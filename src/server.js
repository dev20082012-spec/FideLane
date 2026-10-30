import "dotenv/config";
import express from "express";
import { db } from "./prisma/db.js";
const app = express();
const port = Number(process.env.PORT ?? 3000);
app.use(express.json());
app.get("/health", async (_req, res) => {
    try {
        await db.orm.public.User.first();
        res.status(200).json({
            status: "ok",
            database: "connected",
            orm: "Prisma 8",
        });
    }
    catch (error) {
        console.error("Health Check failed:", error);
        res.status(503).json({
            status: "error",
            database: "disconnected",
        });
    }
});
app.listen(port, () => {
    console.log(`fidelane running at https://localhost:${port}`);
});
//# sourceMappingURL=server.js.map