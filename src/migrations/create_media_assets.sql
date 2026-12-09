-- Platform-Wide Multi-Provider Media & Video Pipeline Schema
-- Supports simultaneous providers (supabase, cloudflare_stream, mux, s3_cloudfront, external)
-- and all platform entities (product, store_intro, market_story, market_ad, platform_banner, delivery_pod, intern_academy, general)

CREATE TABLE IF NOT EXISTS public.media_assets (
  id VARCHAR(64) PRIMARY KEY,
  owner_user_id VARCHAR(128),
  store_id VARCHAR(128),
  logistics_org_id VARCHAR(128),
  entity_type VARCHAR(64) NOT NULL,
  entity_id VARCHAR(128) NOT NULL,
  media_type VARCHAR(24) NOT NULL DEFAULT 'video',
  provider VARCHAR(48) NOT NULL DEFAULT 'supabase',
  provider_asset_id TEXT,
  storage_bucket VARCHAR(128),
  storage_path TEXT,
  poster_storage_path TEXT,
  playback_url TEXT,
  mp4_url TEXT,
  hls_url TEXT,
  thumbnail_url TEXT,
  mime_type VARCHAR(128),
  original_filename TEXT,
  title TEXT,
  caption TEXT,
  duration_seconds NUMERIC(10, 2),
  width INTEGER,
  height INTEGER,
  size_bytes BIGINT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_featured BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(32) NOT NULL DEFAULT 'uploading',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_media_assets_entity
  ON public.media_assets (entity_type, entity_id, status, sort_order)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_media_assets_store
  ON public.media_assets (store_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_media_assets_provider_ref
  ON public.media_assets (provider, provider_asset_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_media_assets_featured
  ON public.media_assets (entity_type, is_featured, created_at DESC)
  WHERE deleted_at IS NULL AND status = 'ready';

-- Dedicated public video bucket with allowed video & poster thumbnail MIME types
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'afrio_videos',
  'afrio_videos',
  TRUE,
  52428800,
  ARRAY[
    'video/mp4',
    'video/webm',
    'video/quicktime',
    'video/x-m4v',
    'video/3gpp',
    'video/ogg',
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp'
  ]
)
ON CONFLICT (id) DO UPDATE SET
  public = TRUE,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Storage RLS policies for afrio_videos
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'afrio_videos_public_read'
  ) THEN
    CREATE POLICY afrio_videos_public_read
      ON storage.objects FOR SELECT
      USING (bucket_id = 'afrio_videos');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'afrio_videos_auth_insert'
  ) THEN
    CREATE POLICY afrio_videos_auth_insert
      ON storage.objects FOR INSERT
      TO authenticated
      WITH CHECK (bucket_id = 'afrio_videos');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'afrio_videos_auth_update'
  ) THEN
    CREATE POLICY afrio_videos_auth_update
      ON storage.objects FOR UPDATE
      TO authenticated
      USING (bucket_id = 'afrio_videos');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'afrio_videos_auth_delete'
  ) THEN
    CREATE POLICY afrio_videos_auth_delete
      ON storage.objects FOR DELETE
      TO authenticated
      USING (bucket_id = 'afrio_videos');
  END IF;
END $$;

-- Permissive read on public.media_assets for storefront/client queries (writes enforced via Medusa RBAC API)
ALTER TABLE public.media_assets ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'media_assets' AND policyname = 'media_assets_public_read'
  ) THEN
    CREATE POLICY media_assets_public_read
      ON public.media_assets FOR SELECT
      USING (deleted_at IS NULL AND status = 'ready');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'media_assets' AND policyname = 'media_assets_auth_read_all'
  ) THEN
    CREATE POLICY media_assets_auth_read_all
      ON public.media_assets FOR SELECT
      TO authenticated
      USING (deleted_at IS NULL);
  END IF;
END $$;
