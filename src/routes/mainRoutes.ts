import { Router } from "express";
import { createAiVisibilityRouter } from "./aiVisibilityRoutes";

const mainRouter = Router();

mainRouter.get("/health", () => {
    return {
        message: "API is running",
    };
});

mainRouter.use("/ai-visibility", createAiVisibilityRouter());

export default mainRouter;