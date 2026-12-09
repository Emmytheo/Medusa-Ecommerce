import crypto from "crypto";
import { mediaProviderRegistry } from "./media-provider-registry";
import {
  ALLOWED_VIDEO_MIME_TYPES,
  ENTITY_VIDEO_LIMITS,
  FinalizeUploadPayload,
  MediaAssetRow,
  MediaEntityType,
  VALID_ENTITY_TYPES,
  VideoProviderId,
} from "./types";

function getRows(res: any): any[] {
  if (!res) return [];
  if (Array.isArray(res)) {
    // TypeORM Postgres returns [rows[], affectedCount] for UPDATE/DELETE ... RETURNING *
    if (res.length === 2 && Array.isArray(res[0]) && typeof res[1] === "number") {
      return res[0];
    }
    return res;
  }
  if (Array.isArray(res.rows)) return res.rows;
  return [];
}

function generateAssetId(): string {
  const rand = crypto.randomBytes(10).toString("hex");
  return `vid_${Date.now().toString(36)}_${rand}`;
}

export interface MediaActor {
  userId: string;
  email?: string | null;
  role?: string | null;
  storeId?: string | null;
  logisticsOrgId?: string | null;
  isSuperAdmin: boolean;
  allowedScopes: string[];
}

export class MediaPipelineService {
  /**
   * Resolves normalized MediaActor RBAC permissions from a Medusa user row.
   */
  static buildActorFromUser(user: any): MediaActor {
    const meta = user?.metadata && typeof user.metadata === "object" ? user.metadata : {};
    const dbRole = String(user?.role || "").toLowerCase();
    const rawScopes = Array.isArray(meta.allowed_scopes)
      ? meta.allowed_scopes.map((s: any) => String(s).toLowerCase())
      : [];
    const isSuperAdmin =
      dbRole === "admin" ||
      meta.is_super_admin === true ||
      rawScopes.includes("admin");

    const scopes = new Set<string>(rawScopes);
    if (isSuperAdmin) {
      ["admin", "vendor", "logistics", "rider", "intern"].forEach((s) => scopes.add(s));
    }
    if (user?.store_id || meta.store_id) scopes.add("vendor");
    if (meta.logistics_org_id) {
      scopes.add("logistics");
      scopes.add("rider");
    }
    if (String(meta.account_type || "").toLowerCase() === "intern") {
      scopes.add("intern");
    }

    return {
      userId: String(user.id),
      email: user.email || null,
      role: dbRole || "member",
      storeId: user.store_id || meta.store_id || null,
      logisticsOrgId: meta.logistics_org_id ? String(meta.logistics_org_id) : null,
      isSuperAdmin,
      allowedScopes: Array.from(scopes),
    };
  }

  /**
   * Verifies that the authenticated actor is permitted to attach/modify media for the target entity.
   */
  async assertEntityWriteAccess(
    manager: any,
    actor: MediaActor,
    entityType: MediaEntityType,
    entityId: string
  ): Promise<{ resolvedStoreId: string | null; resolvedLogisticsOrgId: string | null }> {
    if (actor.isSuperAdmin) {
      let resolvedStoreId = actor.storeId || null;
      if (entityType === "product" && entityId) {
        const rows = getRows(
          await manager.query('SELECT store_id FROM "product" WHERE id = $1 LIMIT 1', [entityId]).catch(() => [])
        );
        if (rows[0]?.store_id) resolvedStoreId = rows[0].store_id;
      } else if (entityType === "store_intro" && entityId) {
        resolvedStoreId = entityId;
      }
      return { resolvedStoreId, resolvedLogisticsOrgId: actor.logisticsOrgId || null };
    }

    if (entityType === "product") {
      const rows = getRows(
        await manager.query('SELECT id, store_id FROM "product" WHERE id = $1 LIMIT 1', [entityId])
      );
      if (rows.length === 0) {
        throw Object.assign(new Error("Target product not found."), { statusCode: 404 });
      }
      const productStoreId = rows[0].store_id;
      if (!actor.storeId || (productStoreId && productStoreId !== actor.storeId)) {
        throw Object.assign(new Error("You can only upload videos for products in your own store."), {
          statusCode: 403,
        });
      }
      return { resolvedStoreId: productStoreId || actor.storeId, resolvedLogisticsOrgId: null };
    }

    if (entityType === "store_intro") {
      if (!actor.storeId || (entityId !== actor.storeId && entityId !== "my_store")) {
        throw Object.assign(new Error("You can only manage intro videos for your own store."), {
          statusCode: 403,
        });
      }
      return { resolvedStoreId: actor.storeId, resolvedLogisticsOrgId: null };
    }

    if (entityType === "delivery_pod") {
      const hasLogisticsScope =
        actor.allowedScopes.includes("logistics") || actor.allowedScopes.includes("rider");
      if (!hasLogisticsScope) {
        throw Object.assign(
          new Error("Only Logistics Hub or Field Rider operators can upload delivery proof videos."),
          { statusCode: 403 }
        );
      }
      return {
        resolvedStoreId: null,
        resolvedLogisticsOrgId: actor.logisticsOrgId || null,
      };
    }

    if (
      entityType === "market_story" ||
      entityType === "market_ad" ||
      entityType === "intern_academy"
    ) {
      if (!actor.allowedScopes.includes("intern")) {
        throw Object.assign(
          new Error("Admin or Field Growth BI access is required for market/academy videos."),
          { statusCode: 403 }
        );
      }
      return { resolvedStoreId: null, resolvedLogisticsOrgId: null };
    }

    if (entityType === "platform_banner") {
      throw Object.assign(
        new Error("Super Admin access is required to manage platform banner videos."),
        { statusCode: 403 }
      );
    }

    return {
      resolvedStoreId: actor.storeId || null,
      resolvedLogisticsOrgId: actor.logisticsOrgId || null,
    };
  }

  async createUploadSession(
    manager: any,
    actor: MediaActor,
    params: {
      entity_type: string;
      entity_id: string;
      filename?: string;
      mime_type?: string;
      size_bytes?: number;
      title?: string;
      caption?: string;
      provider?: string;
      include_poster?: boolean;
    }
  ) {
    const entityType = String(params.entity_type || "general").trim().toLowerCase() as MediaEntityType;
    if (!VALID_ENTITY_TYPES.includes(entityType)) {
      throw Object.assign(
        new Error(`Unsupported entity_type "${entityType}". Allowed: ${VALID_ENTITY_TYPES.join(", ")}`),
        { statusCode: 400 }
      );
    }

    const rawEntityId = String(params.entity_id || "").trim();
    const entityId =
      entityType === "store_intro" && (!rawEntityId || rawEntityId === "my_store")
        ? actor.storeId || rawEntityId
        : rawEntityId || (entityType === "platform_banner" ? "global" : "");

    if (!entityId) {
      throw Object.assign(new Error("entity_id is required."), { statusCode: 400 });
    }

    const mimeType = String(params.mime_type || "video/mp4").trim().toLowerCase();
    if (!ALLOWED_VIDEO_MIME_TYPES.includes(mimeType)) {
      throw Object.assign(
        new Error(
          `Unsupported video MIME type "${mimeType}". Allowed: ${ALLOWED_VIDEO_MIME_TYPES.join(", ")}`
        ),
        { statusCode: 400 }
      );
    }

    const { resolvedStoreId, resolvedLogisticsOrgId } = await this.assertEntityWriteAccess(
      manager,
      actor,
      entityType,
      entityId
    );

    const requestedProvider = actor.isSuperAdmin ? params.provider : null;
    const adapter = mediaProviderRegistry.resolveForEntity(entityType, requestedProvider);
    const limits = ENTITY_VIDEO_LIMITS[entityType];
    const providerMaxBytes = adapter.capabilities.maxFileSizeMb * 1024 * 1024;
    const effectiveMaxBytes = Math.max(limits.maxSizeBytes, providerMaxBytes);

    const sizeBytes = Number(params.size_bytes || 0);
    if (sizeBytes > 0 && sizeBytes > effectiveMaxBytes) {
      const mbLimit = Math.round(effectiveMaxBytes / (1024 * 1024));
      throw Object.assign(
        new Error(`Video exceeds the ${mbLimit} MB limit for ${adapter.displayName}.`),
        { statusCode: 400 }
      );
    }

    // Check max active count per entity
    const countRows = getRows(
      await manager.query(
        `SELECT COUNT(*)::int AS cnt FROM public.media_assets
         WHERE entity_type = $1 AND entity_id = $2 AND deleted_at IS NULL AND status IN ('ready', 'processing')`,
        [entityType, entityId]
      )
    );
    const existingCount = Number(countRows[0]?.cnt || 0);
    if (existingCount >= limits.maxCountPerEntity) {
      throw Object.assign(
        new Error(
          `Maximum of ${limits.maxCountPerEntity} videos reached for this ${entityType.replace("_", " ")}. Delete an older video first.`
        ),
        { statusCode: 400 }
      );
    }

    const assetId = generateAssetId();
    const filename = (params.filename || `${assetId}.mp4`).trim();

    const uploadInstruction = await adapter.createUploadSession({
      assetId,
      entityType,
      entityId,
      filename,
      mimeType,
      sizeBytes: sizeBytes > 0 ? sizeBytes : undefined,
      maxDurationSeconds: limits.maxDurationSeconds,
      includePosterUpload: params.include_poster !== false,
    });

    const insertRows = getRows(
      await manager.query(
        `INSERT INTO public.media_assets (
          id, owner_user_id, store_id, logistics_org_id,
          entity_type, entity_id, media_type, provider, provider_asset_id,
          storage_bucket, storage_path, poster_storage_path,
          playback_url, mp4_url, hls_url, thumbnail_url,
          mime_type, original_filename, title, caption,
          size_bytes, sort_order, is_featured, status, metadata
        ) VALUES (
          $1, $2, $3, $4,
          $5, $6, 'video', $7, $8,
          $9, $10, $11,
          $12, $13, $14, $15,
          $16, $17, $18, $19,
          $20, $21, $22, 'uploading', $23::jsonb
        ) RETURNING *`,
        [
          assetId,
          actor.userId,
          resolvedStoreId,
          resolvedLogisticsOrgId,
          entityType,
          entityId,
          adapter.id,
          uploadInstruction.providerAssetId,
          uploadInstruction.storageBucket || null,
          uploadInstruction.storagePath || null,
          uploadInstruction.posterUpload?.storagePath || null,
          uploadInstruction.publicUrl || null,
          adapter.id === "supabase" ? uploadInstruction.publicUrl || null : null,
          uploadInstruction.hlsUrl || null,
          uploadInstruction.thumbnailUrl || null,
          mimeType,
          filename,
          params.title?.trim() || null,
          params.caption?.trim() || null,
          sizeBytes > 0 ? sizeBytes : null,
          existingCount,
          existingCount === 0,
          JSON.stringify({
            max_duration_seconds: limits.maxDurationSeconds,
            created_by_email: actor.email || null,
          }),
        ]
      )
    );

    return {
      asset: insertRows[0] as MediaAssetRow,
      upload: uploadInstruction,
      limits: {
        max_size_bytes: effectiveMaxBytes,
        max_duration_seconds: limits.maxDurationSeconds,
        max_count_per_entity: limits.maxCountPerEntity,
      },
    };
  }

  async finalizeUpload(
    manager: any,
    actor: MediaActor,
    assetId: string,
    payload: FinalizeUploadPayload
  ): Promise<MediaAssetRow> {
    const asset = await this.getAssetById(manager, assetId);
    if (!asset || asset.deleted_at) {
      throw Object.assign(new Error("Media asset not found."), { statusCode: 404 });
    }

    await this.assertEntityWriteAccess(manager, actor, asset.entity_type, asset.entity_id);

    const adapter = mediaProviderRegistry.getAdapterById(asset.provider);
    if (!adapter) {
      throw Object.assign(new Error(`No adapter registered for provider "${asset.provider}".`), {
        statusCode: 500,
      });
    }

    const finalized = await adapter.finalizeUpload(asset, payload);
    const nextMeta = {
      ...(asset.metadata || {}),
      ...(finalized.metadataPatch || {}),
      finalized_at: new Date().toISOString(),
    };

    const updatedRows = getRows(
      await manager.query(
        `UPDATE public.media_assets
         SET status = $2,
             playback_url = $3,
             mp4_url = $4,
             hls_url = $5,
             thumbnail_url = $6,
             duration_seconds = COALESCE($7, duration_seconds),
             width = COALESCE($8, width),
             height = COALESCE($9, height),
             size_bytes = COALESCE($10, size_bytes),
             title = COALESCE($11, title),
             caption = COALESCE($12, caption),
             metadata = $13::jsonb,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          assetId,
          finalized.status,
          finalized.playbackUrl,
          finalized.mp4Url,
          finalized.hlsUrl,
          finalized.thumbnailUrl,
          finalized.durationSeconds ?? null,
          finalized.width ?? null,
          finalized.height ?? null,
          finalized.sizeBytes ?? null,
          payload.title !== undefined ? payload.title.trim() || null : null,
          payload.caption !== undefined ? payload.caption.trim() || null : null,
          JSON.stringify(nextMeta),
        ]
      )
    );

    const updated = updatedRows[0] as MediaAssetRow;
    if (updated.status === "ready") {
      await this.syncEntityVideoMirror(manager, updated.entity_type, updated.entity_id);
    }
    return updated;
  }

  async updateAsset(
    manager: any,
    actor: MediaActor,
    assetId: string,
    patch: {
      title?: string | null;
      caption?: string | null;
      sort_order?: number;
      is_featured?: boolean;
      thumbnail_url?: string | null;
    }
  ): Promise<MediaAssetRow> {
    const asset = await this.getAssetById(manager, assetId);
    if (!asset || asset.deleted_at) {
      throw Object.assign(new Error("Media asset not found."), { statusCode: 404 });
    }

    await this.assertEntityWriteAccess(manager, actor, asset.entity_type, asset.entity_id);

    if (patch.is_featured === true) {
      await manager.query(
        `UPDATE public.media_assets
         SET is_featured = FALSE, updated_at = NOW()
         WHERE entity_type = $1 AND entity_id = $2 AND id <> $3 AND deleted_at IS NULL`,
        [asset.entity_type, asset.entity_id, assetId]
      );
    }

    const updatedRows = getRows(
      await manager.query(
        `UPDATE public.media_assets
         SET title = CASE WHEN $2::boolean THEN $3 ELSE title END,
             caption = CASE WHEN $4::boolean THEN $5 ELSE caption END,
             sort_order = COALESCE($6, sort_order),
             is_featured = COALESCE($7, is_featured),
             thumbnail_url = CASE WHEN $8::boolean THEN $9 ELSE thumbnail_url END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          assetId,
          patch.title !== undefined,
          patch.title !== undefined ? (patch.title ? patch.title.trim() : null) : null,
          patch.caption !== undefined,
          patch.caption !== undefined ? (patch.caption ? patch.caption.trim() : null) : null,
          typeof patch.sort_order === "number" ? patch.sort_order : null,
          typeof patch.is_featured === "boolean" ? patch.is_featured : null,
          patch.thumbnail_url !== undefined,
          patch.thumbnail_url !== undefined ? patch.thumbnail_url : null,
        ]
      )
    );

    const updated = updatedRows[0] as MediaAssetRow;
    await this.syncEntityVideoMirror(manager, updated.entity_type, updated.entity_id);
    return updated;
  }

  async deleteAsset(manager: any, actor: MediaActor, assetId: string): Promise<{ deleted: boolean; id: string }> {
    const asset = await this.getAssetById(manager, assetId);
    if (!asset || asset.deleted_at) {
      return { deleted: true, id: assetId };
    }

    await this.assertEntityWriteAccess(manager, actor, asset.entity_type, asset.entity_id);

    // Delete from the asset's OWN provider adapter (supports mixed/historical providers seamlessly!)
    const adapter = mediaProviderRegistry.getAdapterById(asset.provider);
    if (adapter) {
      await adapter.deleteAsset(asset).catch(() => null);
    }

    await manager.query(
      `UPDATE public.media_assets SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [assetId]
    );

    await this.syncEntityVideoMirror(manager, asset.entity_type, asset.entity_id);
    return { deleted: true, id: assetId };
  }

  async listAssets(
    manager: any,
    filters: {
      entityType?: string;
      entityId?: string;
      storeId?: string;
      provider?: string;
      status?: string;
      featured?: boolean;
      limit?: number;
      publicOnly?: boolean;
    }
  ): Promise<MediaAssetRow[]> {
    const clauses: string[] = ["deleted_at IS NULL"];
    const values: any[] = [];

    if (filters.publicOnly) {
      clauses.push("status = 'ready'");
    } else if (filters.status) {
      values.push(filters.status);
      clauses.push(`status = $${values.length}`);
    }

    if (filters.entityType) {
      values.push(filters.entityType.trim().toLowerCase());
      clauses.push(`entity_type = $${values.length}`);
    }
    if (filters.entityId) {
      values.push(filters.entityId.trim());
      clauses.push(`entity_id = $${values.length}`);
    }
    if (filters.storeId) {
      values.push(filters.storeId.trim());
      clauses.push(`store_id = $${values.length}`);
    }
    if (filters.provider) {
      values.push(filters.provider.trim().toLowerCase());
      clauses.push(`provider = $${values.length}`);
    }
    if (filters.featured === true) {
      clauses.push("is_featured = TRUE");
    }

    const limit = Math.min(Math.max(Number(filters.limit || 50), 1), 100);
    values.push(limit);

    const rows = getRows(
      await manager.query(
        `SELECT * FROM public.media_assets
         WHERE ${clauses.join(" AND ")}
         ORDER BY is_featured DESC, sort_order ASC, created_at DESC
         LIMIT $${values.length}`,
        values
      )
    );
    return rows as MediaAssetRow[];
  }

  async getAssetById(manager: any, id: string): Promise<MediaAssetRow | null> {
    const rows = getRows(
      await manager.query(`SELECT * FROM public.media_assets WHERE id = $1 LIMIT 1`, [id])
    );
    return (rows[0] as MediaAssetRow) || null;
  }

  async handleProviderWebhook(
    manager: any,
    providerId: VideoProviderId,
    headers: Record<string, string | string[] | undefined>,
    body: any
  ): Promise<{ handled: boolean; asset_id?: string; status?: string }> {
    const adapter = mediaProviderRegistry.getAdapterById(providerId);
    if (!adapter || !adapter.handleWebhook) {
      return { handled: false };
    }
    const event = await adapter.handleWebhook(headers, body);
    if (!event) return { handled: false };

    const rows = getRows(
      await manager.query(
        `UPDATE public.media_assets
         SET status = $3,
             playback_url = COALESCE($4, playback_url),
             mp4_url = COALESCE($5, mp4_url),
             hls_url = COALESCE($6, hls_url),
             thumbnail_url = COALESCE($7, thumbnail_url),
             duration_seconds = COALESCE($8, duration_seconds),
             width = COALESCE($9, width),
             height = COALESCE($10, height),
             size_bytes = COALESCE($11, size_bytes),
             metadata = COALESCE(metadata, '{}'::jsonb) || $12::jsonb,
             updated_at = NOW()
         WHERE provider = $1 AND provider_asset_id = $2 AND deleted_at IS NULL
         RETURNING *`,
        [
          providerId,
          event.providerAssetId,
          event.status,
          event.playbackUrl ?? null,
          event.mp4Url ?? null,
          event.hlsUrl ?? null,
          event.thumbnailUrl ?? null,
          event.durationSeconds ?? null,
          event.width ?? null,
          event.height ?? null,
          event.sizeBytes ?? null,
          JSON.stringify({
            last_webhook_at: new Date().toISOString(),
            ...(event.errorMessage ? { webhook_error: event.errorMessage } : {}),
          }),
        ]
      )
    );

    const updated = rows[0] as MediaAssetRow | undefined;
    if (updated && updated.status === "ready") {
      await this.syncEntityVideoMirror(manager, updated.entity_type, updated.entity_id);
    }

    return {
      handled: Boolean(updated),
      asset_id: updated?.id,
      status: updated?.status,
    };
  }

  /**
   * Mirrors ready videos into entity metadata JSONB so existing Medusa v1 endpoints
   * (/store/products, /admin/products, store, deliveries) return videos automatically
   * with zero extra client round-trips!
   */
  async syncEntityVideoMirror(
    manager: any,
    entityType: MediaEntityType,
    entityId: string
  ): Promise<void> {
    try {
      const readyVideos = await this.listAssets(manager, {
        entityType,
        entityId,
        publicOnly: true,
        limit: 20,
      });

      const summaries = readyVideos.map((v) => ({
        id: v.id,
        provider: v.provider,
        playback_url: v.playback_url,
        mp4_url: v.mp4_url,
        hls_url: v.hls_url,
        thumbnail_url: v.thumbnail_url,
        title: v.title,
        caption: v.caption,
        duration_seconds: v.duration_seconds !== null ? Number(v.duration_seconds) : null,
        width: v.width,
        height: v.height,
        sort_order: v.sort_order,
        is_featured: v.is_featured,
      }));

      if (entityType === "product") {
        await manager.query(
          `UPDATE "product"
           SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{videos}', $2::jsonb, true),
               updated_at = NOW()
           WHERE id = $1`,
          [entityId, JSON.stringify(summaries)]
        );
      } else if (entityType === "store_intro") {
        const primary = summaries[0] || null;
        await manager.query(
          `UPDATE "store"
           SET metadata = jsonb_set(
                 jsonb_set(COALESCE(metadata, '{}'::jsonb), '{videos}', $2::jsonb, true),
                 '{intro_video}',
                 $3::jsonb,
                 true
               ),
               updated_at = NOW()
           WHERE id = $1`,
          [entityId, JSON.stringify(summaries), JSON.stringify(primary)]
        );
      } else if (entityType === "delivery_pod") {
        await manager.query(
          `UPDATE public.deliveries
           SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{pod_videos}', $2::jsonb, true),
               updated_at = NOW()
           WHERE id = $1`,
          [entityId, JSON.stringify(summaries)]
        );
      }
    } catch (err: any) {
      console.warn(`[MediaPipeline] Entity mirror warning (${entityType}/${entityId}):`, err?.message);
    }
  }
}

export const mediaPipelineService = new MediaPipelineService();
