-- Afriomarkets CellBridge Edge Gateway Telemetry, Power Events & Persistent Cloud SMS Inbox

CREATE TABLE IF NOT EXISTS public.gateway_devices (
  device_id text PRIMARY KEY,
  hardware_id text,
  board_target text,
  firmware_v text,
  status text NOT NULL DEFAULT 'online',
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  uptime_s integer DEFAULT 0,
  wan_state text,
  active_wan text,
  wifi_ssid text,
  wifi_ip text,
  wifi_rssi_dbm integer,
  mdns_url text,
  softap_active boolean DEFAULT false,
  carrier text,
  plmn text,
  rat text,
  rsrp_dbm integer,
  rsrq_db integer,
  sinr_db real,
  csq integer,
  lte_ip text,
  iccid text,
  msisdn text,
  active_apn text,
  smsc_active text,
  power_source text,
  power_state text,
  vbat_mv integer,
  vsolar_mv integer,
  battery_pct integer,
  dv_mv_30s integer DEFAULT 0,
  charging boolean DEFAULT false,
  battery_present boolean DEFAULT false,
  usb_connected boolean DEFAULT false,
  solar_present boolean DEFAULT false,
  low_battery boolean DEFAULT false,
  critical_battery boolean DEFAULT false,
  sd_mounted boolean DEFAULT false,
  sd_card_type text,
  sd_free_mb integer DEFAULT 0,
  sd_total_mb integer DEFAULT 0,
  ffat_free_kb integer DEFAULT 0,
  offline_queued integer DEFAULT 0,
  free_heap integer DEFAULT 0,
  free_psram integer DEFAULT 0,
  sms_sent integer DEFAULT 0,
  sms_received integer DEFAULT 0,
  sms_out_queue integer DEFAULT 0,
  capabilities jsonb DEFAULT '{}'::jsonb,
  raw_metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.gateway_power_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id text NOT NULL,
  hardware_id text,
  event_name text NOT NULL,
  prev_state text,
  new_state text,
  source text,
  state text,
  vbat_mv integer,
  vsolar_mv integer,
  battery_pct integer,
  dv_mv_30s integer DEFAULT 0,
  charging boolean DEFAULT false,
  battery_present boolean DEFAULT false,
  low_battery boolean DEFAULT false,
  critical_battery boolean DEFAULT false,
  raw_payload jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gw_power_events_dev_ts
  ON public.gateway_power_events (device_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.gateway_inbound_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id text UNIQUE,
  device_id text NOT NULL,
  sender text NOT NULL,
  body text NOT NULL,
  encoding text,
  smsc_timestamp text,
  carrier text,
  sim_iccid text,
  buffered boolean DEFAULT false,
  matched_rules jsonb DEFAULT '[]'::jsonb,
  extracted jsonb DEFAULT '{}'::jsonb,
  raw_pdu_hex text,
  raw_payload jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gw_inbound_msg_ts
  ON public.gateway_inbound_messages (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gw_inbound_msg_dev_ts
  ON public.gateway_inbound_messages (device_id, created_at DESC);

-- Enable RLS with permissive gateway/admin policies consistent with device_command_logs
ALTER TABLE public.gateway_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gateway_power_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gateway_inbound_messages ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'gateway_devices' AND policyname = 'gateway_devices_all') THEN
    CREATE POLICY gateway_devices_all ON public.gateway_devices FOR ALL USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'gateway_power_events' AND policyname = 'gateway_power_events_all') THEN
    CREATE POLICY gateway_power_events_all ON public.gateway_power_events FOR ALL USING (true) WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'gateway_inbound_messages' AND policyname = 'gateway_inbound_messages_all') THEN
    CREATE POLICY gateway_inbound_messages_all ON public.gateway_inbound_messages FOR ALL USING (true) WITH CHECK (true);
  END IF;
END $$;

GRANT ALL ON public.gateway_devices TO anon, authenticated, service_role;
GRANT ALL ON public.gateway_power_events TO anon, authenticated, service_role;
GRANT ALL ON public.gateway_inbound_messages TO anon, authenticated, service_role;

-- Publish to Supabase Realtime for instant Admin Portal updates
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'gateway_devices') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.gateway_devices;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'gateway_power_events') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.gateway_power_events;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'gateway_inbound_messages') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.gateway_inbound_messages;
  END IF;
END $$;
