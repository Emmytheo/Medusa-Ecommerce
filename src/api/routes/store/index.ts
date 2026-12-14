import { Router } from "express";
import customRouteHandler from "./custom-route-handler";
import attachStoreMediaRoutes from "./media";
import attachStoreTrackingRoutes from "./tracking";
import { wrapHandler } from "@medusajs/utils";

// Initialize a custom router
const router = Router();

export function attachStoreRoutes(storeRouter: Router) {
  // Attach our router to a custom path on the store router
  storeRouter.use("/custom", router);

  // Define a GET endpoint on the root route of our custom path
  router.get("/", wrapHandler(customRouteHandler));

  // Platform-wide multi-provider video/media read endpoint
  attachStoreMediaRoutes(storeRouter);

  // Public & authenticated shipment/order tracking endpoints
  attachStoreTrackingRoutes(storeRouter);
}
