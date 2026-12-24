-- CellBridge Edge Gateway v2.0.3 — Carrier-Verified Airtime/Data Ground Truth & Provenance Ledger

ALTER TABLE public.gateway_sim_subscriptions
  ADD COLUMN IF NOT EXISTS last_confirmed_airtime_ngn numeric(10,2),
  ADD COLUMN IF NOT EXISTS last_confirmed_airtime_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_confirmed_source text,
  ADD COLUMN IF NOT EXISTS balance_confidence text DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS sms_cost_since_confirm_ngn numeric(10,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS recharges_since_confirm_ngn numeric(10,2) DEFAULT 0;

-- Update default Nigerian SMS tariff to NCC 2025/2026 standard ₦6.00/segment (only where still at old ₦4 default)
ALTER TABLE public.gateway_sim_subscriptions
  ALTER COLUMN estimated_sms_cost_ngn SET DEFAULT 6.00;

UPDATE public.gateway_sim_subscriptions
SET estimated_sms_cost_ngn = 6.00
WHERE estimated_sms_cost_ngn IS NULL OR estimated_sms_cost_ngn = 4.00;
