-- CellBridge Edge Gateway v2.0.2 — Top-Notch API Management Hub & External Recharge Monitoring

ALTER TABLE public.gateway_ai_config
  ADD COLUMN IF NOT EXISTS flutterwave_secret_key text,
  ADD COLUMN IF NOT EXISTS vtpass_public_key text,
  ADD COLUMN IF NOT EXISTS vtpass_sandbox_mode boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS reloadly_sandbox_mode boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS vending_failover_order text[] DEFAULT ARRAY['flutterwave','vtpass','reloadly'],
  ADD COLUMN IF NOT EXISTS openai_compat_enabled boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS openai_compat_base_url text DEFAULT 'https://api.openai.com/v1',
  ADD COLUMN IF NOT EXISTS openai_compat_api_key text,
  ADD COLUMN IF NOT EXISTS openai_compat_model text DEFAULT 'gpt-4o-mini',
  ADD COLUMN IF NOT EXISTS ai_confidence_threshold numeric(3,2) DEFAULT 0.75,
  ADD COLUMN IF NOT EXISTS provider_health jsonb DEFAULT '{}'::jsonb;

ALTER TABLE public.gateway_sim_subscriptions
  ADD COLUMN IF NOT EXISTS auto_balance_poll_hours integer DEFAULT 12,
  ADD COLUMN IF NOT EXISTS last_external_recharge_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_external_recharge_ngn numeric(10,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS estimated_sms_cost_ngn numeric(6,2) DEFAULT 4.00,
  ADD COLUMN IF NOT EXISTS sms_sent_since_check integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_data_alert_pct integer DEFAULT 0;
