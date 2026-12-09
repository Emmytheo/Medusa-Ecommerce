import crypto from "crypto";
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
 * Cloudflare Stream Direct Creator Upload adapter.
 * Automatically activates once CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_STREAM_TOKEN are set in .env.
 * Produces adaptive HLS (.m3u8), auto poster thumbnails, and handles large mobile uploads via Cloudflare edge.
 */
export class CloudflareStreamVideoAdapter implements VideoStorageAdapter {
  readonly id = "cloudflare_stream" as const;
  readonly displayName = "Cloudflare Stream (Adaptive HLS)";
  readonly capabilities: ProviderCapabilities = {
    directUpload: true,
    resumable: true,
    adaptiveHls: true,
    autoTranscode: true,
    autoPoster: true,
    maxFileSizeMb: 200,
  };

  private getAccountId(): string {
    return (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  }

  private getToken(): string {
    return (process.env.CLOUDFLARE_STREAM_TOKEN || "").trim();
  }

  private getCustomerSubdomain(): string {
    return (process.env.CLOUDFLARE_STREAM_SUBDOMAIN || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  }

  isConfigured(): boolean {
    return Boolean(this.getAccountId() && this.getToken());
  }

  private buildHlsUrl(uid: string): string {
    const sub = this.getCustomerSubdomain();
    return sub
      ? `https://${sub}/${uid}/manifest/video.m3u8`
      : `https://videodelivery.net/${uid}/manifest/video.m3u8`;
  }

  private buildPosterUrl(uid: string): string {
    const sub = this.getCustomerSubdomain();
    return sub
      ? `https://${sub}/${uid}/thumbnails/thumbnail.jpg`
      : `https://videodelivery.net/${uid}/thumbnails/thumbnail.jpg`;
  }

  async createUploadSession(
    input: CreateUploadSessionInput
  ): Promise<UploadSessionInstruction> {
    const accountId = this.getAccountId();
    const token = this.getToken();
    if (!accountId || !token) {
      throw new Error("Cloudflare Stream credentials are not configured.");
    }

    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/direct_upload`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          maxDurationSeconds: Math.min(Math.max(input.maxDurationSeconds || 120, 10), 3600),
          meta: {
            asset_id: input.assetId,
            entity_type: input.entityType,
            entity_id: input.entityId,
            name: input.filename,
          },
        }),
      }
    );

    const json: any = await res.json().catch(() => null);
    if (!res.ok || !json?.success || !json?.result?.uploadURL || !json?.result?.uid) {
      throw new Error(
        `Cloudflare Stream direct_upload failed: ${json?.errors?.[0]?.message || `HTTP ${res.status}`}`
      );
    }

    const uid = String(json.result.uid);
    return {
      provider: this.id,
      uploadMethod: "direct_post",
      uploadUrl: String(json.result.uploadURL),
      headers: {},
      providerAssetId: uid,
      hlsUrl: this.buildHlsUrl(uid),
      publicUrl: this.buildHlsUrl(uid),
      thumbnailUrl: this.buildPosterUrl(uid),
      expiresInSeconds: 1800,
    };
  }

  async finalizeUpload(
    asset: MediaAssetRow,
    payload: FinalizeUploadPayload
  ): Promise<FinalizedMediaResult> {
    const uid = asset.provider_asset_id;
    if (!uid) throw new Error("Missing Cloudflare Stream uid.");

    let status: "processing" | "ready" | "failed" = "processing";
    let hlsUrl = asset.hls_url || this.buildHlsUrl(uid);
    let mp4Url: string | null = asset.mp4_url || null;
    let thumbnailUrl = payload.thumbnailUrl || asset.thumbnail_url || this.buildPosterUrl(uid);
    let durationSeconds = payload.durationSeconds ?? asset.duration_seconds;
    let width = payload.width ?? asset.width;
    let height = payload.height ?? asset.height;

    try {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${this.getAccountId()}/stream/${uid}`,
        { headers: { Authorization: `Bearer ${this.getToken()}` } }
      );
      const json: any = await res.json().catch(() => null);
      const info = json?.result;
      if (info) {
        if (info.readyToStream) status = "ready";
        else if (info.status?.state === "error") status = "failed";
        if (info.playback?.hls) hlsUrl = info.playback.hls;
        if (info.thumbnail) thumbnailUrl = info.thumbnail;
        if (typeof info.duration === "number" && info.duration > 0) durationSeconds = info.duration;
        if (info.input?.width) width = info.input.width;
        if (info.input?.height) height = info.input.height;
      }
    } catch (_) {}

    return {
      status,
      playbackUrl: hlsUrl,
      hlsUrl,
      mp4Url,
      thumbnailUrl,
      durationSeconds,
      width,
      height,
      sizeBytes: payload.sizeBytes ?? asset.size_bytes,
    };
  }

  async deleteAsset(asset: MediaAssetRow): Promise<void> {
    if (!this.isConfigured() || !asset.provider_asset_id) return;
    await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.getAccountId()}/stream/${asset.provider_asset_id}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${this.getToken()}` },
      }
    ).catch(() => null);
  }

  async handleWebhook(
    headers: Record<string, string | string[] | undefined>,
    body: any
  ): Promise<NormalizedWebhookEvent | null> {
    const secret = (process.env.CLOUDFLARE_STREAM_WEBHOOK_SECRET || "").trim();
    if (secret) {
      const sigHeader = String(headers["webhook-signature"] || "");
      const parts = Object.fromEntries(
        sigHeader.split(",").map((kv) => kv.split("=").map((s) => s.trim()))
      );
      if (parts.time && parts.sig1) {
        const expected = crypto
          .createHmac("sha256", secret)
          .update(`${parts.time}.${typeof body === "string" ? body : JSON.stringify(body)}`)
          .digest("hex");
        if (expected !== parts.sig1) {
          throw new Error("Invalid Cloudflare Stream webhook signature");
        }
      }
    }

    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    const uid = parsed?.uid;
    if (!uid) return null;

    const ready = Boolean(parsed?.readyToStream);
    const state = parsed?.status?.state;
    const status = ready ? "ready" : state === "error" ? "failed" : "processing";
    const hlsUrl = parsed?.playback?.hls || this.buildHlsUrl(uid);
    const thumbnailUrl = parsed?.thumbnail || this.buildPosterUrl(uid);

    return {
      provider: this.id,
      providerAssetId: String(uid),
      status,
      playbackUrl: hlsUrl,
      hlsUrl,
      thumbnailUrl,
      durationSeconds: typeof parsed?.duration === "number" ? parsed.duration : null,
      width: parsed?.input?.width ?? null,
      height: parsed?.input?.height ?? null,
      sizeBytes: parsed?.size ?? null,
      errorMessage: parsed?.status?.errorReasonText || null,
    };
  }
}
