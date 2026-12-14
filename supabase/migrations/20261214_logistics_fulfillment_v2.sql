-- Afriomarkets Unified Fulfillment, Delivery, Logistics & Escrow Migration (2026-12-14)
-- Idempotent & non-breaking.

BEGIN;

-- 1. Fix shipping_rate_rules.logistics_org_id type clash (uuid -> text so bigint logistics_orgs.id works)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'shipping_rate_rules'
      AND column_name = 'logistics_org_id'
      AND data_type = 'uuid'
  ) THEN
    ALTER TABLE public.shipping_rate_rules
      ALTER COLUMN logistics_org_id TYPE text USING logistics_org_id::text;
  END IF;
END $$;

-- 2. Enrich logistics_orgs with active/inhouse flags, coverage_states, code, service_modes
ALTER TABLE public.logistics_orgs
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS is_inhouse boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS code text,
  ADD COLUMN IF NOT EXISTS coverage_states text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS service_modes text[] NOT NULL DEFAULT ARRAY['hub_pickup','doorstep','interstate']::text[],
  ADD COLUMN IF NOT EXISTS commission_bps integer NOT NULL DEFAULT 0;

-- 3. Enrich collection_stations with explicit logistics_org_id, active flag, city, state_name
ALTER TABLE public.collection_stations
  ADD COLUMN IF NOT EXISTS logistics_org_id bigint REFERENCES public.logistics_orgs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS city text,
  ADD COLUMN IF NOT EXISTS state_name text,
  ADD COLUMN IF NOT EXISTS station_type text NOT NULL DEFAULT 'hub';

-- Backfill collection_stations.logistics_org_id from contact_info->>'logistics_org_id'
UPDATE public.collection_stations
SET logistics_org_id = (contact_info->>'logistics_org_id')::bigint
WHERE logistics_org_id IS NULL
  AND contact_info IS NOT NULL
  AND (contact_info->>'logistics_org_id') ~ '^[0-9]+$';

-- 4. Enrich staff with is_active and user_id link to public."user"
ALTER TABLE public.staff
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS user_id text;

-- 5. Enrich pickup_requests with store, parent orders, rider user, pickup code, origin snapshot
ALTER TABLE public.pickup_requests
  ADD COLUMN IF NOT EXISTS store_id text,
  ADD COLUMN IF NOT EXISTS parent_order_ids text[],
  ADD COLUMN IF NOT EXISTS assigned_rider_user_id text,
  ADD COLUMN IF NOT EXISTS pickup_code text,
  ADD COLUMN IF NOT EXISTS scheduled_window text,
  ADD COLUMN IF NOT EXISTS origin_state text,
  ADD COLUMN IF NOT EXISTS origin_city text,
  ADD COLUMN IF NOT EXISTS origin_address text;

-- 6. Enrich deliveries with tracking_number, parent/fulfillment links, OTP, POD, rider user, fee & escrow fields
-- Also set safe Nigeria region default on deliveries.region_id so legacy inserts never crash on NOT NULL
ALTER TABLE public.deliveries
  ALTER COLUMN region_id SET DEFAULT 'reg_01J601V8NFXHB6D1FV4CHQN69H',
  ADD COLUMN IF NOT EXISTS tracking_number text,
  ADD COLUMN IF NOT EXISTS parent_order_ids text[],
  ADD COLUMN IF NOT EXISTS fulfillment_ids text[],
  ADD COLUMN IF NOT EXISTS pickup_request_id bigint,
  ADD COLUMN IF NOT EXISTS handover_otp text,
  ADD COLUMN IF NOT EXISTS handover_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS rider_user_id text,
  ADD COLUMN IF NOT EXISTS shipping_fee_minor integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS currency_code text NOT NULL DEFAULT 'ngn',
  ADD COLUMN IF NOT EXISTS pod_photo_url text,
  ADD COLUMN IF NOT EXISTS pod_recipient_name text,
  ADD COLUMN IF NOT EXISTS pod_note text,
  ADD COLUMN IF NOT EXISTS dispute_flag boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS escrow_release_at timestamptz,
  ADD COLUMN IF NOT EXISTS is_direct_dispatch boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_tracking_number_unique
  ON public.deliveries (tracking_number)
  WHERE tracking_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_deliveries_pickup_request_id
  ON public.deliveries (pickup_request_id)
  WHERE pickup_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_deliveries_rider_user_id
  ON public.deliveries (rider_user_id)
  WHERE rider_user_id IS NOT NULL;

-- 7. Enrich wallet_account_transaction for 24h post-POD escrow release & dispute holds
ALTER TABLE public.wallet_account_transaction
  ADD COLUMN IF NOT EXISTS escrow_release_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispute_flag boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_wat_escrow_release_due
  ON public.wallet_account_transaction (status, escrow_release_at)
  WHERE status = 'pending' AND escrow_release_at IS NOT NULL;

-- 8. Create Carrier Settlement Ledger table for Logistics Partner shipping fee earnings
CREATE TABLE IF NOT EXISTS public.logistics_settlement_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  logistics_org_id bigint REFERENCES public.logistics_orgs(id) ON DELETE SET NULL,
  delivery_id text NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  tracking_number text,
  order_ids text[] NOT NULL DEFAULT '{}'::text[],
  parent_order_ids text[] NOT NULL DEFAULT '{}'::text[],
  amount_minor integer NOT NULL DEFAULT 0,
  amount_major numeric(12,2) NOT NULL DEFAULT 0,
  platform_commission_minor integer NOT NULL DEFAULT 0,
  net_carrier_minor integer NOT NULL DEFAULT 0,
  currency_code text NOT NULL DEFAULT 'ngn',
  status text NOT NULL DEFAULT 'pending',
  settled_at timestamptz,
  payout_reference text,
  notes text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_logistics_settlement_delivery UNIQUE (delivery_id)
);

CREATE INDEX IF NOT EXISTS idx_logistics_settlement_org_status
  ON public.logistics_settlement_ledger (logistics_org_id, status);

-- 9. Archive 2024 dummy seed orgs (IDs 1, 2, 3), dummy stations (IDs 1, 2, 3), and dummy staff rows
UPDATE public.logistics_orgs
SET is_active = false,
    contact_info = COALESCE(contact_info, '{}'::jsonb) || '{"is_active": false, "archived_seed": true}'::jsonb,
    updated_at = now()
WHERE id IN (1, 2, 3)
  AND name IN ('Ghana Express Logistics', 'Naija Fast Delivery', 'UK Logistics Main');

UPDATE public.collection_stations
SET is_active = false,
    contact_info = COALESCE(contact_info, '{}'::jsonb) || '{"is_active": false, "archived_seed": true}'::jsonb,
    updated_at = now()
WHERE id IN (1, 2, 3)
  AND name IN ('Ghana Central Station', 'Naija Central Station', 'UK Central Station');

UPDATE public.staff
SET is_active = false,
    updated_at = now()
WHERE org_id IN (1, 2, 3);

-- 10. Configure real partner orgs: Swift Air (ID 4) & UD HUB (ID 5)
UPDATE public.logistics_orgs
SET is_active = true,
    is_inhouse = false,
    code = 'SWIFT-AIR',
    coverage_states = ARRAY['Lagos', 'Ogun', 'Oyo', 'FCT'],
    service_modes = ARRAY['hub_pickup', 'doorstep', 'interstate', 'express'],
    updated_at = now()
WHERE id = 4;

UPDATE public.collection_stations
SET logistics_org_id = 4,
    is_active = true,
    city = 'Ikeja',
    state_name = 'Lagos State',
    station_type = 'central_hub',
    updated_at = now()
WHERE id = 4;

UPDATE public.logistics_orgs
SET is_active = true,
    is_inhouse = false,
    code = 'UD-HUB',
    coverage_states = ARRAY['Anambra', 'Enugu', 'Abia', 'Imo', 'Ebonyi', 'Delta', 'Rivers', 'Lagos'],
    service_modes = ARRAY['hub_pickup', 'doorstep', 'interstate'],
    updated_at = now()
WHERE id = 5;

-- Ensure UD HUB (ID 5) is registered in logistics_org_regions for Nigeria
INSERT INTO public.logistics_org_regions (logistics_org_id, region_id, fulfillment_provider)
SELECT 5, 'reg_01J601V8NFXHB6D1FV4CHQN69H', 'custom-fulfillment-manual'
WHERE EXISTS (SELECT 1 FROM public.logistics_orgs WHERE id = 5)
  AND NOT EXISTS (
    SELECT 1 FROM public.logistics_org_regions
    WHERE logistics_org_id = 5 AND region_id = 'reg_01J601V8NFXHB6D1FV4CHQN69H'
  );

-- Ensure UD HUB (ID 5) has its real Awka/Anambra collection station
INSERT INTO public.collection_stations (name, address, region_id, state_id, logistics_org_id, is_active, city, state_name, station_type, contact_info)
SELECT
  'UD HUB Awka Central Station',
  'No 24 Nwalusi Street, Amawbia, Awka, Anambra State',
  'reg_01J601V8NFXHB6D1FV4CHQN69H',
  '3f9889db-7b62-40b9-ab01-62b7f884192a'::uuid,
  5,
  true,
  'Awka',
  'Anambra State',
  'central_hub',
  '{"email": "anikpefidelis21@gmail.com", "phone": "+234901255720339", "city": "Awka", "state": "Anambra State", "station_type": "central_hub", "logistics_org_id": 5, "hours": "Mon-Sat · 8:00 AM - 6:30 PM"}'::jsonb
WHERE EXISTS (SELECT 1 FROM public.logistics_orgs WHERE id = 5)
  AND NOT EXISTS (
    SELECT 1 FROM public.collection_stations WHERE logistics_org_id = 5 AND is_active = true
  );

-- 11. Provision In-House Org: Afriomarkets Express (In-House) + Central Hubs (Lagos & Abuja)
INSERT INTO public.logistics_orgs (name, code, is_active, is_inhouse, coverage_states, service_modes, contact_info)
SELECT
  'Afriomarkets Express (In-House)',
  'AFM-EXP',
  true,
  true,
  ARRAY[
    'Lagos','FCT','Abuja','Abia','Adamawa','Akwa Ibom','Anambra','Bauchi','Bayelsa',
    'Benue','Borno','Cross River','Delta','Ebonyi','Edo','Ekiti','Enugu','Gombe',
    'Imo','Jigawa','Kaduna','Kano','Katsina','Kebbi','Kogi','Kwara','Nasarawa',
    'Niger','Ogun','Ondo','Osun','Oyo','Plateau','Rivers','Sokoto','Taraba','Yobe','Zamfara'
  ],
  ARRAY['hub_pickup','doorstep','interstate','express','overnight','international'],
  '{
    "email": "logistics@afriomarkets.com",
    "phone": "+2347089602044",
    "region": "Nationwide Nigeria & Diaspora Corridors",
    "address": "Afriomarkets Central Operations Hub, Lagos, Nigeria",
    "delivery_sla": "Same-Day / 24h Intra-State · 48-72h Inter-State",
    "is_active": true,
    "is_inhouse": true,
    "contact_person": "Afriomarkets Fulfillment Desk",
    "fleet_summary": {"bikes": 12, "vans": 4, "trucks": 2}
  }'::jsonb
WHERE NOT EXISTS (
  SELECT 1 FROM public.logistics_orgs WHERE is_inhouse = true OR code = 'AFM-EXP'
);

-- Link Afriomarkets Express to all active commerce regions
INSERT INTO public.logistics_org_regions (logistics_org_id, region_id, fulfillment_provider)
SELECT o.id, r.id, 'custom-fulfillment-manual'
FROM public.logistics_orgs o
CROSS JOIN public.region r
WHERE o.code = 'AFM-EXP'
  AND r.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.logistics_org_regions lor
    WHERE lor.logistics_org_id = o.id AND lor.region_id = r.id
  );

-- Provision Lagos & Abuja in-house hubs for Afriomarkets Express
INSERT INTO public.collection_stations (name, address, region_id, state_id, logistics_org_id, is_active, city, state_name, station_type, contact_info)
SELECT
  'Afriomarkets Lagos Central Sorting Hub',
  'Trade Fair / Surulere Corridor, Lagos, Nigeria',
  'reg_01J601V8NFXHB6D1FV4CHQN69H',
  '5a465a92-48fc-4374-bd69-1d50047ea543'::uuid,
  o.id,
  true,
  'Lagos',
  'Lagos State',
  'central_hub',
  jsonb_build_object('email','logistics@afriomarkets.com','phone','+2347089602044','city','Lagos','state','Lagos State','station_type','central_hub','logistics_org_id',o.id,'hours','Mon-Sat · 8:00 AM - 7:00 PM')
FROM public.logistics_orgs o
WHERE o.code = 'AFM-EXP'
  AND NOT EXISTS (
    SELECT 1 FROM public.collection_stations WHERE name = 'Afriomarkets Lagos Central Sorting Hub'
  );

INSERT INTO public.collection_stations (name, address, region_id, state_id, logistics_org_id, is_active, city, state_name, station_type, contact_info)
SELECT
  'Afriomarkets Abuja (FCT) Hub',
  'Wuse II Logistics Plaza, Abuja, FCT, Nigeria',
  'reg_01J601V8NFXHB6D1FV4CHQN69H',
  '337444c1-d823-4642-a24d-b6ef4d8fa027'::uuid,
  o.id,
  true,
  'Abuja',
  'FCT',
  'regional_hub',
  jsonb_build_object('email','logistics@afriomarkets.com','phone','+2347089602044','city','Abuja','state','FCT','station_type','regional_hub','logistics_org_id',o.id,'hours','Mon-Sat · 8:00 AM - 6:30 PM')
FROM public.logistics_orgs o
WHERE o.code = 'AFM-EXP'
  AND NOT EXISTS (
    SELECT 1 FROM public.collection_stations WHERE name = 'Afriomarkets Abuja (FCT) Hub'
  );

-- 12. Backfill tracking numbers & timestamps on existing deliveries rows
UPDATE public.deliveries
SET tracking_number = 'AFM-TRK-' || UPPER(SUBSTRING(REPLACE(id, '-', '') FROM 1 FOR 8))
WHERE tracking_number IS NULL;

UPDATE public.deliveries
SET delivered_at = COALESCE(delivered_at, NULLIF(metadata->>'delivered_at','')::timestamptz),
    completed_at = COALESCE(completed_at, NULLIF(metadata->>'completed_at','')::timestamptz)
WHERE metadata IS NOT NULL;

-- 13. Repair live pickup #12 (UD HUB test pickup wrongly mapped to dummy Naija Fast + Ghana Central)
UPDATE public.pickup_requests pr
SET logistics_org_id = 5,
    collection_station_id = (SELECT id FROM public.collection_stations WHERE logistics_org_id = 5 AND is_active = true LIMIT 1),
    region_id = COALESCE(pr.region_id, 'reg_01J601V8NFXHB6D1FV4CHQN69H'),
    updated_at = now()
WHERE pr.id = 12
  AND pr.vendor_id = 'usr_01M77M11N2E5RTQ071PR4YEM98'
  AND pr.logistics_org_id = 2;

COMMIT;
