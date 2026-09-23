import { Hono } from "hono";
import { inputRouter } from "./input";
import { stagesRouter } from "./stages";
import { viewerRouter } from "./viewer";
import { invalidateViewerCache } from "./cache";

export const scoresRouter = new Hono();

scoresRouter.route("/", inputRouter);
scoresRouter.route("/", stagesRouter);
scoresRouter.route("/", viewerRouter);

export { invalidateViewerCache };
export default scoresRouter;
