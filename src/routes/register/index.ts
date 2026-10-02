import { Hono } from "hono";
import { submitRouter } from "./submit";
import { profileRouter } from "./profile";
import { dashboardRouter } from "./dashboard";
import { officialRouter } from "./official";

export const registerRouter = new Hono();

// Mount all modular register sub-routers
registerRouter.route("/", submitRouter);
registerRouter.route("/", profileRouter);
registerRouter.route("/", dashboardRouter);
registerRouter.route("/", officialRouter);

export default registerRouter;
