import { Router } from "express";
import { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import { wrapHandler } from "@medusajs/utils";
import { mediaPipelineService } from "../../../services/media/media-pipeline-service";

export default function attachStoreMediaRoutes(storeRouter: Router) {
  const router = Router();

  /**
   * GET /store/media
   * Public endpoint returning ready videos for products, stores, market stories, banners, or academy.
   */
  router.get(
    "/",
    wrapHandler(async (req: MedusaRequest, res: MedusaResponse) => {
      const manager = req.scope.resolve("manager");
      const assets = await mediaPipelineService.listAssets(manager, {
        entityType: req.query.entity_type ? String(req.query.entity_type) : undefined,
        entityId: req.query.entity_id ? String(req.query.entity_id) : undefined,
        storeId: req.query.store_id ? String(req.query.store_id) : undefined,
        featured: req.query.featured === "true" || req.query.featured === "1",
        limit: req.query.limit ? Number(req.query.limit) : 30,
        publicOnly: true,
      });
      res.status(200).json({ assets, count: assets.length });
    })
  );

  storeRouter.use("/media", router);
}
