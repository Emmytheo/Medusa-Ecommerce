import {
  CreateUploadSessionInput,
  FinalizedMediaResult,
  FinalizeUploadPayload,
  MediaAssetRow,
  NormalizedWebhookEvent,
  ProviderCapabilities,
  UploadSessionInstruction,
  VideoStorageAdapter,
} from "../types";

/**
 * Mux Video Direct Upload adapter.
 * Automatically activates once MUX_TOKEN_ID and MUX_TOKEN_SECRET are set in .env.
 */
export class MuxVideoAdapter implements VideoStorageAdapter {
  readonly id = "mux" as const;
  readonly displayName = "Mux Video (Adaptive HLS)";
  readonly capabilities: ProviderCapabilities = {
    directUpload: true,
    resumable: true,
    adaptiveHls: true,
    autoTranscode: true,
    autoPoster: true,
    maxFileSizeMb: 250,
  };

  private getAuthHeader(): string {
    const id = (process.env.MUX_TOKEN_ID || "").trim();
    const secret = (process.env.MUX_TOKEN_SECRET || "").trim();
    return `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
  }

  isConfigured(): boolean {
    return Boolean(
      (process.env.MUX_TOKEN_ID || "").trim() &&
        (process.env.MUX_TOKEN_SECRET || "").trim()
    );
  }

  async createUploadSession(
    input: CreateUploadSessionInput
  ): Promise<UploadSessionInstruction> {
    if (!this.isConfigured()) {
      throw new Error("Mux credentials are not configured.");
    }

    const res = await fetch("https://api.mux.com/video/v1/uploads", {
      method: "POST",
      headers: {
        Authorization: this.getAuthHeader(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        cors_origin: "*",
        new_asset_settings: {
          playback_policy: ["public"],
          passthrough: JSON.stringify({
            asset_id: input.assetId,
            entity_type: input.entityType,
            entity_id: input.entityId,
          }),
        },
      }),
    });

    const json: any = await res.json().catch(() => null);
    if (!res.ok || !json?.data?.url || !json?.data?.id) {
      throw new Error(`Mux direct upload failed: HTTP ${res.status}`);
    }

    return {
      provider: this.id,
      uploadMethod: "signed_put",
      uploadUrl: String(json.data.url),
      headers: { "Content-Type": input.mimeType || "video/mp4" },
      providerAssetId: String(json.data.id),
      expiresInSeconds: 3600,
    };
  }

  async finalizeUpload(
    asset: MediaAssetRow,
    payload: FinalizeUploadPayload
  ): Promise<FinalizedMediaResult> {
    return {
      status: asset.hls_url ? "ready" : "processing",
      playbackUrl: asset.hls_url || asset.playback_url || null,
      hlsUrl: asset.hls_url || null,
      mp4Url: asset.mp4_url || null,
      thumbnailUrl: payload.thumbnailUrl || asset.thumbnail_url || null,
      durationSeconds: payload.durationSeconds ?? asset.duration_seconds,
      width: payload.width ?? asset.width,
      height: payload.height ?? asset.height,
      sizeBytes: payload.sizeBytes ?? asset.size_bytes,
    };
  }

  async deleteAsset(asset: MediaAssetRow): Promise<void> {
    if (!this.isConfigured()) return;
    const muxAssetId = asset.metadata?.mux_asset_id || asset.provider_asset_id;
    if (!muxAssetId) return;
    await fetch(`https://api.mux.com/video/v1/assets/${muxAssetId}`, {
      method: "DELETE",
      headers: { Authorization: this.getAuthHeader() },
    }).catch(() => null);
  }

  async handleWebhook(
    _headers: Record<string, string | string[] | undefined>,
    body: any
  ): Promise<NormalizedWebhookEvent | null> {
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    const type = parsed?.type;
    const data = parsed?.data;
    if (!data) return null;

    const uploadId = data.upload_id || data.id;
    if (!uploadId) return null;

    if (type === "video.asset.ready") {
      const playbackId = data.playback_ids?.[0]?.id;
      const hlsUrl = playbackId ? `https://stream.mux.com/${playbackId}.m3u8` : null;
      const thumbnailUrl = playbackId
        ? `https://image.mux.com/${playbackId}/thumbnail.jpg`
        : null;
      return {
        provider: this.id,
        providerAssetId: String(uploadId),
        status: "ready",
        playbackUrl: hlsUrl,
        hlsUrl,
        thumbnailUrl,
        durationSeconds: typeof data.duration === "number" ? data.duration : null,
      };
    }

    if (type === "video.asset.errored") {
      return {
        provider: this.id,
        providerAssetId: String(uploadId),
        status: "failed",
        errorMessage: data.errors?.messages?.join("; ") || "Mux encoding error",
      };
    }

    return null;
  }
}
