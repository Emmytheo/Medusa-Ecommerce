export type VideoProviderId = "supabase" | "cloudflare_stream" | "mux";

export type MediaEntityType =
  | "product"
  | "store_intro"
  | "market_story"
  | "market_ad"
  | "platform_banner"
  | "delivery_pod"
  | "intern_academy"
  | "general";

export type MediaAssetStatus = "uploading" | "processing" | "ready" | "failed";

export const VALID_ENTITY_TYPES: MediaEntityType[] = [
  "product",
  "store_intro",
  "market_story",
  "market_ad",
  "platform_banner",
  "delivery_pod",
  "intern_academy",
  "general",
];

export const ALLOWED_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-m4v",
  "video/3gpp",
  "video/ogg",
];

export const ENTITY_VIDEO_LIMITS: Record<
  MediaEntityType,
  { maxSizeBytes: number; maxDurationSeconds: number; maxCountPerEntity: number }
> = {
  product: { maxSizeBytes: 50 * 1024 * 1024, maxDurationSeconds: 90, maxCountPerEntity: 5 },
  store_intro: { maxSizeBytes: 50 * 1024 * 1024, maxDurationSeconds: 120, maxCountPerEntity: 3 },
  market_story: { maxSizeBytes: 50 * 1024 * 1024, maxDurationSeconds: 180, maxCountPerEntity: 12 },
  market_ad: { maxSizeBytes: 50 * 1024 * 1024, maxDurationSeconds: 90, maxCountPerEntity: 10 },
  platform_banner: { maxSizeBytes: 50 * 1024 * 1024, maxDurationSeconds: 120, maxCountPerEntity: 20 },
  delivery_pod: { maxSizeBytes: 35 * 1024 * 1024, maxDurationSeconds: 60, maxCountPerEntity: 4 },
  intern_academy: { maxSizeBytes: 50 * 1024 * 1024, maxDurationSeconds: 300, maxCountPerEntity: 30 },
  general: { maxSizeBytes: 50 * 1024 * 1024, maxDurationSeconds: 120, maxCountPerEntity: 20 },
};

export interface MediaAssetRow {
  id: string;
  owner_user_id: string | null;
  store_id: string | null;
  logistics_org_id: string | null;
  entity_type: MediaEntityType;
  entity_id: string;
  media_type: "video" | "image";
  provider: VideoProviderId;
  provider_asset_id: string | null;
  storage_bucket: string | null;
  storage_path: string | null;
  poster_storage_path: string | null;
  playback_url: string | null;
  mp4_url: string | null;
  hls_url: string | null;
  thumbnail_url: string | null;
  mime_type: string | null;
  original_filename: string | null;
  title: string | null;
  caption: string | null;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  size_bytes: number | null;
  sort_order: number;
  is_featured: boolean;
  status: MediaAssetStatus;
  metadata: Record<string, any>;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface CreateUploadSessionInput {
  assetId: string;
  entityType: MediaEntityType;
  entityId: string;
  filename: string;
  mimeType: string;
  sizeBytes?: number;
  maxDurationSeconds: number;
  includePosterUpload?: boolean;
}

export interface PosterUploadInstruction {
  uploadUrl: string;
  uploadMethod: "signed_put";
  token?: string;
  storageBucket: string;
  storagePath: string;
  publicUrl: string;
  headers: Record<string, string>;
}

export interface UploadSessionInstruction {
  provider: VideoProviderId;
  uploadMethod: "signed_put" | "tus" | "direct_post";
  uploadUrl: string;
  token?: string;
  headers: Record<string, string>;
  providerAssetId: string;
  storageBucket?: string;
  storagePath?: string;
  publicUrl?: string;
  hlsUrl?: string;
  thumbnailUrl?: string;
  posterUpload?: PosterUploadInstruction;
  expiresInSeconds?: number;
}

export interface FinalizeUploadPayload {
  durationSeconds?: number;
  width?: number;
  height?: number;
  sizeBytes?: number;
  thumbnailUrl?: string;
  posterUploaded?: boolean;
  title?: string;
  caption?: string;
}

export interface FinalizedMediaResult {
  status: MediaAssetStatus;
  playbackUrl: string | null;
  mp4Url: string | null;
  hlsUrl: string | null;
  thumbnailUrl: string | null;
  durationSeconds?: number | null;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
  metadataPatch?: Record<string, any>;
}

export interface NormalizedWebhookEvent {
  provider: VideoProviderId;
  providerAssetId: string;
  status: MediaAssetStatus;
  playbackUrl?: string | null;
  mp4Url?: string | null;
  hlsUrl?: string | null;
  thumbnailUrl?: string | null;
  durationSeconds?: number | null;
  width?: number | null;
  height?: number | null;
  sizeBytes?: number | null;
  errorMessage?: string | null;
}

export interface ProviderCapabilities {
  directUpload: boolean;
  resumable: boolean;
  adaptiveHls: boolean;
  autoTranscode: boolean;
  autoPoster: boolean;
  maxFileSizeMb: number;
}

export interface VideoStorageAdapter {
  readonly id: VideoProviderId;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  isConfigured(): boolean;
  createUploadSession(input: CreateUploadSessionInput): Promise<UploadSessionInstruction>;
  finalizeUpload(asset: MediaAssetRow, payload: FinalizeUploadPayload): Promise<FinalizedMediaResult>;
  deleteAsset(asset: MediaAssetRow): Promise<void>;
  handleWebhook?(
    headers: Record<string, string | string[] | undefined>,
    body: any
  ): Promise<NormalizedWebhookEvent | null>;
}
