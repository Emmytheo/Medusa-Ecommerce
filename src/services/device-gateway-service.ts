import { TransactionBaseService } from "@medusajs/medusa";
import { Logger } from "winston";
import { Service } from "typedi";
import { createClient, SupabaseClient, RealtimeChannel } from "@supabase/supabase-js";
import crypto from "crypto";
import { GatewayAirtimeVendingService } from "./gateway-airtime-vending-service";
import { GatewayAiIntentService } from "./gateway-ai-intent-service";

export interface SendGatewaySmsResult {
  success: boolean;
  messageId?: string;
  commandId?: string;
  error?: string;
  deviceId?: string;
}

export interface GatewayCommandLog {
  id: string;
  command_id: string;
  device_id: string;
  action: string;
  status: "pending" | "processing" | "completed" | "failed" | "auth_failed";
  payload: Record<string, any>;
  response?: Record<string, any> | null;
  error_message?: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Module-level singleton — ONE Supabase client + ONE set of Realtime channels
// shared across ALL DeviceGatewayService instances (Medusa creates a new
// instance per request scope, which was causing 100s of concurrent Supabase
// WebSocket connections → Realtime quota exceeded → CHANNEL_ERROR → no SMS).
// ─────────────────────────────────────────────────────────────────────────────
let _sharedClient: SupabaseClient | null = null;
let _commandChannel: RealtimeChannel | null = null;
let _eventsChannel: RealtimeChannel | null = null;
let _onboardingChannel: RealtimeChannel | null = null;
let _commandChannelReady: boolean = false;
let _commandChannelInitPromise: Promise<void> | null = null;
let _watchdogTimer: NodeJS.Timeout | null = null;
let _isReconnecting: boolean = false;
let _pingCounter: number = 0;
const _activeDevices: Map<string, { lastSeen: number; metadata?: any }> = new Map();
const _pendingResolvers: Map<
  string,
  (res: { status: string; result?: any; error?: string }) => void
> = new Map();

function safeTeardownChannel(channel: RealtimeChannel | null): void {
  if (!channel) return;
  try {
    if (_sharedClient) {
      _sharedClient.removeChannel(channel).catch(() => {});
    }
  } catch (_) {}
}

function getSharedSupabaseClient(logger: any): SupabaseClient | null {
  if (_sharedClient) return _sharedClient;

  const supabaseUrl =
    process.env.SUPABASE_URL || "https://ehhevvujhtrjgcznewzg.supabase.co";
  // Prefer ANON key for Realtime WebSocket channel consistency with Flutter gateway app
  const supabaseKey =
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.STORAGE_SERVICE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    logger.warn(
      "[DeviceGatewayService] Supabase URL or Key is missing in environment."
    );
    return null;
  }

  try {
    _sharedClient = createClient(supabaseUrl, supabaseKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
      realtime: {
        heartbeatIntervalMs: 15000, // Frequent WebSocket heartbeats (15s) prevent idle NAT/proxy drops
        timeout: 10000,
        params: {
          eventsPerSecond: 20,
        },
      },
    });

    // Establish channels and start permanent watchdog
    setupSharedRealtimeChannels(logger);
    startRealtimeWatchdog(logger);
  } catch (err: any) {
    logger.error(
      `[DeviceGatewayService] Failed to initialize Supabase client: ${err.message}`
    );
  }

  return _sharedClient;
}

function ensureSharedCommandChannel(logger: any): Promise<void> {
  if (
    _commandChannelReady &&
    _commandChannel &&
    (_commandChannel as any).state === "joined"
  ) {
    return Promise.resolve();
  }
  if (_commandChannelInitPromise) {
    return _commandChannelInitPromise;
  }

  _commandChannelInitPromise = new Promise<void>((resolve) => {
    if (!_sharedClient) {
      return resolve();
    }

    if (!_commandChannel) {
      _commandChannel = _sharedClient.channel("gateway:commands");
    }

    const timer = setTimeout(() => {
      logger.warn(
        "[DeviceGatewayService] Command channel subscribe timed out — proceeding anyway."
      );
      resolve();
    }, 5000);

    _commandChannel.subscribe((status, err) => {
      if (status === "SUBSCRIBED") {
        _commandChannelReady = true;
        clearTimeout(timer);
        logger.info(
          "[DeviceGatewayService] Subscribed to Realtime channel 'gateway:commands'"
        );
        resolve();
      } else if (
        status === "CHANNEL_ERROR" ||
        status === "TIMED_OUT" ||
        status === "CLOSED"
      ) {
        logger.warn(
          `[DeviceGatewayService] Command channel status: ${status}${err ? ` (${err.message})` : ""}. Monitored by watchdog.`
        );
        clearTimeout(timer);
        _commandChannelReady = false;
        _commandChannelInitPromise = null;
        resolve();
      }
    });
  });

  return _commandChannelInitPromise;
}

function setupEventsChannel(logger: any): void {
  if (!_sharedClient) return;
  if (_eventsChannel && (_eventsChannel as any).state === "joined") return;

  try {
    if (_eventsChannel) {
      safeTeardownChannel(_eventsChannel);
      _eventsChannel = null;
    }

    _eventsChannel = _sharedClient.channel("gateway:device_events");
    _eventsChannel
      .on("broadcast", { event: "command_ack" }, (payload: any) => {
        handleSharedDeviceEvent(payload?.payload, logger);
      })
      .on("broadcast", { event: "command_result" }, (payload: any) => {
        handleSharedDeviceEvent(payload?.payload, logger);
      })
      .on("broadcast", { event: "heartbeat" }, (payload: any) => {
        handleSharedHeartbeat(payload?.payload, logger);
      })
      .on("broadcast", { event: "device_heartbeat" }, (payload: any) => {
        handleSharedHeartbeat(payload?.payload, logger);
      })
      .on("broadcast", { event: "power_event" }, (payload: any) => {
        handleSharedPowerEvent(payload?.payload, logger);
      })
      .on("broadcast", { event: "inbound_event" }, (payload: any) => {
        handleSharedInboundEvent(payload?.payload, logger);
      })
      .subscribe((status, err) => {
        if (status === "SUBSCRIBED") {
          logger.info(
            "[DeviceGatewayService] Subscribed to Realtime channel 'gateway:device_events'"
          );
        } else if (
          status === "CHANNEL_ERROR" ||
          status === "TIMED_OUT" ||
          status === "CLOSED"
        ) {
          logger.warn(
            `[DeviceGatewayService] Events channel status: ${status}${err ? ` (${err.message})` : ""}.`
          );
        }
      });
  } catch (err: any) {
    logger.warn(
      `[DeviceGatewayService] Events channel setup warning: ${err.message}`
    );
  }
}

function setupOnboardingChannel(logger: any): void {
  if (!_sharedClient) return;
  if (_onboardingChannel && (_onboardingChannel as any).state === "joined") return;

  try {
    if (_onboardingChannel) {
      safeTeardownChannel(_onboardingChannel);
      _onboardingChannel = null;
    }

    _onboardingChannel = _sharedClient.channel("gateway:onboarding_sync");
    _onboardingChannel
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "onboarding_requests" },
        async (payload: any) => {
          const row = payload?.new;
          if (row && (row.status === "pending" || row.status === "processing")) {
            logger.info(
              `[DeviceGatewayService] Realtime sync: intercepted new onboarding request ${row.id} for ${row.phone || row.sender}`
            );
            try {
              const localPort = process.env.PORT || 9001;
              await fetch(
                `http://127.0.0.1:${localPort}/admin/vendor/onboarding/sms-onboard`,
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(row),
                }
              );
            } catch (err: any) {
              logger.warn(
                `[DeviceGatewayService] Failed to auto-provision onboarding request: ${err.message}`
              );
            }
          }
        }
      )
      .subscribe((status, err) => {
        if (status === "SUBSCRIBED") {
          logger.info(
            "[DeviceGatewayService] Subscribed to Realtime channel 'gateway:onboarding_sync'"
          );
        } else if (
          status === "CHANNEL_ERROR" ||
          status === "TIMED_OUT" ||
          status === "CLOSED"
        ) {
          logger.warn(
            `[DeviceGatewayService] Onboarding sync channel status: ${status}${err ? ` (${err.message})` : ""}.`
          );
        }
      });
  } catch (err: any) {
    logger.warn(
      `[DeviceGatewayService] Onboarding sync channel setup warning: ${err.message}`
    );
  }
}

function setupSharedRealtimeChannels(logger: any): void {
  ensureSharedCommandChannel(logger);
  setupEventsChannel(logger);
  setupOnboardingChannel(logger);
}

function startRealtimeWatchdog(logger: any): void {
  if (_watchdogTimer) return;

  logger.info(
    "[DeviceGatewayService] 🛡️ Starting Realtime Watchdog (15s health check, 30s keepalive ping)..."
  );

  _watchdogTimer = setInterval(async () => {
    if (_isReconnecting) return;

    try {
      if (!_sharedClient) {
        getSharedSupabaseClient(logger);
        return;
      }

      _pingCounter++;
      const isConnected = (_sharedClient.realtime as any)?.isConnected?.();

      // 1. WebSocket socket-level health check & auto-reconnect
      if (isConnected === false) {
        logger.warn(
          "[DeviceGatewayService] ⚠️ Watchdog: Realtime WebSocket disconnected. Reconnecting..."
        );
        _isReconnecting = true;
        try {
          _commandChannelReady = false;
          _commandChannelInitPromise = null;
          _commandChannel = null;
          _eventsChannel = null;
          _onboardingChannel = null;

          try {
            await _sharedClient.removeAllChannels();
          } catch (_) {}

          _sharedClient.realtime.disconnect();
          _sharedClient.realtime.connect();

          setTimeout(() => {
            setupSharedRealtimeChannels(logger);
            _isReconnecting = false;
          }, 2000);
          return;
        } catch (reconnErr: any) {
          logger.warn(
            `[DeviceGatewayService] Watchdog reconnect exception: ${reconnErr.message}`
          );
          _isReconnecting = false;
        }
        return;
      }

      // 2. Channel-level health check
      const commandState = (_commandChannel as any)?.state;
      const eventsState = (_eventsChannel as any)?.state;
      const onboardingState = (_onboardingChannel as any)?.state;

      if (
        !_commandChannel ||
        commandState === "closed" ||
        commandState === "errored"
      ) {
        logger.info(
          `[DeviceGatewayService] Watchdog: Refreshing command channel (prev: ${commandState || "null"})...`
        );
        safeTeardownChannel(_commandChannel);
        _commandChannel = null;
        _commandChannelReady = false;
        _commandChannelInitPromise = null;
        ensureSharedCommandChannel(logger);
      }

      if (
        !_eventsChannel ||
        eventsState === "closed" ||
        eventsState === "errored"
      ) {
        logger.info(
          `[DeviceGatewayService] Watchdog: Refreshing events channel (prev: ${eventsState || "null"})...`
        );
        setupEventsChannel(logger);
      }

      if (
        !_onboardingChannel ||
        onboardingState === "closed" ||
        onboardingState === "errored"
      ) {
        logger.info(
          `[DeviceGatewayService] Watchdog: Refreshing onboarding channel (prev: ${onboardingState || "null"})...`
        );
        setupOnboardingChannel(logger);
      }

      // 3. Keepalive Broadcast Ping every 30 seconds
      if (
        _pingCounter % 2 === 0 &&
        _commandChannel &&
        _commandChannelReady &&
        commandState === "joined"
      ) {
        try {
          const pingPromise = _commandChannel.send({
            type: "broadcast",
            event: "server_ping",
            payload: { timestamp: Math.floor(Date.now() / 1000) },
          });

          const sendRes = await Promise.race([
            pingPromise,
            new Promise<string>((_, reject) =>
              setTimeout(
                () => reject(new Error("Watchdog ping timeout (5s)")),
                5000
              )
            ),
          ]);

          if (sendRes !== "ok") {
            logger.warn(
              `[DeviceGatewayService] Watchdog ping returned '${sendRes}'. Refreshing command channel.`
            );
            _commandChannelReady = false;
            _commandChannelInitPromise = null;
            safeTeardownChannel(_commandChannel);
            _commandChannel = null;
            ensureSharedCommandChannel(logger);
          }
        } catch (pingErr: any) {
          logger.warn(
            `[DeviceGatewayService] Watchdog ping error: ${pingErr.message}. Refreshing command channel.`
          );
          _commandChannelReady = false;
          _commandChannelInitPromise = null;
          safeTeardownChannel(_commandChannel);
          _commandChannel = null;
          ensureSharedCommandChannel(logger);
        }
      }

      // 4. Auto-flush any stuck pending commands
      await flushStuckPendingCommands(logger);
    } catch (cycleErr: any) {
      logger.warn(
        `[DeviceGatewayService] Watchdog cycle warning: ${cycleErr.message}`
      );
    }
  }, 15000);

  if (_watchdogTimer.unref) {
    _watchdogTimer.unref();
  }
}

async function flushStuckPendingCommands(logger: any): Promise<void> {
  if (!_sharedClient) return;
  try {
    const twentySecAgo = new Date(Date.now() - 20 * 1000).toISOString();
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    const { data: stuckCommands } = await _sharedClient
      .from("device_command_logs")
      .select("*")
      .eq("status", "pending")
      .lt("created_at", twentySecAgo)
      .gt("created_at", tenMinAgo)
      .lt("retry_count", 3)
      .limit(5);

    if (!stuckCommands || stuckCommands.length === 0) return;

    logger.info(
      `[DeviceGatewayService] 🔄 Watchdog: Found ${stuckCommands.length} unacknowledged pending command(s). Re-dispatching...`
    );

    const secret =
      process.env.GATEWAY_SERVER_SECRET || "antigravity-secret-key-2026";

    for (const cmd of stuckCommands) {
      await _sharedClient
        .from("device_command_logs")
        .update({
          retry_count: (cmd.retry_count || 0) + 1,
          updated_at: new Date().toISOString(),
        })
        .eq("command_id", cmd.command_id);

      const timestamp = Math.floor(Date.now() / 1000);
      const canonical = `${cmd.command_id}|${cmd.device_id}|${timestamp}|${cmd.action}|${JSON.stringify(cmd.payload)}`;
      const signature = crypto
        .createHmac("sha256", secret)
        .update(canonical)
        .digest("hex");

      const envelope = {
        command_id: cmd.command_id,
        device_id: cmd.device_id,
        timestamp,
        action: cmd.action,
        signature,
        payload: cmd.payload,
      };

      const sendStatus = await broadcastCommandEnvelope(envelope, logger);
      logger.info(
        `[DeviceGatewayService] Watchdog re-flushed command ${cmd.command_id} to '${cmd.device_id}'. Status: ${sendStatus}`
      );
    }
  } catch (err: any) {
    logger.warn(
      `[DeviceGatewayService] flushStuckPendingCommands warning: ${err.message}`
    );
  }
}

async function broadcastCommandEnvelope(
  envelope: any,
  logger: any
): Promise<string> {
  const client = getSharedSupabaseClient(logger);
  if (!client) return "no_client";

  await ensureSharedCommandChannel(logger);

  if (!_commandChannel) return "no_channel";

  try {
    const payloadWrapper = {
      type: "broadcast",
      event: "execute_command",
      ...envelope,
      payload: {
        ...envelope,
        ...envelope.payload,
        payload: envelope.payload,
      },
    };

    let status = await _commandChannel.send(payloadWrapper);

    if (status !== "ok") {
      logger.warn(
        `[DeviceGatewayService] Broadcast returned '${status}'. Refreshing channel and retrying...`
      );
      _commandChannelReady = false;
      _commandChannelInitPromise = null;
      safeTeardownChannel(_commandChannel);
      _commandChannel = null;
      await ensureSharedCommandChannel(logger);
      if (_commandChannel) {
        status = await _commandChannel.send(payloadWrapper);
      }
    }
    return status;
  } catch (err: any) {
    logger.warn(
      `[DeviceGatewayService] broadcastCommandEnvelope exception: ${err.message}`
    );
    return "error";
  }
}

async function flushPendingCommandsForDevice(
  deviceId: string,
  logger: any
): Promise<void> {
  if (!_sharedClient) return;
  try {
    const windowStart = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const { data: pendingCommands } = await _sharedClient
      .from("device_command_logs")
      .select("*")
      .eq("device_id", deviceId)
      .eq("status", "pending")
      .gte("created_at", windowStart)
      .order("created_at", { ascending: true })
      .limit(10);

    if (!pendingCommands || pendingCommands.length === 0) return;

    logger.info(
      `[DeviceGatewayService] 📲 Gateway '${deviceId}' checked in! Auto-flushing ${pendingCommands.length} pending SMS command(s)...`
    );

    const secret =
      process.env.GATEWAY_SERVER_SECRET || "antigravity-secret-key-2026";

    for (const cmd of pendingCommands) {
      const timestamp = Math.floor(Date.now() / 1000);
      const canonical = `${cmd.command_id}|${cmd.device_id}|${timestamp}|${cmd.action}|${JSON.stringify(cmd.payload)}`;
      const signature = crypto
        .createHmac("sha256", secret)
        .update(canonical)
        .digest("hex");

      const envelope = {
        command_id: cmd.command_id,
        device_id: cmd.device_id,
        timestamp,
        action: cmd.action,
        signature,
        payload: cmd.payload,
      };

      const sendStatus = await broadcastCommandEnvelope(envelope, logger);
      logger.info(
        `[DeviceGatewayService] Flushed pending command ${cmd.command_id} to '${deviceId}'. Status: ${sendStatus}`
      );
    }
  } catch (err: any) {
    logger.warn(
      `[DeviceGatewayService] flushPendingCommands error: ${err.message}`
    );
  }
}

function handleSharedDeviceEvent(event: any, logger: any): void {
  if (!event || !event.command_id) return;

  const { command_id, device_id, status, result, error_message, timestamp } =
    event;

  if (device_id) {
    _activeDevices.set(device_id, {
      lastSeen: timestamp || Math.floor(Date.now() / 1000),
    });
  }

  logger.info(
    `[DeviceGatewayService] Received device callback for command ${command_id} from ${device_id || "device"}: status=${status}`
  );

  const resolver = _pendingResolvers.get(command_id);
  if (resolver) {
    resolver({ status, result, error: error_message });
    _pendingResolvers.delete(command_id);
  }

  if (
    _sharedClient &&
    (status === "completed" || status === "failed" || status === "auth_failed")
  ) {
    if (status === "completed" && device_id && (event.action === "send_sms" || result?.state === "sent_to_smsc")) {
      _sharedClient
        .from("device_command_logs")
        .select("payload")
        .eq("command_id", command_id)
        .maybeSingle()
        .then(({ data: row }) => {
          const p: any = row?.payload && typeof row.payload === "object" ? row.payload : {};
          const to = String(p.phone_number || p.to || p.phone || "");
          const body = String(p.message || p.body || "");
          GatewayAirtimeVendingService.recordOutboundSmsUsage(_sharedClient!, String(device_id), to, body).catch(() => {});
        }, () => {});
    }
    _sharedClient
      .from("device_command_logs")
      .update({
        status,
        response: result || null,
        error_message: error_message || null,
        updated_at: new Date().toISOString(),
      })
      .eq("command_id", command_id)
      .then(({ error }) => {
        if (error) {
          logger.warn(
            `[DeviceGatewayService] Failed to update device_command_logs for ${command_id}: ${error.message}`
          );
        }
      });
  }
}

function handleSharedHeartbeat(payload: any, logger: any): void {
  if (!payload?.device_id) return;
  const deviceId = String(payload.device_id);
  const nowIso = new Date().toISOString();
  _activeDevices.set(deviceId, {
    lastSeen: payload.timestamp || Math.floor(Date.now() / 1000),
    metadata: payload.metadata,
  });

  // Persist live telemetry snapshot to public.gateway_devices
  if (_sharedClient) {
    const m = (payload.metadata && typeof payload.metadata === "object") ? payload.metadata : {};
    const wan = m.wan || {};
    const cell = m.cellular || {};
    const pwr = m.power || {};
    const stg = m.storage || {};
    const row: Record<string, any> = {
      device_id: deviceId,
      hardware_id: m.device_id || m.hardware_id || null,
      board_target: m.board_target || null,
      firmware_v: m.firmware_v || null,
      status: payload.status || "online",
      last_seen_at: nowIso,
      uptime_s: typeof m.uptime_s === "number" ? m.uptime_s : 0,
      wan_state: wan.state || null,
      active_wan: wan.active || null,
      wan_mode: wan.wan_mode || "auto",
      softap_mode: wan.softap_mode || "on_wifi_loss",
      fallback_aps: Array.isArray(wan.fallback_aps) ? wan.fallback_aps : [],
      cellular_sync_active: Boolean(wan.cellular_sync_active),
      wifi_ssid: wan.wifi_ssid || null,
      wifi_ip: wan.wifi_ip || null,
      wifi_rssi_dbm: typeof wan.wifi_rssi_dbm === "number" ? wan.wifi_rssi_dbm : null,
      mdns_url: wan.mdns_url || null,
      softap_active: Boolean(wan.softap_active),
      carrier: cell.auto_carrier || cell.operator || null,
      plmn: cell.plmn_home || null,
      rat: cell.rat || null,
      rsrp_dbm: typeof cell.rsrp_dbm === "number" ? cell.rsrp_dbm : null,
      rsrq_db: typeof cell.rsrq_db === "number" ? cell.rsrq_db : null,
      sinr_db: typeof cell.sinr_db === "number" ? cell.sinr_db : null,
      csq: typeof cell.csq === "number" ? cell.csq : null,
      lte_ip: cell.lte_ip || null,
      iccid: cell.iccid || null,
      msisdn: cell.msisdn || null,
      active_apn: cell.active_apn || null,
      smsc_active: cell.smsc_active || null,
      ...(typeof cell.sim_airtime_ngn === "number" ? { airtime_balance_ngn: cell.sim_airtime_ngn } : {}),
      ...(typeof cell.sim_data_mb === "number" ? { data_balance_mb: cell.sim_data_mb } : {}),
      ...(cell.sim_data_expiry ? { data_expiry_at: cell.sim_data_expiry } : {}),
      contacts_count: typeof m.safety?.contacts_count === "number" ? m.safety.contacts_count : 0,
      ota_slot: m.safety?.ota_slot || null,
      default_pass_warning: Boolean(m.safety?.default_pass_warning),
      power_source: pwr.source || null,
      power_state: pwr.state || pwr.source || null,
      vbat_mv: typeof pwr.vbat_mv === "number" ? pwr.vbat_mv : null,
      vsolar_mv: typeof pwr.vsolar_mv === "number" ? pwr.vsolar_mv : null,
      battery_pct: typeof pwr.battery_pct === "number" ? pwr.battery_pct : null,
      dv_mv_30s: typeof pwr.dv_mv_30s === "number" ? pwr.dv_mv_30s : 0,
      charging: Boolean(pwr.charging),
      battery_present: Boolean(pwr.battery_present),
      usb_connected: Boolean(pwr.usb_connected),
      solar_present: Boolean(pwr.solar_present),
      low_battery: Boolean(pwr.low_battery),
      critical_battery: Boolean(pwr.critical_battery),
      sd_mounted: Boolean(stg.sd_mounted),
      sd_card_type: stg.sd_card_type || null,
      sd_free_mb: typeof stg.sd_free_mb === "number" ? stg.sd_free_mb : 0,
      sd_total_mb: typeof stg.sd_total_mb === "number" ? stg.sd_total_mb : 0,
      ffat_free_kb: typeof stg.ffat_free_kb === "number" ? stg.ffat_free_kb : 0,
      offline_queued: typeof stg.offline_queued === "number" ? stg.offline_queued : 0,
      free_heap: typeof stg.free_heap === "number" ? stg.free_heap : 0,
      free_psram: typeof stg.free_psram === "number" ? stg.free_psram : 0,
      sms_sent: typeof cell.sms_sent === "number" ? cell.sms_sent : (payload.total_processed || 0),
      sms_received: typeof cell.sms_received === "number" ? cell.sms_received : 0,
      sms_out_queue: typeof cell.sms_out_queue === "number" ? cell.sms_out_queue : (payload.queue_length || 0),
      capabilities: cell.capabilities || {},
      raw_metadata: m,
      updated_at: nowIso,
    };
    _sharedClient
      .from("gateway_devices")
      .upsert(row, { onConflict: "device_id" })
      .then(({ error }) => {
        if (error) logger.warn(`[DeviceGatewayService] gateway_devices upsert warning: ${error.message}`);
      });
  }

  // Auto-flush any pending commands whenever the phone gateway sends a heartbeat
  flushPendingCommandsForDevice(deviceId, logger).catch((err) => {
    logger.warn(
      `[DeviceGatewayService] Error auto-flushing pending commands: ${err.message}`
    );
  });

  // Periodic Scheduled Carrier Balance Poll (catches external recharges even if modem was off or SMS missed)
  if (_sharedClient && deviceId) {
    const lastPollCheck = (globalThis as any).__afGwLastPollCheck || ((globalThis as any).__afGwLastPollCheck = new Map<string, number>());
    const prevCheckMs = lastPollCheck.get(deviceId) || 0;
    if (Date.now() - prevCheckMs > 30 * 60 * 1000) {
      lastPollCheck.set(deviceId, Date.now());
      _sharedClient
        .from("gateway_sim_subscriptions")
        .select("auto_balance_poll_hours, last_checked_at")
        .eq("device_id", deviceId)
        .maybeSingle()
        .then(({ data: sub }) => {
          const pollHours = Number(sub?.auto_balance_poll_hours ?? 12);
          if (pollHours <= 0) return;
          const lastChecked = sub?.last_checked_at ? new Date(sub.last_checked_at).getTime() : 0;
          if (Date.now() - lastChecked >= pollHours * 3600 * 1000) {
            logger.info(`[DeviceGatewayService] Auto-polling SIM balance for '${deviceId}' (interval=${pollHours}h)`);
            const svc = new DeviceGatewayService({ logger });
            svc.sendRemoteCommand(deviceId, "check_sim_balance", { shortcode: "323", keyword: "2" }, 0).catch(() => {});
          }
        }, () => {});
    }
  }
}

function handleSharedPowerEvent(payload: any, logger: any): void {
  if (!payload || !payload.device_id) return;
  const deviceId = String(payload.device_id);
  const nowIso = new Date().toISOString();
  logger.warn(
    `[DeviceGatewayService] ⚡ Power Event from '${deviceId}': ${payload.event_name} (${payload.prev_state} -> ${payload.new_state}) VBAT=${payload.vbat_mv}mV (${payload.battery_pct}%) VSOLAR=${payload.vsolar_mv}mV`
  );
  if (!_sharedClient) return;

  _sharedClient
    .from("gateway_power_events")
    .insert({
      device_id: deviceId,
      hardware_id: payload.hardware_id || null,
      event_name: payload.event_name || "power_source_changed",
      prev_state: payload.prev_state || null,
      new_state: payload.new_state || payload.state || null,
      source: payload.source || null,
      state: payload.state || null,
      vbat_mv: typeof payload.vbat_mv === "number" ? payload.vbat_mv : null,
      vsolar_mv: typeof payload.vsolar_mv === "number" ? payload.vsolar_mv : null,
      battery_pct: typeof payload.battery_pct === "number" ? payload.battery_pct : null,
      dv_mv_30s: typeof payload.dv_mv_30s === "number" ? payload.dv_mv_30s : 0,
      charging: Boolean(payload.charging),
      battery_present: Boolean(payload.battery_present),
      low_battery: Boolean(payload.low_battery),
      critical_battery: Boolean(payload.critical_battery),
      raw_payload: payload,
      created_at: nowIso,
    })
    .then(({ error }) => {
      if (error) logger.warn(`[DeviceGatewayService] gateway_power_events insert warning: ${error.message}`);
    });

  // Immediately patch device row so Admin UI reflects outage/charging switch in <1s
  _sharedClient
    .from("gateway_devices")
    .upsert({
      device_id: deviceId,
      hardware_id: payload.hardware_id || null,
      status: payload.critical_battery ? "critical_power" : "online",
      last_seen_at: nowIso,
      power_source: payload.source || null,
      power_state: payload.state || payload.new_state || null,
      vbat_mv: typeof payload.vbat_mv === "number" ? payload.vbat_mv : null,
      vsolar_mv: typeof payload.vsolar_mv === "number" ? payload.vsolar_mv : null,
      battery_pct: typeof payload.battery_pct === "number" ? payload.battery_pct : null,
      dv_mv_30s: typeof payload.dv_mv_30s === "number" ? payload.dv_mv_30s : 0,
      charging: Boolean(payload.charging),
      battery_present: Boolean(payload.battery_present),
      low_battery: Boolean(payload.low_battery),
      critical_battery: Boolean(payload.critical_battery),
      updated_at: nowIso,
    }, { onConflict: "device_id" })
    .then(({ error }) => {
      if (error) logger.warn(`[DeviceGatewayService] power event device update warning: ${error.message}`);
    });
}

function handleSharedInboundEvent(payload: any, logger: any): void {
  if (!payload || !_sharedClient) return;
  if (payload.event_type === "power_event") {
    handleSharedPowerEvent(payload, logger);
    return;
  }
  if (payload.event_type === "sms_delivery_report") {
    const cmdId = payload.command_id;
    if (!cmdId) return;
    const code = Number(payload.status_code ?? 0);
    const delivered = Boolean(payload.delivered || code === 0 || code === 1);
    const tempPending = !delivered && code >= 0x20 && code <= 0x3f;
    const reason = delivered
      ? null
      : code === 0x22
      ? "Handset unreachable/off — carrier still retrying (0x22)"
      : code === 0x42
      ? "Rejected by carrier/DND (0x42)"
      : code === 0x43
      ? "Number not obtainable (0x43)"
      : code === 0x46
      ? "Unknown/invalid subscriber number (0x46)"
      : `Carrier DLR ${tempPending ? "pending/retrying" : "rejected"} (0x${code.toString(16)})`;
    const nowIso = new Date().toISOString();
    logger.info(
      `[DeviceGatewayService] 📬 SMS Delivery Report (+CDS) for ${cmdId} -> ${payload.recipient || "?"}: ${delivered ? "DELIVERED" : reason}`
    );
    _sharedClient
      .from("device_command_logs")
      .update({
        status: delivered ? "completed" : tempPending ? "processing" : "failed",
        response: {
          state: delivered ? "delivered" : tempPending ? "retrying" : "undelivered",
          delivered,
          delivery_status_code: code,
          recipient: payload.recipient || null,
          delivered_at: nowIso,
        },
        error_message: reason,
        updated_at: nowIso,
      })
      .eq("command_id", cmdId)
      .then(({ error }) => {
        if (error) logger.warn(`[DeviceGatewayService] DLR update warning for ${cmdId}: ${error.message}`);
      });
    return;
  }
  if (payload.event_type === "security_alert") {
    logger.error(
      `[DeviceGatewayService] 🚨 SECURITY ALERT from '${payload.device_id}': ${payload.reason} (sender=${payload.sender})`
    );
    _sharedClient
      .from("gateway_sms_conversations")
      .insert({
        phone_e164: String(payload.sender || "unknown"),
        contact_role: "unauthorized",
        device_id: String(payload.device_id || "af_gateway_1"),
        direction: "inbound",
        body: String(payload.snippet || payload.reason || "OOB Security Alert"),
        intent: "admin_oob",
        confidence: 1,
        ai_provider: "heuristic",
        ai_summary: `BLOCKED OOB ATTEMPT: ${payload.reason}`,
        ticket_status: "escalated",
      })
      .then(() => {});
    return;
  }

  const sms = payload.sms;
  if (!sms || (!sms.sender && !sms.body)) return;

  const dev = payload.device || {};
  const rt = payload.routing || {};
  const eventId = payload.event_id || `in-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const deviceId = dev.gateway_id || payload.gateway_id || process.env.GATEWAY_TARGET_DEVICE_ID || dev.device_id || "af_gateway_1";
  const senderStr = String(sms.sender || "Unknown");
  const bodyStr = String(sms.body || "");

  const isReplaySync = Boolean(payload.replay_sync);
  const rawPdu = sms.raw_pdu_hex || null;
  const smscIso = sms.smsc_timestamp && !Number.isNaN(new Date(sms.smsc_timestamp).getTime())
    ? new Date(sms.smsc_timestamp).toISOString()
    : null;

  _sharedClient
    .from("gateway_inbound_messages")
    .upsert({
      event_id: eventId,
      device_id: String(deviceId),
      sender: senderStr,
      body: bodyStr,
      encoding: sms.encoding || "GSM7",
      smsc_timestamp: sms.smsc_timestamp || null,
      carrier: dev.operator || null,
      sim_iccid: dev.sim_iccid || null,
      buffered: Boolean(payload.buffered),
      matched_rules: Array.isArray(rt.matched_rules) ? rt.matched_rules : [],
      extracted: rt.extracted || {},
      raw_pdu_hex: rawPdu,
      raw_payload: payload,
      ...(isReplaySync && smscIso ? { created_at: smscIso } : {}),
    }, { onConflict: "event_id" })
    .select("id")
    .maybeSingle()
    .then(({ data: inserted, error }) => {
      if (error) logger.warn(`[DeviceGatewayService] gateway_inbound_messages upsert warning: ${error.message}`);
      if (!_sharedClient) return;
      if (isReplaySync) return; // Historical replay -> reconciled chronologically via reconcileSimLedger!

      // 1. Carrier balance / external recharge / data bundle auto-parser + hardware sync
      GatewayAirtimeVendingService.ingestCarrierBalanceSms(
        _sharedClient,
        String(deviceId),
        senderStr,
        bodyStr,
        logger,
        undefined,
        async (devId, airtime, dataMb, expiry) => {
          const svc = new DeviceGatewayService({ logger });
          await svc.sendRemoteCommand(devId, "update_sim_balance", { airtime_ngn: airtime, data_mb: dataMb, data_expiry: expiry }, 0);
        }
      ).catch((e) => logger.warn(`[GatewayVending] carrier parse err: ${e.message}`));

      // 2. DeepSeek / Heuristic AI Intent & Support Orchestrator
      GatewayAiIntentService.processInboundSms(
        _sharedClient,
        String(deviceId),
        senderStr,
        bodyStr,
        inserted?.id || null,
        async (replyTo, replyText, flashFlag, targetDev) => {
          const svc = new DeviceGatewayService({ logger });
          await svc.sendSms(replyTo, replyText, { purpose: "ai_support_reply", flash: flashFlag }, 0, targetDev, 0);
        },
        logger
      ).catch((e) => logger.warn(`[GatewayAiIntent] inbound orchestration err: ${e.message}`));
    });
}

@Service()
export class DeviceGatewayService extends TransactionBaseService {
  protected readonly logger_: Logger;

  constructor(container: any) {
    super(container);
    const fallbackLogger = {
      info: (msg: any) => console.log(msg),
      warn: (msg: any) => console.warn(msg),
      error: (msg: any) => console.error(msg),
    };

    try {
      this.logger_ =
        container?.logger ||
        (container?.resolve ? container.resolve("logger") : fallbackLogger);
    } catch (_) {
      this.logger_ = container?.logger || fallbackLogger;
    }

    if (!this.logger_ || typeof this.logger_.info !== "function") {
      this.logger_ = fallbackLogger as any;
    }

    // Initialize the shared singleton client (no-op if already done)
    getSharedSupabaseClient(this.logger_);
  }

  /**
   * Signs a command envelope using HMAC-SHA256 based on the canonical string specification:
   * canonical_string = "${command_id}|${device_id}|${timestamp}|${action}|${JSON.stringify(payload)}"
   */
  public signPayload(
    commandId: string,
    deviceId: string,
    timestamp: number,
    action: string,
    payload: any
  ): string {
    const secret =
      process.env.GATEWAY_SERVER_SECRET || "antigravity-secret-key-2026";
    const canonical = `${commandId}|${deviceId}|${timestamp}|${action}|${JSON.stringify(payload)}`;
    return crypto.createHmac("sha256", secret).update(canonical).digest("hex");
  }

  /**
   * Normalizes recipient phone number to standard international E.164 (+234...).
   */
  public normalizePhoneNumber(phone: string): string {
    const raw = phone.trim();
    if (raw.startsWith("+")) {
      return "+" + raw.replace(/\D/g, "");
    }
    const digits = raw.replace(/\D/g, "");
    if (digits.startsWith("234")) {
      return "+" + digits;
    }
    if (digits.startsWith("0") && digits.length === 11) {
      return "+234" + digits.slice(1);
    }
    return "+" + digits;
  }

  /**
   * Dispatches an SMS or OTP message through the Android Cellular Edge Gateway.
   *
   * @param to Recipient phone number.
   * @param message SMS body text.
   * @param metadata Optional metadata (e.g. purpose: 'otp', user_id).
   * @param simSlot SIM card slot on device (0 for SIM 1, 1 for SIM 2).
   * @param targetDeviceId Device ID to route to, or "all" for any available gateway.
   * @param waitForAckMs Optional duration to await confirmation from the device before returning.
   */
  async sendSms(
    to: string,
    message: string,
    metadata?: Record<string, any>,
    simSlot: number = 0,
    targetDeviceId: string = "all",
    waitForAckMs: number = 0
  ): Promise<SendGatewaySmsResult> {
    const client = getSharedSupabaseClient(this.logger_);
    if (!client) {
      return {
        success: false,
        error: "Supabase client not configured for Phone Gateway",
      };
    }

    const commandId = crypto.randomUUID();
    const timestamp = Math.floor(Date.now() / 1000);
    const action = "send_sms";
    // Resolve to an explicit device ID — never send to "all" to prevent duplicate execution
    const resolvedDeviceId =
      process.env.GATEWAY_TARGET_DEVICE_ID ||
      (targetDeviceId && targetDeviceId !== "all"
        ? targetDeviceId
        : "android_gateway_1");
    const deviceId = resolvedDeviceId;
    const formattedPhone = this.normalizePhoneNumber(to);
    const isFlash = Boolean(metadata?.flash || metadata?.flash_class0 || metadata?.class0);
    const dlrFlag =
      typeof metadata?.delivery_report === "boolean"
        ? metadata.delivery_report
        : formattedPhone.replace(/\D/g, "").length >= 7;
    const prio =
      metadata?.priority === "critical" || metadata?.priority === "bulk"
        ? metadata.priority
        : isFlash
        ? "critical"
        : "normal";

    // Alphabetical key ordering for canonical string match with Phoenix and ESP32 HMAC verifier
    const payload: Record<string, any> = {
      delivery_report: dlrFlag,
      flash: isFlash,
      message,
      phone_number: formattedPhone,
      priority: prio,
      sim_slot: simSlot,
    };

    const signature = this.signPayload(commandId, deviceId, timestamp, action, payload);

    try {
      // 1. Initial audit log insert in Supabase table
      const { error: insertErr } = await client
        .from("device_command_logs")
        .insert({
          command_id: commandId,
          device_id: deviceId,
          action,
          status: "pending",
          payload,
        });

      if (insertErr) {
        this.logger_.warn(
          `[DeviceGatewayService] Failed to record initial command log for ${commandId}: ${insertErr.message}`
        );
      }

      // 2. Broadcast command with automatic reconnection & retry
      const commandEnvelope = {
        command_id: commandId,
        device_id: deviceId,
        timestamp,
        action,
        signature,
        payload,
      };

      const sendStatus = await broadcastCommandEnvelope(
        commandEnvelope,
        this.logger_
      );

      this.logger_.info(
        `[DeviceGatewayService] Dispatched SMS command ${commandId} to target '${deviceId}' for ${formattedPhone}. Send status: ${sendStatus}`
      );

      // 3. Resilient background pulse: if still unacknowledged after 2.5s, send a 2nd pulse
      setTimeout(async () => {
        try {
          if (!_sharedClient) return;
          const { data } = await _sharedClient
            .from("device_command_logs")
            .select("status")
            .eq("command_id", commandId)
            .single();

          if (data && data.status === "pending") {
            const timestamp2 = Math.floor(Date.now() / 1000);
            const secret =
              process.env.GATEWAY_SERVER_SECRET || "antigravity-secret-key-2026";
            const canonical2 = `${commandId}|${deviceId}|${timestamp2}|${action}|${JSON.stringify(payload)}`;
            const signature2 = crypto
              .createHmac("sha256", secret)
              .update(canonical2)
              .digest("hex");

            const envelope2 = {
              command_id: commandId,
              device_id: deviceId,
              timestamp: timestamp2,
              action,
              signature: signature2,
              payload,
            };

            await broadcastCommandEnvelope(envelope2, this.logger_);
            this.logger_.info(
              `[DeviceGatewayService] Sent 2nd pulse for unacknowledged command ${commandId}`
            );
          }
        } catch (_) {}
      }, 2500);

      // 4. If caller requested synchronous acknowledgment, wait up to waitForAckMs
      if (waitForAckMs > 0) {
        const ackPromise = new Promise<{ status: string; result?: any; error?: string }>(
          (resolve) => {
            const timeout = setTimeout(() => {
              _pendingResolvers.delete(commandId);
              resolve({ status: "pending" });
            }, waitForAckMs);

            _pendingResolvers.set(commandId, (res) => {
              clearTimeout(timeout);
              resolve(res);
            });
          }
        );

        const ack = await ackPromise;
        if (ack.status === "failed" || ack.status === "auth_failed") {
          return {
            success: false,
            commandId,
            error: ack.error || `Device reported status: ${ack.status}`,
          };
        }
      }

      return {
        success: true,
        messageId: commandId,
        commandId,
        deviceId,
      };
    } catch (err: any) {
      this.logger_.error(
        `[DeviceGatewayService] Error dispatching SMS command to Phone Gateway: ${err.message}`
      );
      return {
        success: false,
        commandId,
        error: err.message,
      };
    }
  }

  /**
   * Broadcasts a ping command for liveness diagnostics.
   */
  async ping(targetDeviceId: string = "all"): Promise<SendGatewaySmsResult> {
    const client = getSharedSupabaseClient(this.logger_);
    if (!client) {
      return { success: false, error: "Supabase client not initialized" };
    }

    const commandId = crypto.randomUUID();
    const timestamp = Math.floor(Date.now() / 1000);
    const action = "ping";
    const deviceId = targetDeviceId || "all";
    const payload = {};

    const signature = this.signPayload(commandId, deviceId, timestamp, action, payload);

    const envelope = {
      command_id: commandId,
      device_id: deviceId,
      timestamp,
      action,
      payload,
      signature,
    };

    try {
      await ensureSharedCommandChannel(this.logger_);

      if (_commandChannel) {
        await _commandChannel.send({
          type: "broadcast",
          event: "execute_command",
          payload: envelope,
        });
      }

      return { success: true, commandId, messageId: commandId };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Fetches status of a command from the database.
   */
  async getCommandStatus(commandId: string): Promise<GatewayCommandLog | null> {
    const client = getSharedSupabaseClient(this.logger_);
    if (!client) return null;

    const { data, error } = await client
      .from("device_command_logs")
      .select("*")
      .eq("command_id", commandId)
      .single();

    if (error || !data) return null;
    return data as GatewayCommandLog;
  }

  /**
   * Retrieves recent gateway command logs for admin monitoring.
   */
  async getRecentLogs(limit: number = 50): Promise<GatewayCommandLog[]> {
    const client = getSharedSupabaseClient(this.logger_);
    if (!client) return [];

    const { data, error } = await client
      .from("device_command_logs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error || !data) return [];
    return data as GatewayCommandLog[];
  }

  /**
   * Returns list of currently active or recently seen gateway devices (merged with persisted DB telemetry).
   */
  public getActiveDevices(): Array<{ deviceId: string; lastSeen: number; metadata?: any }> {
    const list: Array<{ deviceId: string; lastSeen: number; metadata?: any }> = [];
    for (const [deviceId, info] of _activeDevices.entries()) {
      list.push({ deviceId, ...info });
    }
    return list;
  }

  public async getPersistedDevices(): Promise<any[]> {
    const client = getSharedSupabaseClient(this.logger_);
    const map = new Map<string, any>();

    if (client) {
      const { data } = await client
        .from("gateway_devices")
        .select("*")
        .order("last_seen_at", { ascending: false })
        .limit(50);
      if (Array.isArray(data)) {
        for (const row of data) {
          const ageMs = row.last_seen_at ? Date.now() - new Date(row.last_seen_at).getTime() : 999999;
          map.set(row.device_id, {
            ...row,
            deviceId: row.device_id,
            online: ageMs < 135000,
            age_seconds: Math.max(0, Math.floor(ageMs / 1000)),
          });
        }
      }
    }

    for (const [deviceId, info] of _activeDevices.entries()) {
      const existing = map.get(deviceId) || {};
      const lastMs = (info.lastSeen > 1e12 ? info.lastSeen : info.lastSeen * 1000) || Date.now();
      const ageMs = Date.now() - lastMs;
      map.set(deviceId, {
        ...existing,
        device_id: deviceId,
        deviceId,
        lastSeen: info.lastSeen,
        last_seen_at: existing.last_seen_at || new Date(lastMs).toISOString(),
        online: existing.online || ageMs < 135000,
        metadata: info.metadata || existing.raw_metadata,
      });
    }
    return Array.from(map.values());
  }

  public async getPowerEvents(deviceId?: string, limit: number = 50): Promise<any[]> {
    const client = getSharedSupabaseClient(this.logger_);
    if (!client) return [];
    let q = client
      .from("gateway_power_events")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (deviceId) q = q.eq("device_id", deviceId);
    const { data } = await q;
    return Array.isArray(data) ? data : [];
  }

  public async getInboundMessages(deviceId?: string, limit: number = 100): Promise<any[]> {
    const client = getSharedSupabaseClient(this.logger_);
    if (!client) return [];
    let q = client
      .from("gateway_inbound_messages")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (deviceId) q = q.eq("device_id", deviceId);
    const { data } = await q;
    return Array.isArray(data) ? data : [];
  }

  public getSupabaseClient(): SupabaseClient | null {
    return getSharedSupabaseClient(this.logger_);
  }

  public async sendRemoteCommand(
    targetDeviceId: string,
    action: string,
    payload: Record<string, any> = {},
    waitForAckMs: number = 6000
  ): Promise<SendGatewaySmsResult & { result?: any }> {
    const client = getSharedSupabaseClient(this.logger_);
    if (!client) return { success: false, error: "Supabase client not initialized" };

    const deviceId =
      targetDeviceId && targetDeviceId !== "all"
        ? targetDeviceId
        : process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1";
    const commandId = crypto.randomUUID();
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = this.signPayload(commandId, deviceId, timestamp, action, payload);

    await client.from("device_command_logs").insert({
      command_id: commandId,
      device_id: deviceId,
      action,
      status: "pending",
      payload,
    });

    const envelope = { command_id: commandId, device_id: deviceId, timestamp, action, signature, payload };
    await broadcastCommandEnvelope(envelope, this.logger_);

    if (waitForAckMs > 0) {
      let ack = await new Promise<{ status: string; result?: any; error?: string }>((resolve) => {
        let settled = false;
        const finish = (v: { status: string; result?: any; error?: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(pollTimer);
          _pendingResolvers.delete(commandId);
          resolve(v);
        };
        const timer = setTimeout(() => finish({ status: "pending" }), waitForAckMs);
        // Also poll DB response column (covers 4G LTE REST ACKs & large JSON payloads)
        const pollTimer = setInterval(async () => {
          try {
            const { data } = await client
              .from("device_command_logs")
              .select("status, response, error_message")
              .eq("command_id", commandId)
              .maybeSingle();
            if (data && (data.status === "completed" || data.status === "failed" || data.status === "auth_failed")) {
              finish({ status: data.status, result: data.response, error: data.error_message || undefined });
            }
          } catch (_) {}
        }, 1200);
        _pendingResolvers.set(commandId, (r) => {
          if (r.status === "processing") return;
          finish(r);
        });
      });

      if (!ack.result) {
        try {
          const { data } = await client
            .from("device_command_logs")
            .select("status, response, error_message")
            .eq("command_id", commandId)
            .maybeSingle();
          if (data?.response) {
            ack = { status: data.status || ack.status, result: data.response, error: data.error_message || ack.error };
          }
        } catch (_) {}
      }

      if (ack.status === "failed" || ack.status === "auth_failed") {
        return { success: false, commandId, deviceId, error: ack.error || ack.status };
      }
      return { success: true, commandId, deviceId, result: ack.result };
    }
    return { success: true, commandId, deviceId };
  }
}

export default DeviceGatewayService;
