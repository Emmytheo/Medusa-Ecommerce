-- Vehicle & Rider Model Upgrade (2026-12-14)
BEGIN;

-- Upgrade vehicles table: link directly to real user riders (driver_user_id), station_id, active status, clean vehicle_type, fix 'acitve' typo
ALTER TABLE public.vehicles
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS vehicle_type text,
  ADD COLUMN IF NOT EXISTS primary_state text,
  ADD COLUMN IF NOT EXISTS driver_user_id text REFERENCES public."user"(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS driver_name text,
  ADD COLUMN IF NOT EXISTS driver_phone text,
  ADD COLUMN IF NOT EXISTS station_id bigint REFERENCES public.collection_stations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS notes text;

-- Fix typo 'acitve' and archive dummy seed vehicle attached to archived org 1
UPDATE public.vehicles
SET current_status = 'inactive',
    is_active = false
WHERE logistics_org_id IN (1, 2, 3);

UPDATE public.vehicles
SET current_status = 'active'
WHERE current_status = 'acitve' AND is_active = true;

-- Ensure index on vehicles.logistics_org_id & driver_user_id
CREATE INDEX IF NOT EXISTS idx_vehicles_org_active ON public.vehicles (logistics_org_id, is_active);
CREATE INDEX IF NOT EXISTS idx_vehicles_driver_user_id ON public.vehicles (driver_user_id) WHERE driver_user_id IS NOT NULL;

COMMIT;
