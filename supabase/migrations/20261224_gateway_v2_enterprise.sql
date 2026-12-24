-- Afriomarkets CellBridge Edge Gateway v2.0 Enterprise Schema
-- Adds Managed Contacts & RBAC, SIM Airtime/Data Subscriptions, Top-Up Vending Ledger,
-- Bulk/Flash SMS Campaigns, AI Intent & Support Conversations, Cloud OTA Releases & AI Config.

-- 1. Extend gateway_devices with WAN policy, fallback APs, SIM subscription & OTA telemetry
ALTER TABLE public.gateway_devices
  ADD COLUMN IF NOT EXISTS wan_mode text DEFAULT 'auto',
  ADD COLUMN IF NOT EXISTS softap_mode text DEFAULT 'on_wifi_loss',
  ADD COLUMN IF NOT EXISTS fallback_aps jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS airtime_balance_ngn numeric(12,2),
  ADD COLUMN IF NOT EXISTS data_balance_mb numeric(12,2),
  ADD COLUMN IF NOT EXISTS data_expiry_at timestamptz,
  ADD COLUMN IF NOT EXISTS cellular_sync_active boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS contacts_count integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ota_slot text,
  ADD COLUMN IF NOT EXISTS default_pass_warning boolean DEFAULT false;

-- 2. Managed Phonebook & RBAC Contact Store (controls OOB Admin access & AI/SMS routing)
CREATE TABLE IF NOT EXISTS public.gateway_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164 text NOT NULL UNIQUE,
  name text NOT NULL,
  role text NOT NULL DEFAULT 'customer', -- super_admin | ops_admin | vendor | logistician | rider | customer | blocked
  oob_allowed boolean NOT NULL DEFAULT false,
  oob_commands_allowed jsonb NOT NULL DEFAULT '["STATUS"]'::jsonb,
  allow_ai_reply boolean NOT NULL DEFAULT true,
  allow_flash_sms boolean NOT NULL DEFAULT false,
  vendor_premium_sms boolean NOT NULL DEFAULT false,
  store_id text,
  user_id text,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gw_contacts_role ON public.gateway_contacts (role);
CREATE INDEX IF NOT EXISTS idx_gw_contacts_oob ON public.gateway_contacts (oob_allowed);

-- 3. SIM Airtime & Data Bundle Subscription Tracker
CREATE TABLE IF NOT EXISTS public.gateway_sim_subscriptions (
  device_id text PRIMARY KEY,
  iccid text,
  msisdn text,
  carrier text DEFAULT 'MTN Nigeria',
  airtime_balance_ngn numeric(12,2) DEFAULT 0,
  data_balance_mb numeric(12,2) DEFAULT 0,
  data_expiry_at timestamptz,
  active_plan_name text,
  low_airtime_threshold_ngn numeric(12,2) DEFAULT 200,
  low_data_threshold_mb numeric(12,2) DEFAULT 250,
  auto_topup_enabled boolean NOT NULL DEFAULT false,
  auto_topup_amount_ngn numeric(12,2) DEFAULT 500,
  auto_data_biller_code text,
  auto_data_item_code text,
  vending_provider text NOT NULL DEFAULT 'flutterwave', -- flutterwave | vtpass | reloadly | manual
  alert_emails jsonb NOT NULL DEFAULT '[]'::jsonb,
  alert_phones jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_low_alert_at timestamptz,
  last_checked_at timestamptz,
  raw_carrier_sms text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Airtime & Data Vending Top-Up Ledger
CREATE TABLE IF NOT EXISTS public.gateway_topup_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id text NOT NULL,
  msisdn text NOT NULL,
  carrier text,
  topup_type text NOT NULL DEFAULT 'airtime', -- airtime | data_bundle
  amount_ngn numeric(12,2) NOT NULL,
  biller_code text,
  item_code text,
  plan_name text,
  provider text NOT NULL DEFAULT 'flutterwave',
  provider_ref text,
  status text NOT NULL DEFAULT 'pending', -- pending | completed | failed | sandbox_simulated
  triggered_by text DEFAULT 'admin_manual',
  error_message text,
  response_payload jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gw_topup_dev_ts ON public.gateway_topup_logs (device_id, created_at DESC);

-- 5. Bulk & Flash SMS Campaign Engine
CREATE TABLE IF NOT EXISTS public.gateway_bulk_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  device_id text NOT NULL DEFAULT 'af_gateway_1',
  audience_type text NOT NULL DEFAULT 'manual', -- manual | customers | vendors | logisticians | riders | contact_role | all
  audience_filter jsonb DEFAULT '{}'::jsonb,
  message_template text NOT NULL,
  flash_class0 boolean NOT NULL DEFAULT false,
  delivery_report boolean NOT NULL DEFAULT true,
  priority text NOT NULL DEFAULT 'normal', -- critical | normal | bulk
  billing_mode text NOT NULL DEFAULT 'platform', -- platform | vendor_wallet | customer_recovery
  cost_per_sms_ngn numeric(10,2) DEFAULT 4.00,
  total_recipients integer NOT NULL DEFAULT 0,
  sent_count integer NOT NULL DEFAULT 0,
  delivered_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'queued', -- queued | sending | completed | partial | failed
  recipients jsonb DEFAULT '[]'::jsonb,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gw_campaigns_ts ON public.gateway_bulk_campaigns (created_at DESC);

-- 6. AI-Assisted SMS Conversations, Intent Parsing & Support Ledger
CREATE TABLE IF NOT EXISTS public.gateway_sms_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164 text NOT NULL,
  contact_name text,
  contact_role text DEFAULT 'unknown',
  device_id text NOT NULL DEFAULT 'af_gateway_1',
  direction text NOT NULL DEFAULT 'inbound', -- inbound | outbound
  body text NOT NULL,
  flash_class0 boolean NOT NULL DEFAULT false,
  intent text DEFAULT 'general', -- otp | order_status | vendor_onboard | customer_support | logistics_update | carrier_balance | admin_oob | spam | general
  confidence numeric(4,3) DEFAULT 0,
  ai_provider text DEFAULT 'heuristic', -- deepseek | heuristic | human
  ai_summary text,
  ai_extracted jsonb DEFAULT '{}'::jsonb,
  ai_reply_sent boolean NOT NULL DEFAULT false,
  ai_reply_body text,
  billing_tier text DEFAULT 'free', -- free | vendor_premium | cost_recovery
  cost_ngn numeric(10,2) DEFAULT 0,
  ticket_status text DEFAULT 'open', -- open | answered | escalated | resolved
  raw_inbound_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gw_conv_phone_ts ON public.gateway_sms_conversations (phone_e164, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gw_conv_intent ON public.gateway_sms_conversations (intent, created_at DESC);

-- 7. Signed Cloud OTA Release Registry
CREATE TABLE IF NOT EXISTS public.gateway_ota_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version text NOT NULL,
  target_hardware text NOT NULL DEFAULT 'esp32s3-sim7670g-stan',
  filename text NOT NULL,
  download_url text NOT NULL,
  sha256 text NOT NULL,
  signature_ed25519_hex text NOT NULL,
  size_bytes integer NOT NULL DEFAULT 0,
  encrypted boolean NOT NULL DEFAULT false,
  release_notes text,
  deployed_devices jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gw_ota_ts ON public.gateway_ota_releases (created_at DESC);

-- 8. Platform AI, DeepSeek & Vending Runtime Settings (single-row config id='default')
CREATE TABLE IF NOT EXISTS public.gateway_ai_config (
  id text PRIMARY KEY DEFAULT 'default',
  deepseek_api_key text,
  deepseek_model text NOT NULL DEFAULT 'deepseek-chat',
  deepseek_base_url text NOT NULL DEFAULT 'https://api.deepseek.com',
  ai_auto_reply_enabled boolean NOT NULL DEFAULT false,
  ai_support_enabled boolean NOT NULL DEFAULT true,
  ai_system_prompt text DEFAULT 'You are Afriomarkets SMS Concierge. Reply in clear, friendly, ultra-concise plain text under 155 characters (1 SMS). Never invent order IDs or balances. Help customers track orders, vendors onboard or check payouts, and direct complex issues to Afriomarkets Support.',
  vending_provider text NOT NULL DEFAULT 'flutterwave',
  flutterwave_live_mode boolean NOT NULL DEFAULT false,
  vtpass_api_key text,
  vtpass_secret_key text,
  reloadly_client_id text,
  reloadly_client_secret text,
  flash_sms_policy jsonb NOT NULL DEFAULT '{"use_flash_for":["critical_alert","urgent_otp","rider_at_door","security_breach"],"use_normal_for":["order_receipt","support_reply","reminder","marketing","onboarding_credentials","bulk_promo"]}'::jsonb,
  cost_recovery_ngn_per_sms numeric(10,2) DEFAULT 6.00,
  vendor_premium_sms_enabled boolean NOT NULL DEFAULT false,
  vendor_premium_monthly_ngn numeric(12,2) DEFAULT 5000.00,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.gateway_ai_config (id) VALUES ('default') ON CONFLICT (id) DO NOTHING;

-- Seed initial SIM subscription record for af_gateway_1 if absent
INSERT INTO public.gateway_sim_subscriptions (device_id, msisdn, carrier, airtime_balance_ngn, data_balance_mb)
VALUES ('af_gateway_1', '+2347063075644', 'MTN Nigeria', 76.10, 0)
ON CONFLICT (device_id) DO NOTHING;

-- Enable RLS & permissive authenticated/service policies matching existing gateway tables
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'gateway_contacts',
    'gateway_sim_subscriptions',
    'gateway_topup_logs',
    'gateway_bulk_campaigns',
    'gateway_sms_conversations',
    'gateway_ota_releases',
    'gateway_ai_config'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=tbl AND policyname='allow_all_gateway_v2_' || tbl
    ) THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL USING (true) WITH CHECK (true);', 'allow_all_gateway_v2_' || tbl, tbl);
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public' AND tablename=tbl
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I;', tbl);
    END IF;
  END LOOP;
END $$;
