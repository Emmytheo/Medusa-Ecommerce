import { createClient, SupabaseClient } from "@supabase/supabase-js";
import {
  CreateUploadSessionInput,
  FinalizedMediaResult,
  FinalizeUploadPayload,
  MediaAssetRow,
  PosterUploadInstruction,
  ProviderCapabilities,
  UploadSessionInstruction,
  VideoStorageAdapter,
} from "../types";

const MIME_TO_VIDEO_EXT: Record<string, string> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-m4v": "m4v",
  "video/3gpp": "3gp",
  "video/ogg": "ogv",
};

export class SupabaseVideoAdapter implements VideoStorageAdapter {
  readonly id = "supabase" as const;
  readonly displayName = "Supabase Storage (afrio_videos)";
  readonly capabilities: ProviderCapabilities = {
    directUpload: true,
    resumable: true,
    adaptiveHls: false,
    autoTranscode: false,
    autoPoster: false,
    maxFileSizeMb: 50,
  };

  private getSupabaseUrl(): string {
    const direct = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    if (direct && direct.includes("supabase.co")) return direct;
    const ref = (process.env.STORAGE_BUCKET_REF || "").trim();
    if (ref) return `https://${ref}.supabase.co`;
    return direct;
  }

  private getServiceKey(): string {
    return (
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.STORAGE_SERVICE_KEY ||
      ""
    ).trim();
  }

  private getBucket(): string {
    return (process.env.VIDEO_STORAGE_BUCKET || "afrio_videos").trim();
  }

  isConfigured(): boolean {
    return Boolean(this.getSupabaseUrl() && this.getServiceKey());
  }

  private getClient(): SupabaseClient {
    const url = this.getSupabaseUrl();
    const key = this.getServiceKey();
    if (!url || !key) {
      throw new Error("Supabase video storage credentials are not configured.");
    }
    return createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  private resolveExtension(filename: string, mimeType: string): string {
    const mapped = MIME_TO_VIDEO_EXT[mimeType.toLowerCase()];
    if (mapped) return mapped;
    const ext = (filename.split(".").pop() || "mp4")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    return ext && ext.length <= 5 ? ext : "mp4";
  }

  async createUploadSession(
    input: CreateUploadSessionInput
  ): Promise<UploadSessionInstruction> {
    const supabase = this.getClient();
    const bucket = this.getBucket();
    const safeEntityId = input.entityId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "general";
    const ext = this.resolveExtension(input.filename, input.mimeType);
    const storagePath = `${input.entityType}/${safeEntityId}/${input.assetId}.${ext}`;

    const { data: signed, error } = await supabase.storage
      .from(bucket)
      .createSignedUploadUrl(storagePath, { upsert: true });

    if (error || !signed?.signedUrl) {
      throw new Error(
        `Supabase signed upload URL failed: ${error?.message || "Unknown error"}`
      );
    }

    const { data: pub } = supabase.storage.from(bucket).getPublicUrl(storagePath);
    const publicUrl = pub.publicUrl;

    let posterUpload: PosterUploadInstruction | undefined;
    if (input.includePosterUpload !== false) {
      const posterPath = `posters/${input.entityType}/${safeEntityId}/${input.assetId}.jpg`;
      const { data: posterSigned, error: posterErr } = await supabase.storage
        .from(bucket)
        .createSignedUploadUrl(posterPath, { upsert: true });
      if (!posterErr && posterSigned?.signedUrl) {
        const { data: posterPub } = supabase.storage.from(bucket).getPublicUrl(posterPath);
        posterUpload = {
          uploadUrl: posterSigned.signedUrl,
          uploadMethod: "signed_put",
          token: posterSigned.token,
          storageBucket: bucket,
          storagePath: posterPath,
          publicUrl: posterPub.publicUrl,
          headers: {
            "Content-Type": "image/jpeg",
            "x-upsert": "true",
          },
        };
      }
    }

    return {
      provider: this.id,
      uploadMethod: "signed_put",
      uploadUrl: signed.signedUrl,
      token: signed.token,
      headers: {
        "Content-Type": input.mimeType || "video/mp4",
        "x-upsert": "true",
      },
      providerAssetId: storagePath,
      storageBucket: bucket,
      storagePath,
      publicUrl,
      thumbnailUrl: posterUpload?.publicUrl,
      posterUpload,
      expiresInSeconds: 7200,
    };
  }

  async finalizeUpload(
    asset: MediaAssetRow,
    payload: FinalizeUploadPayload
  ): Promise<FinalizedMediaResult> {
    const supabase = this.getClient();
    const bucket = asset.storage_bucket || this.getBucket();
    const storagePath = asset.storage_path || asset.provider_asset_id;
    if (!storagePath) {
      throw new Error("Missing storage_path on Supabase video asset.");
    }

    const { data: pub } = supabase.storage.from(bucket).getPublicUrl(storagePath);
    const playbackUrl = pub.publicUrl;

    let thumbnailUrl = payload.thumbnailUrl || asset.thumbnail_url || null;
    if (payload.posterUploaded && asset.poster_storage_path) {
      const { data: posterPub } = supabase.storage
        .from(bucket)
        .getPublicUrl(asset.poster_storage_path);
      thumbnailUrl = posterPub.publicUrl;
    } else if (!payload.posterUploaded && !payload.thumbnailUrl) {
      // Only keep thumbnail_url if poster was actually uploaded or explicitly provided
      thumbnailUrl = asset.metadata?.poster_uploaded ? asset.thumbnail_url : null;
    }

    return {
      status: "ready",
      playbackUrl,
      mp4Url: playbackUrl,
      hlsUrl: null,
      thumbnailUrl,
      durationSeconds: payload.durationSeconds ?? asset.duration_seconds,
      width: payload.width ?? asset.width,
      height: payload.height ?? asset.height,
      sizeBytes: payload.sizeBytes ?? asset.size_bytes,
      metadataPatch: {
        poster_uploaded: Boolean(payload.posterUploaded || thumbnailUrl),
      },
    };
  }

  async deleteAsset(asset: MediaAssetRow): Promise<void> {
    if (!this.isConfigured()) return;
    const supabase = this.getClient();
    const bucket = asset.storage_bucket || this.getBucket();
    const pathsToRemove = [asset.storage_path, asset.poster_storage_path].filter(
      (p): p is string => Boolean(p && p.trim())
    );
    if (pathsToRemove.length === 0) return;
    await supabase.storage.from(bucket).remove(pathsToRemove).catch(() => null);
  }
}
