import { Hono } from "hono";
import { requireAuth } from "../middleware/jwt";

import { statsRouter } from "./admin/stats";
import { participantsRouter } from "./admin/participants";
import { gbtKualifikasiRouter } from "./admin/gbt-kualifikasi";
import { syncRouter } from "./admin/sync";
import { stagesRouter } from "./admin/stages";
import { settingsRouter } from "./admin/settings";
import { usersRouter } from "./admin/users";
import { shootoffRouter } from "./admin/shootoff";
import { gbtEliminasiRouter } from "./admin/gbt-eliminasi";
import { gbtAduanRouter } from "./admin/gbt-aduan";
import { broadcastRouter } from "./admin/broadcast";
import { clubsAdminRouter } from "./admin/clubs";

export const adminRouter = new Hono();

// Wajib Autentikasi untuk seluruh endpoint admin
adminRouter.use("*", requireAuth);

// Mount seluruh domain sub-router
adminRouter.route("/", statsRouter);
adminRouter.route("/", participantsRouter);
adminRouter.route("/", gbtKualifikasiRouter);
adminRouter.route("/", syncRouter);
adminRouter.route("/", stagesRouter);
adminRouter.route("/", settingsRouter);
adminRouter.route("/", usersRouter);
adminRouter.route("/", shootoffRouter);
adminRouter.route("/", gbtEliminasiRouter);
adminRouter.route("/", gbtAduanRouter);
adminRouter.route("/", broadcastRouter);
adminRouter.route("/", clubsAdminRouter);
