import { CloudflareStreamVideoAdapter } from "./adapters/cloudflare-stream-adapter";
import { MuxVideoAdapter } from "./adapters/mux-video-adapter";
import { SupabaseVideoAdapter } from "./adapters/supabase-video-adapter";
import { MediaEntityType, VideoProviderId, VideoStorageAdapter } from "./types";

/**
 * Central Multi-Provider Registry.
 * Supports:
 *  - Global default provider via VIDEO_PROVIDER (default: "supabase")
 *  - Simultaneous per-entity routing via VIDEO_PROVIDER_MAP
 *    (e.g. "product:cloudflare_stream,platform_banner:cloudflare_stream,delivery_pod:supabase" or JSON)
 *  - Explicit provider resolution when deleting/updating historical assets uploaded on older providers
 *  - Safe automatic fallback to the first configured provider if a requested provider is missing credentials
 */
export class MediaProviderRegistry {
  private readonly adapters: Map<VideoProviderId, VideoStorageAdapter>;

  constructor() {
    const list: VideoStorageAdapter[] = [
      new SupabaseVideoAdapter(),
      new CloudflareStreamVideoAdapter(),
      new MuxVideoAdapter(),
    ];
    this.adapters = new Map(list.map((a) => [a.id, a]));
  }

  getAdapterById(id: VideoProviderId): VideoStorageAdapter | undefined {
    return this.adapters.get(id);
  }

  getDefaultProviderId(): VideoProviderId {
    const envDefault = (process.env.VIDEO_PROVIDER || "supabase")
      .trim()
      .toLowerCase() as VideoProviderId;
    const candidate = this.adapters.get(envDefault);
    if (candidate && candidate.isConfigured()) {
      return candidate.id;
    }
    for (const adapter of this.adapters.values()) {
      if (adapter.isConfigured()) return adapter.id;
    }
    return "supabase";
  }

  getEntityRoutingMap(): Partial<Record<MediaEntityType, VideoProviderId>> {
    const raw = (process.env.VIDEO_PROVIDER_MAP || "").trim();
    if (!raw) return {};

    const out: Partial<Record<MediaEntityType, VideoProviderId>> = {};
    if (raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw);
        for (const [k, v] of Object.entries(parsed)) {
          const prov = String(v).trim().toLowerCase() as VideoProviderId;
          if (this.adapters.has(prov)) {
            out[k.trim().toLowerCase() as MediaEntityType] = prov;
          }
        }
        return out;
      } catch (_) {}
    }

    for (const pair of raw.split(",")) {
      const [entity, provRaw] = pair.split(":").map((s) => s.trim().toLowerCase());
      if (entity && provRaw && this.adapters.has(provRaw as VideoProviderId)) {
        out[entity as MediaEntityType] = provRaw as VideoProviderId;
      }
    }
    return out;
  }

  resolveForEntity(
    entityType: MediaEntityType,
    requestedProvider?: string | null
  ): VideoStorageAdapter {
    // 1. Explicit override (if configured)
    if (requestedProvider) {
      const reqId = requestedProvider.trim().toLowerCase() as VideoProviderId;
      const explicit = this.adapters.get(reqId);
      if (explicit && explicit.isConfigured()) {
        return explicit;
      }
    }

    // 2. Per-entity routing map (enables multi-provider coexistence)
    const routingMap = this.getEntityRoutingMap();
    const mappedId = routingMap[entityType];
    if (mappedId) {
      const mapped = this.adapters.get(mappedId);
      if (mapped && mapped.isConfigured()) {
        return mapped;
      }
    }

    // 3. Global default provider
    const defaultId = this.getDefaultProviderId();
    const fallback = this.adapters.get(defaultId);
    if (!fallback || !fallback.isConfigured()) {
      throw new Error("No configured video storage provider is available.");
    }
    return fallback;
  }

  getStatusReport() {
    const defaultProvider = this.getDefaultProviderId();
    const routingMap = this.getEntityRoutingMap();
    const providers = Array.from(this.adapters.values()).map((a) => ({
      id: a.id,
      display_name: a.displayName,
      configured: a.isConfigured(),
      is_default: a.id === defaultProvider,
      routed_entities: Object.entries(routingMap)
        .filter(([, p]) => p === a.id)
        .map(([entity]) => entity),
      capabilities: a.capabilities,
    }));

    return {
      default_provider: defaultProvider,
      routing_map: routingMap,
      providers,
    };
  }
}

export const mediaProviderRegistry = new MediaProviderRegistry();
