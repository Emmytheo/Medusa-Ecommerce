import { Router } from "express";
import { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import { wrapHandler } from "@medusajs/utils";
import { mediaPipelineService, MediaPipelineService } from "../../../services/media/media-pipeline-service";
import { mediaProviderRegistry } from "../../../services/media/media-provider-registry";

async function resolveAuthenticatedActor(req: MedusaRequest, res: MedusaResponse) {
  let user: any = null;
  try {
    user = req.scope.resolve("loggedInUser");
  } catch (_) {}

  if (!user) {
    user = (req as any).user;
  }

  let userId =
    user?.id ||
    (req as any).user?.id ||
    (req as any).user?.userId ||
    (req as any).session?.user_id ||
    req.headers["x-user-id"] ||
    req.body?.user_id;

  const userService = req.scope.resolve("userService");
  const emailCandidate =
    req.body?.email || req.headers["x-user-email"] || req.query?.email;

  if (!userId && emailCandidate && typeof emailCandidate === "string") {
    try {
      const found = await userService.list(
        { email: emailCandidate.trim().toLowerCase() },
        { take: 1 }
      );
      if (found && found.length > 0) {
        user = found[0];
        userId = user.id;
      }
    } catch (_) {}
  }

  if (!userId) {
    res.status(401).json({ message: "Unauthorized. Please log in." });
    return null;
  }

  if (!user || !user.id || !user.email || !user.metadata) {
    try {
      user = await userService.retrieve(userId, { relations: ["store"] });
    } catch (_) {
      res.status(401).json({ message: "Unauthorized. User not found." });
      return null;
    }
  }

  return MediaPipelineService.buildActorFromUser(user);
}

export default function attachAdminMediaRoutes(adminRouter: Router) {
  const router = Router();

  /**
   * GET /admin/media/providers
   * Returns all installed video providers, active default, and per-entity multi-provider routing.
   */
  router.get(
    "/providers",
    wrapHandler(async (req: MedusaRequest, res: MedusaResponse) => {
      const actor = await resolveAuthenticatedActor(req, res);
      if (!actor) return;
      res.status(200).json(mediaProviderRegistry.getStatusReport());
    })
  );

  /**
   * GET /admin/media
   * Lists media assets (scoped to the actor's store if non-admin and requesting vendor assets).
   */
  router.get(
    "/",
    wrapHandler(async (req: MedusaRequest, res: MedusaResponse) => {
      const actor = await resolveAuthenticatedActor(req, res);
      if (!actor) return;

      const manager = req.scope.resolve("manager");
      const entityType = req.query.entity_type ? String(req.query.entity_type) : undefined;
      const entityId = req.query.entity_id ? String(req.query.entity_id) : undefined;
      const provider = req.query.provider ? String(req.query.provider) : undefined;
      const status = req.query.status ? String(req.query.status) : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 50;

      // Non-admins without an explicit entityId only see their own store's videos
      const scopedStoreId =
        !actor.isSuperAdmin && !entityId
          ? actor.storeId || "__none__"
          : req.query.store_id
          ? String(req.query.store_id)
          : undefined;

      const assets = await mediaPipelineService.listAssets(manager, {
        entityType,
        entityId,
        storeId: scopedStoreId,
        provider,
        status,
        limit,
        publicOnly: false,
      });

      res.status(200).json({ assets, count: assets.length });
    })
  );

  /**
   * POST /admin/media/upload-session
   * Creates a provider-routed direct upload URL (video + optional poster) without proxying bytes through EC2.
   */
  router.post(
    "/upload-session",
    wrapHandler(async (req: MedusaRequest, res: MedusaResponse) => {
      const actor = await resolveAuthenticatedActor(req, res);
      if (!actor) return;

      const manager = req.scope.resolve("manager");
      try {
        const result = await mediaPipelineService.createUploadSession(manager, actor, req.body || {});
        res.status(200).json(result);
      } catch (err: any) {
        res.status(err?.statusCode || 400).json({
          message: err?.message || "Could not initialize video upload session.",
        });
      }
    })
  );

  /**
   * POST /admin/media/:id/complete
   * Finalizes direct upload, marks asset ready (or processing for async transcoders), and syncs entity mirrors.
   */
  router.post(
    "/:id/complete",
    wrapHandler(async (req: MedusaRequest, res: MedusaResponse) => {
      const actor = await resolveAuthenticatedActor(req, res);
      if (!actor) return;

      const manager = req.scope.resolve("manager");
      try {
        const body = req.body || {};
        const asset = await mediaPipelineService.finalizeUpload(manager, actor, req.params.id, {
          durationSeconds:
            body.duration_seconds !== undefined ? Number(body.duration_seconds) : undefined,
          width: body.width !== undefined ? Number(body.width) : undefined,
          height: body.height !== undefined ? Number(body.height) : undefined,
          sizeBytes: body.size_bytes !== undefined ? Number(body.size_bytes) : undefined,
          thumbnailUrl: body.thumbnail_url,
          posterUploaded: Boolean(body.poster_uploaded),
          title: body.title,
          caption: body.caption,
        });
        res.status(200).json({ asset });
      } catch (err: any) {
        res.status(err?.statusCode || 400).json({
          message: err?.message || "Failed to finalize video upload.",
        });
      }
    })
  );

  /**
   * PATCH /admin/media/:id
   * Updates title, caption, sort_order, is_featured, or thumbnail_url.
   */
  router.patch(
    "/:id",
    wrapHandler(async (req: MedusaRequest, res: MedusaResponse) => {
      const actor = await resolveAuthenticatedActor(req, res);
      if (!actor) return;

      const manager = req.scope.resolve("manager");
      try {
        const asset = await mediaPipelineService.updateAsset(
          manager,
          actor,
          req.params.id,
          req.body || {}
        );
        res.status(200).json({ asset });
      } catch (err: any) {
        res.status(err?.statusCode || 400).json({
          message: err?.message || "Failed to update media asset.",
        });
      }
    })
  );

  /**
   * DELETE /admin/media/:id
   * Deletes the remote video via its own provider adapter, soft-deletes the DB record, and re-syncs entity mirror.
   */
  router.delete(
    "/:id",
    wrapHandler(async (req: MedusaRequest, res: MedusaResponse) => {
      const actor = await resolveAuthenticatedActor(req, res);
      if (!actor) return;

      const manager = req.scope.resolve("manager");
      try {
        const result = await mediaPipelineService.deleteAsset(manager, actor, req.params.id);
        res.status(200).json(result);
      } catch (err: any) {
        res.status(err?.statusCode || 400).json({
          message: err?.message || "Failed to delete media asset.",
        });
      }
    })
  );

  adminRouter.use("/media", router);
}
