import { TransactionBaseService } from "@medusajs/medusa";
import { SupabaseClient } from "@supabase/supabase-js";
import crypto from "crypto";

export interface SimTopupRequest {
  device_id: string;
  msisdn: string;
  carrier?: string;
  topup_type: "airtime" | "data_bundle";
  amount_ngn: number;
  data_mb?: number;
  biller_code?: string;
  item_code?: string;
  plan_name?: string;
  provider?: "flutterwave" | "vtpass" | "reloadly" | "manual" | "external_manual";
  triggered_by?: string;
  try_failover?: boolean;
  notes?: string;
}

export interface ParsedCarrierBalance {
  matched: boolean;
  airtime_ngn?: number;
  recharged_airtime_ngn?: number;
  data_mb?: number;
  recharged_data_mb?: number;
  data_expiry?: string;
  plan_name?: string;
  carrier?: string;
  is_external_recharge?: boolean;
  carrier_ref?: string;
  usage_warning_pct?: number;
  depleted?: boolean;
}

export interface ProviderTestResult {
  ok: boolean;
  provider: string;
  mode: string;
  configured: boolean;
  source?: "db" | "env" | "none";
  balance?: number | null;
  currency?: string;
  latency_ms: number;
  message: string;
  details?: Record<string, any>;
}

const RELOADLY_NG_OPERATORS: Record<string, number> = {
  MTN: 341,
  AIRTEL: 342,
  GLO: 340,
  "9MOBILE": 344,
};

function normalizeNgPhoneForVending(raw: string): string {
  const digits = (raw || "").replace(/\D/g, "");
  if (digits.startsWith("234") && digits.length >= 13) return "+" + digits;
  if (digits.startsWith("0") && digits.length === 11) return "+234" + digits.slice(1);
  return raw.trim();
}

function toLocalNgPhone(raw: string): string {
  const digits = (raw || "").replace(/\D/g, "");
  if (digits.startsWith("234") && digits.length === 13) return "0" + digits.slice(3);
  return digits;
}

function parseFlexibleDate(raw: string): string | null {
  const s = (raw || "").trim();
  if (!s) return null;
  // DD/MM/YYYY or DD-MM-YYYY (Nigerian carrier format!)
  const dmy = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
  if (dmy) {
    const d = parseInt(dmy[1], 10);
    const m = parseInt(dmy[2], 10);
    let y = parseInt(dmy[3], 10);
    if (y < 100) y += 2000;
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const dt = new Date(Date.UTC(y, m - 1, d, 23, 59, 59));
      if (!Number.isNaN(dt.getTime())) return dt.toISOString();
    }
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  return null;
}

export class GatewayAirtimeVendingService extends TransactionBaseService {
  constructor(container?: any) {
    super(container || {});
  }

  /**
   * Parses Nigerian carrier & external recharge SMS (MTN, Airtel, Glo, 9mobile, Share & Sell,
   * bank/OPay/PalmPay/voucher top-up alerts, data bundle activations, gifting, & expiry notices).
   */
  static parseCarrierSms(sender: string, body: string): ParsedCarrierBalance {
    const s = (sender || "").toLowerCase().trim();
    const b = body || "";
    const low = b.toLowerCase();

    const isKnownCarrier =
      s.includes("mtn") ||
      s.includes("topit") ||
      s.includes("airtel") ||
      s.includes("glo") ||
      s.includes("9mobile") ||
      s.includes("etisalat") ||
      s.includes("sharensell") ||
      ["323", "312", "131", "311", "127", "228", "229", "556", "310", "121", "141", "432", "777", "200"].includes(s);

    const hasRechargeKeywords =
      /(?:your recharge of|recharged|credited with|received\s+(?:ngn|n|₦)?\s*[0-9]|amt\s*:\s*(?:ngn|n|₦)\s*[0-9]|data gift|data bundle|data balance|main account balance|active data bundle|share\s*&\s*sell)/i.test(
        low
      );

    if (!isKnownCarrier && !hasRechargeKeywords) return { matched: false };

    const out: ParsedCarrierBalance = { matched: false };
    if (s.includes("mtn") || ["323", "312", "131", "311", "777"].includes(s) || low.includes("y'ello") || low.includes("mtn")) {
      out.carrier = "MTN Nigeria";
    } else if (s.includes("airtel") || ["121", "141", "432"].includes(s) || low.includes("airtel")) {
      out.carrier = "Airtel Nigeria";
    } else if (s.includes("glo") || s === "127" || low.includes("glo ")) {
      out.carrier = "Glo Nigeria";
    } else if (s.includes("9mobile") || ["228", "229", "200"].includes(s) || low.includes("9mobile")) {
      out.carrier = "9mobile Nigeria";
    }

    // 1. Exact Airtime Balance: "New balance: N 100.10", "main account balance is NGN 520.00", "Bal: N250"
    const balMatch = b.match(
      /(?:new\s+(?:account\s+)?balance|main\s+(?:account\s+)?bal(?:ance)?|airtime\s+bal(?:ance)?|account\s+bal(?:ance)?|bal(?:ance)?(?:\s+is)?)\s*[:=]?\s*(?:NGN|N|₦)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i
    );
    if (balMatch && balMatch[1]) {
      const val = parseFloat(balMatch[1].replace(/,/g, ""));
      if (!Number.isNaN(val)) {
        out.airtime_ngn = val;
        out.matched = true;
      }
    }

    // 2. External Airtime Recharge / Credit Detection (MTN Topit "Amt: N100.00", OPay, Bank, Voucher, Share & Sell)
    const rechMatch = b.match(
      /(?:recharge(?:d)?\s+(?:of|with)?|top[\s-]?up\s+(?:of)?|credited\s+with|received|amt\s*[:=])\s*(?:NGN|N|₦)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i
    );
    if (rechMatch && rechMatch[1]) {
      const amt = parseFloat(rechMatch[1].replace(/,/g, ""));
      if (!Number.isNaN(amt) && amt >= 10) {
        out.recharged_airtime_ngn = amt;
        out.is_external_recharge = true;
        out.matched = true;
      }
    }
    const refMatch = b.match(/\bref(?:erence)?\s*[:=]\s*([A-Za-z0-9\-_]{6,40})/i);
    if (refMatch && refMatch[1]) {
      out.carrier_ref = refMatch[1].trim();
    }

    // 3. Data Bundle Depletion / Expiry vs Active Data / External Data Purchase or Gifting
    if (
      /don['’]t have any active data|no active data|data (?:bundle|plan) has expired|exhausted your data|0(?:\.0+)?\s*mb/i.test(
        low
      )
    ) {
      out.data_mb = 0;
      out.depleted = true;
      out.matched = true;
    } else {
      const dataRechMatch = b.match(
        /(?:purchase(?:d)?|activated|bought|received|gifted|renewed|subscribed\s+to)\s+(?:of\s+)?(?:a\s+)?([0-9]+(?:\.[0-9]+)?)\s*(TB|GB|MB)/i
      );
      if (dataRechMatch && dataRechMatch[1]) {
        const num = parseFloat(dataRechMatch[1]);
        const unit = dataRechMatch[2].toUpperCase();
        const mb = unit === "TB" ? num * 1024 * 1024 : unit === "GB" ? num * 1024 : num;
        if (!Number.isNaN(mb) && mb > 0) {
          out.recharged_data_mb = Math.round(mb * 100) / 100;
          out.data_mb = out.recharged_data_mb;
          out.is_external_recharge = true;
          out.matched = true;
          const planMatch = b.match(/([0-9]+(?:\.[0-9]+)?\s*(?:GB|MB)\s+[a-z0-9\-\s]{2,24}(?:plan|bundle|data|gift)?)/i);
          if (planMatch) out.plan_name = planMatch[1].trim();
        }
      } else {
        const tbMatch = b.match(/([0-9]+(?:\.[0-9]+)?)\s*TB/i);
        const gbMatch = b.match(/([0-9]+(?:\.[0-9]+)?)\s*GB/i);
        const mbMatch = b.match(/([0-9]+(?:\.[0-9]+)?)\s*MB/i);
        if (tbMatch && tbMatch[1]) {
          out.data_mb = Math.round(parseFloat(tbMatch[1]) * 1024 * 1024 * 100) / 100;
          out.matched = true;
        } else if (gbMatch && gbMatch[1]) {
          out.data_mb = Math.round(parseFloat(gbMatch[1]) * 1024 * 100) / 100;
          out.matched = true;
        } else if (mbMatch && mbMatch[1]) {
          out.data_mb = Math.round(parseFloat(mbMatch[1]) * 100) / 100;
          out.matched = true;
        }
      }
    }

    // 4. Data usage percentage alerts ("used 80% of your data")
    const pctMatch = b.match(/used\s+(75|80|85|90|95|100)\s*%\s+of\s+your\s+data/i);
    if (pctMatch && pctMatch[1]) {
      out.usage_warning_pct = parseInt(pctMatch[1], 10);
      out.matched = true;
    }

    // 5. Expiry date extraction (absolute date OR relative "valid for 30 days" / "24 hours")
    const expMatch = b.match(
      /(?:expir(?:es|y|ing)\s*(?:on)?|valid\s*(?:till|until))\s*[:=]?\s*([0-9]{1,4}[\/-][0-9]{1,2}[\/-][0-9]{2,4}|[0-9]{1,2}\s+[A-Za-z]{3,9}\s+[0-9]{2,4})/i
    );
    if (expMatch && expMatch[1]) {
      const iso = parseFlexibleDate(expMatch[1]);
      if (iso) out.data_expiry = iso;
    } else {
      const relDays = b.match(/valid\s+for\s+(\d{1,3})\s+day/i);
      const relHours = b.match(/valid\s+for\s+(\d{1,3})\s+hour/i);
      if (relDays && relDays[1]) {
        out.data_expiry = new Date(Date.now() + parseInt(relDays[1], 10) * 86400 * 1000).toISOString();
      } else if (relHours && relHours[1]) {
        out.data_expiry = new Date(Date.now() + parseInt(relHours[1], 10) * 3600 * 1000).toISOString();
      }
    }

    return out;
  }

  /**
   * Tracks real-time outbound SMS airtime consumption between carrier balance checks
   * so the dashboard shows live estimated airtime & runway continuously.
   */
  static async recordOutboundSmsUsage(
    supabase: SupabaseClient,
    deviceId: string,
    segments: number = 1
  ): Promise<void> {
    if (!deviceId || segments <= 0) return;
    try {
      const { data: sub } = await supabase
        .from("gateway_sim_subscriptions")
        .select("airtime_balance_ngn, estimated_sms_cost_ngn, sms_sent_since_check")
        .eq("device_id", deviceId)
        .maybeSingle();
      if (!sub) return;
      const costPerSms = Number(sub.estimated_sms_cost_ngn ?? 4);
      const curBal = Number(sub.airtime_balance_ngn ?? 0);
      const nextBal = Math.max(0, Math.round((curBal - costPerSms * segments) * 100) / 100);
      const nextCount = Number(sub.sms_sent_since_check ?? 0) + segments;
      const nowIso = new Date().toISOString();

      await supabase
        .from("gateway_sim_subscriptions")
        .update({
          airtime_balance_ngn: curBal > 0 ? nextBal : curBal,
          sms_sent_since_check: nextCount,
          updated_at: nowIso,
        })
        .eq("device_id", deviceId);

      if (curBal > 0) {
        await supabase
          .from("gateway_devices")
          .update({ airtime_balance_ngn: nextBal, updated_at: nowIso })
          .eq("device_id", deviceId);
      }
    } catch (_) {}
  }

  /**
   * Ingests a carrier or external recharge SMS into gateway_sim_subscriptions + gateway_devices,
   * automatically logs external recharges (OPay/bank/voucher/Share&Sell/data gift) into
   * gateway_topup_logs, checks low-balance thresholds, and triggers alerts/auto-topup.
   */
  static async ingestCarrierBalanceSms(
    supabase: SupabaseClient,
    deviceId: string,
    sender: string,
    body: string,
    logger: any,
    notifyCallback?: (subject: string, text: string, deviceId: string) => Promise<void>,
    syncHardwareCallback?: (deviceId: string, airtime: number, dataMb: number, expiry: string) => Promise<void>
  ): Promise<ParsedCarrierBalance> {
    const parsed = this.parseCarrierSms(sender, body);
    if (!parsed.matched) return parsed;

    const nowIso = new Date().toISOString();
    const { data: existing } = await supabase
      .from("gateway_sim_subscriptions")
      .select("*")
      .eq("device_id", deviceId)
      .maybeSingle();

    const prevAirtime = Number(existing?.airtime_balance_ngn ?? 0);
    const prevData = Number(existing?.data_balance_mb ?? 0);

    let nextAirtime = prevAirtime;
    if (parsed.airtime_ngn !== undefined) {
      nextAirtime = parsed.airtime_ngn;
    } else if (parsed.recharged_airtime_ngn !== undefined) {
      nextAirtime = Math.round((prevAirtime + parsed.recharged_airtime_ngn) * 100) / 100;
    }

    let nextData = prevData;
    if (parsed.depleted) {
      nextData = 0;
    } else if (parsed.recharged_data_mb !== undefined) {
      nextData = Math.round((prevData + parsed.recharged_data_mb) * 100) / 100;
    } else if (parsed.data_mb !== undefined) {
      nextData = parsed.data_mb;
    }

    const nextExpiry = parsed.data_expiry || existing?.data_expiry_at || null;
    const nextPlan = parsed.plan_name || existing?.active_plan_name || null;

    // Detect if this recharge was EXTERNAL (bank app, OPay, PalmPay, USSD, voucher, Share & Sell)
    // Dedupe against internal API vending calls completed in the last 90 seconds so we never double-log.
    if (parsed.is_external_recharge && (parsed.recharged_airtime_ngn || parsed.recharged_data_mb)) {
      const ninetySecAgo = new Date(Date.now() - 90 * 1000).toISOString();
      const { data: recentLogs } = await supabase
        .from("gateway_topup_logs")
        .select("id, provider, topup_type, amount_ngn, created_at")
        .eq("device_id", deviceId)
        .gte("created_at", ninetySecAgo)
        .limit(5);

      const isData = Boolean(parsed.recharged_data_mb && !parsed.recharged_airtime_ngn);
      const targetType = isData ? "data_bundle" : "airtime";
      const isDuplicateInternal = (recentLogs || []).some((l: any) => {
        if (l.provider === "external_sms") {
          return l.topup_type === targetType && Math.abs(Number(l.amount_ngn || 0) - Number(parsed.recharged_airtime_ngn || 0)) < 5;
        }
        if (parsed.recharged_airtime_ngn && l.topup_type === "airtime" && Math.abs(Number(l.amount_ngn) - parsed.recharged_airtime_ngn) < 5) {
          return true;
        }
        if (parsed.recharged_data_mb && l.topup_type === "data_bundle") return true;
        return false;
      });

      if (!isDuplicateInternal) {
        await supabase.from("gateway_topup_logs").insert({
          device_id: deviceId,
          msisdn: existing?.msisdn || "+2347063075644",
          carrier: parsed.carrier || existing?.carrier || "MTN Nigeria",
          topup_type: isData ? "data_bundle" : "airtime",
          amount_ngn: parsed.recharged_airtime_ngn || 0,
          plan_name: isData ? parsed.plan_name || `${parsed.recharged_data_mb} MB External Data` : "External Airtime Recharge",
          provider: "external_sms",
          provider_ref: parsed.carrier_ref || `ext-sms-${Date.now()}`,
          status: "completed",
          triggered_by: "external_recharge_detected",
          response_payload: {
            detected_from_sender: sender,
            recharged_airtime_ngn: parsed.recharged_airtime_ngn || null,
            recharged_data_mb: parsed.recharged_data_mb || null,
            raw_sms: body.slice(0, 400),
          },
        });
        logger?.info?.(
          `[GatewayVending] Auto-detected EXTERNAL recharge on ${deviceId}: airtime=${parsed.recharged_airtime_ngn || 0} NGN, data=${parsed.recharged_data_mb || 0} MB (sender=${sender})`
        );
      }
    }

    const subPatch: Record<string, any> = {
      device_id: deviceId,
      carrier: parsed.carrier || existing?.carrier || "MTN Nigeria",
      msisdn: existing?.msisdn || null,
      airtime_balance_ngn: nextAirtime,
      data_balance_mb: nextData,
      data_expiry_at: nextExpiry,
      active_plan_name: nextPlan,
      last_checked_at: nowIso,
      sms_sent_since_check: 0,
      raw_carrier_sms: body.slice(0, 600),
      updated_at: nowIso,
    };
    if (parsed.is_external_recharge) {
      subPatch.last_external_recharge_at = nowIso;
      if (parsed.recharged_airtime_ngn) subPatch.last_external_recharge_ngn = parsed.recharged_airtime_ngn;
    }
    if (parsed.usage_warning_pct) {
      subPatch.last_data_alert_pct = parsed.usage_warning_pct;
    }

    await supabase.from("gateway_sim_subscriptions").upsert(subPatch, { onConflict: "device_id" });

    await supabase
      .from("gateway_devices")
      .update({
        airtime_balance_ngn: nextAirtime,
        data_balance_mb: nextData,
        data_expiry_at: nextExpiry,
        updated_at: nowIso,
      })
      .eq("device_id", deviceId);

    // Sync exact parsed balance down to hardware node so Local UI reflects external recharges too!
    if (syncHardwareCallback) {
      await syncHardwareCallback(deviceId, nextAirtime, nextData, nextExpiry || "").catch(() => {});
    }

    // Check low-balance threshold & rate-limit alerts (max once per 6 hours)
    const lowAirtimeThr = Number(existing?.low_airtime_threshold_ngn ?? 200);
    const lowDataThr = Number(existing?.low_data_threshold_mb ?? 250);
    const isLowAirtime = (parsed.airtime_ngn !== undefined || parsed.recharged_airtime_ngn !== undefined) && nextAirtime < lowAirtimeThr;
    const isLowData = (parsed.data_mb !== undefined || parsed.depleted) && nextData < lowDataThr;

    if (isLowAirtime || isLowData || (parsed.usage_warning_pct && parsed.usage_warning_pct >= 80)) {
      const lastAlertMs = existing?.last_low_alert_at ? new Date(existing.last_low_alert_at).getTime() : 0;
      if (Date.now() - lastAlertMs > 6 * 3600 * 1000) {
        await supabase.from("gateway_sim_subscriptions").update({ last_low_alert_at: nowIso }).eq("device_id", deviceId);

        const alertMsg = `Gateway ${deviceId} SIM alert: Airtime NGN ${nextAirtime.toFixed(
          2
        )} (min NGN ${lowAirtimeThr}), Data ${nextData.toFixed(0)} MB (min ${lowDataThr} MB)${
          parsed.usage_warning_pct ? ` [Carrier ${parsed.usage_warning_pct}% data alert]` : ""
        }.`;
        logger?.warn?.(`[GatewayVending] ${alertMsg}`);
        if (notifyCallback) {
          await notifyCallback(`Low SIM Balance Alert — ${deviceId}`, alertMsg, deviceId).catch(() => {});
        }

        if (existing?.auto_topup_enabled && existing?.msisdn) {
          if (isLowAirtime) {
            await this.vendTopup(
              supabase,
              {
                device_id: deviceId,
                msisdn: existing.msisdn,
                carrier: existing.carrier || "MTN Nigeria",
                topup_type: "airtime",
                amount_ngn: Number(existing.auto_topup_amount_ngn || 500),
                provider: (existing.vending_provider || "flutterwave") as any,
                triggered_by: "auto_low_airtime",
                try_failover: true,
              },
              logger
            ).catch((e) => logger?.warn?.(`[GatewayVending] Auto-topup error: ${e.message}`));
          } else if (isLowData && existing.auto_data_biller_code && existing.auto_data_item_code) {
            await this.vendTopup(
              supabase,
              {
                device_id: deviceId,
                msisdn: existing.msisdn,
                carrier: existing.carrier || "MTN Nigeria",
                topup_type: "data_bundle",
                amount_ngn: Number(existing.auto_topup_amount_ngn || 1000),
                biller_code: existing.auto_data_biller_code,
                item_code: existing.auto_data_item_code,
                provider: (existing.vending_provider || "flutterwave") as any,
                triggered_by: "auto_low_data",
                try_failover: true,
              },
              logger
            ).catch((e) => logger?.warn?.(`[GatewayVending] Auto-data-topup error: ${e.message}`));
          }
        }
      }
    }

    return parsed;
  }

  /**
   * Resolves Flutterwave Secret Key (DB API Hub override takes precedence over EC2 FW_KEY env).
   */
  static resolveFlutterwaveKey(aiCfg?: any): { key: string; source: "db" | "env" | "none"; mode: "live" | "sandbox" | "unconfigured" } {
    const dbKey = String(aiCfg?.flutterwave_secret_key || "").trim();
    const envKey = String(process.env.FW_KEY || process.env.FLUTTERWAVE_SECRET_KEY || "").trim();
    const key = dbKey || envKey;
    const source: "db" | "env" | "none" = dbKey ? "db" : envKey ? "env" : "none";
    const mode = !key ? "unconfigured" : key.startsWith("FLWSECK_TEST") ? "sandbox" : "live";
    return { key, source, mode };
  }

  /**
   * Live provider connection test + real wallet balance check for Flutterwave, VTPass, or Reloadly.
   */
  static async testVendingProvider(
    supabase: SupabaseClient,
    provider: "flutterwave" | "vtpass" | "reloadly"
  ): Promise<ProviderTestResult> {
    const t0 = Date.now();
    const { data: aiCfg } = await supabase.from("gateway_ai_config").select("*").eq("id", "default").maybeSingle();

    try {
      if (provider === "flutterwave") {
        const fw = this.resolveFlutterwaveKey(aiCfg);
        if (!fw.key) {
          return {
            ok: false,
            provider,
            mode: "unconfigured",
            configured: false,
            source: "none",
            latency_ms: Date.now() - t0,
            message: "No Flutterwave Secret Key configured (set in API Hub or FW_KEY env).",
          };
        }
        const resp = await fetch("https://api.flutterwave.com/v3/balances/NGN", {
          headers: { Authorization: `Bearer ${fw.key}` },
        });
        const j: any = await resp.json().catch(() => ({}));
        const latency_ms = Date.now() - t0;
        if (resp.ok && j?.status === "success") {
          return {
            ok: true,
            provider,
            mode: fw.mode,
            configured: true,
            source: fw.source,
            balance: Number(j.data?.available_balance ?? 0),
            currency: String(j.data?.currency || "NGN"),
            latency_ms,
            message: `Connected (${fw.mode}) · Available ₦${Number(j.data?.available_balance ?? 0).toLocaleString()}`,
            details: { ledger_balance: j.data?.ledger_balance, ec2_whitelist_ip: "107.22.112.205" },
          };
        }
        return {
          ok: false,
          provider,
          mode: fw.mode,
          configured: true,
          source: fw.source,
          latency_ms,
          message: j?.message || `Flutterwave HTTP ${resp.status}`,
          details: { ec2_whitelist_ip: "107.22.112.205" },
        };
      }

      if (provider === "vtpass") {
        const apiKey = String(aiCfg?.vtpass_api_key || process.env.VTPASS_API_KEY || "").trim();
        const pubKey = String(aiCfg?.vtpass_public_key || process.env.VTPASS_PUBLIC_KEY || "").trim();
        const secKey = String(aiCfg?.vtpass_secret_key || process.env.VTPASS_SECRET_KEY || "").trim();
        const isSandbox = Boolean(aiCfg?.vtpass_sandbox_mode);
        const mode = isSandbox ? "sandbox" : "live";
        if (!apiKey || (!pubKey && !secKey)) {
          return {
            ok: false,
            provider,
            mode: "unconfigured",
            configured: false,
            source: "none",
            latency_ms: Date.now() - t0,
            message: "Enter VTPass API Key + Public/Secret Key in API Hub to activate.",
          };
        }
        const base = isSandbox ? "https://sandbox.vtpass.com" : "https://vtpass.com";
        const resp = await fetch(`${base}/api/balance`, {
          headers: { "api-key": apiKey, "public-key": pubKey || secKey },
        });
        const j: any = await resp.json().catch(() => ({}));
        const latency_ms = Date.now() - t0;
        if (resp.ok && j?.code === 1) {
          const bal = Number(j?.contents?.balance ?? 0);
          return {
            ok: true,
            provider,
            mode,
            configured: true,
            source: aiCfg?.vtpass_api_key ? "db" : "env",
            balance: bal,
            currency: "NGN",
            latency_ms,
            message: `Connected (${mode}) · Wallet ₦${bal.toLocaleString()}`,
          };
        }
        return {
          ok: false,
          provider,
          mode,
          configured: true,
          source: aiCfg?.vtpass_api_key ? "db" : "env",
          latency_ms,
          message: j?.response_description || j?.message || `VTPass HTTP ${resp.status}`,
        };
      }

      if (provider === "reloadly") {
        const clientId = String(aiCfg?.reloadly_client_id || process.env.RELOADLY_CLIENT_ID || "").trim();
        const clientSecret = String(aiCfg?.reloadly_client_secret || process.env.RELOADLY_CLIENT_SECRET || "").trim();
        const isSandbox = Boolean(aiCfg?.reloadly_sandbox_mode);
        const mode = isSandbox ? "sandbox" : "live";
        if (!clientId || !clientSecret) {
          return {
            ok: false,
            provider,
            mode: "unconfigured",
            configured: false,
            source: "none",
            latency_ms: Date.now() - t0,
            message: "Enter Reloadly Client ID & Client Secret in API Hub to activate.",
          };
        }
        const audience = isSandbox ? "https://topups-sandbox.reloadly.com" : "https://topups.reloadly.com";
        const tokRes = await fetch("https://auth.reloadly.com/oauth/token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials", audience }),
        });
        const tokJson: any = await tokRes.json().catch(() => ({}));
        if (!tokRes.ok || !tokJson?.access_token) {
          return {
            ok: false,
            provider,
            mode,
            configured: true,
            source: aiCfg?.reloadly_client_id ? "db" : "env",
            latency_ms: Date.now() - t0,
            message: tokJson?.message || `Reloadly OAuth HTTP ${tokRes.status}`,
          };
        }
        const balRes = await fetch(`${audience}/accounts/balance`, {
          headers: { Authorization: `Bearer ${tokJson.access_token}`, Accept: "application/com.reloadly.topups-v1+json" },
        });
        const balJson: any = await balRes.json().catch(() => ({}));
        const latency_ms = Date.now() - t0;
        if (balRes.ok) {
          return {
            ok: true,
            provider,
            mode,
            configured: true,
            source: aiCfg?.reloadly_client_id ? "db" : "env",
            balance: Number(balJson.balance ?? 0),
            currency: String(balJson.currencyCode || "USD"),
            latency_ms,
            message: `Connected (${mode}) · Balance ${balJson.currencyCode || "USD"} ${Number(balJson.balance ?? 0).toLocaleString()}`,
          };
        }
        return {
          ok: false,
          provider,
          mode,
          configured: true,
          latency_ms,
          message: balJson?.message || `Reloadly Balance HTTP ${balRes.status}`,
        };
      }
    } catch (err: any) {
      return {
        ok: false,
        provider,
        mode: "error",
        configured: true,
        latency_ms: Date.now() - t0,
        message: err?.message || "Connection test failed",
      };
    }

    return { ok: false, provider, mode: "unknown", configured: false, latency_ms: Date.now() - t0, message: "Unknown provider" };
  }

  /**
   * Lists live Nigerian data bundle plans from Flutterwave v3 Bill Categories
   * (with curated MTN/Airtel/Glo/9mobile fallback catalog when offline/unconfigured).
   */
  static async listNigerianDataPlans(carrier: string = "MTN", supabase?: SupabaseClient): Promise<{
    source: string;
    plans: Array<{ biller_code: string; item_code: string; name: string; amount_ngn: number; validity: string; carrier: string }>;
  }> {
    let aiCfg: any = null;
    if (supabase) {
      const { data } = await supabase.from("gateway_ai_config").select("flutterwave_secret_key").eq("id", "default").maybeSingle();
      aiCfg = data;
    }
    const fw = this.resolveFlutterwaveKey(aiCfg);
    const carrierUpper = (carrier || "MTN").toUpperCase();

    if (fw.key) {
      try {
        const resp = await fetch("https://api.flutterwave.com/v3/bill-categories?data_bundle=1&country=NG", {
          headers: { Authorization: `Bearer ${fw.key}` },
        });
        if (resp.ok) {
          const json: any = await resp.json();
          if (json?.status === "success" && Array.isArray(json.data) && json.data.length > 0) {
            const filtered = json.data
              .filter((p: any) => !carrierUpper || String(p.biller_name || p.name || "").toUpperCase().includes(carrierUpper.split(" ")[0]))
              .slice(0, 25)
              .map((p: any) => ({
                biller_code: String(p.biller_code || ""),
                item_code: String(p.item_code || ""),
                name: String(p.biller_name || p.name || "Data Bundle"),
                amount_ngn: Number(p.amount || 0),
                validity: String(p.short_name || "30 days"),
                carrier: carrierUpper.split(" ")[0],
              }));
            if (filtered.length > 0) {
              return { source: fw.mode === "sandbox" ? "flutterwave_sandbox" : "flutterwave_live", plans: filtered };
            }
          }
        }
      } catch (_) {}
    }

    return {
      source: "curated_ng_catalog",
      plans: [
        { biller_code: "BIL108", item_code: "MD104", name: "MTN 1GB 30-Day Data Plan", amount_ngn: 500, validity: "30 days", carrier: "MTN" },
        { biller_code: "BIL108", item_code: "MD105", name: "MTN 2GB 30-Day Data Plan", amount_ngn: 1200, validity: "30 days", carrier: "MTN" },
        { biller_code: "BIL108", item_code: "MD106", name: "MTN 6GB Monthly Plan", amount_ngn: 2500, validity: "30 days", carrier: "MTN" },
        { biller_code: "BIL110", item_code: "MD131", name: "Airtel 1.5GB 30-Day Plan", amount_ngn: 1000, validity: "30 days", carrier: "AIRTEL" },
        { biller_code: "BIL109", item_code: "MD120", name: "Glo 2.9GB 30-Day Plan", amount_ngn: 1000, validity: "30 days", carrier: "GLO" },
        { biller_code: "BIL111", item_code: "MD140", name: "9mobile 1.5GB 30-Day Plan", amount_ngn: 1000, validity: "30 days", carrier: "9MOBILE" },
      ],
    };
  }

  private static async executeSingleProviderVend(
    provider: string,
    req: SimTopupRequest,
    msisdn: string,
    localPhone: string,
    reference: string,
    aiCfg: any
  ): Promise<{ status: "completed" | "failed" | "sandbox_simulated"; providerRef: string; respPayload: any; errMsg: string | null }> {
    if (provider === "flutterwave") {
      const fw = this.resolveFlutterwaveKey(aiCfg);
      if (!fw.key) throw new Error("Flutterwave Secret Key is not configured.");
      const fwBody = {
        country: "NG",
        customer: msisdn,
        amount: Math.round(req.amount_ngn),
        recurrence: "ONCE",
        type: req.topup_type === "airtime" ? "AIRTIME" : req.plan_name || "MTN 1GB",
        biller_name: req.topup_type === "airtime" ? "AIRTIME" : req.plan_name,
        reference,
      };
      const fwRes = await fetch("https://api.flutterwave.com/v3/bills", {
        method: "POST",
        headers: { Authorization: `Bearer ${fw.key}`, "Content-Type": "application/json" },
        body: JSON.stringify(fwBody),
      });
      const respPayload: any = await fwRes.json().catch(() => ({ http_status: fwRes.status }));
      if (fwRes.ok && respPayload?.status === "success") {
        return {
          status: fw.mode === "sandbox" ? "sandbox_simulated" : "completed",
          providerRef: respPayload?.data?.flw_ref || respPayload?.data?.tx_ref || reference,
          respPayload,
          errMsg: null,
        };
      }
      return { status: "failed", providerRef: reference, respPayload, errMsg: respPayload?.message || `Flutterwave HTTP ${fwRes.status}` };
    }

    if (provider === "vtpass") {
      const apiKey = String(aiCfg?.vtpass_api_key || process.env.VTPASS_API_KEY || "").trim();
      const secretKey = String(aiCfg?.vtpass_secret_key || process.env.VTPASS_SECRET_KEY || "").trim();
      if (!apiKey || !secretKey) throw new Error("VTPass API Key & Secret Key are not configured.");
      const isSandbox = Boolean(aiCfg?.vtpass_sandbox_mode);
      const base = isSandbox ? "https://sandbox.vtpass.com" : "https://vtpass.com";
      const carrierKey = (req.carrier || "mtn").toLowerCase().split(" ")[0];
      const serviceID = req.topup_type === "airtime" ? carrierKey : `${carrierKey}-data`;
      const vtRes = await fetch(`${base}/api/pay`, {
        method: "POST",
        headers: { "api-key": apiKey, "secret-key": secretKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          request_id: reference,
          serviceID,
          amount: Math.round(req.amount_ngn),
          phone: localPhone,
          billersCode: localPhone,
          variation_code: req.item_code || undefined,
        }),
      });
      const respPayload: any = await vtRes.json().catch(() => ({ http_status: vtRes.status }));
      if (vtRes.ok && respPayload?.code === "000") {
        return {
          status: isSandbox ? "sandbox_simulated" : "completed",
          providerRef: respPayload?.content?.transactions?.transactionId || reference,
          respPayload,
          errMsg: null,
        };
      }
      return { status: "failed", providerRef: reference, respPayload, errMsg: respPayload?.response_description || `VTPass HTTP ${vtRes.status}` };
    }

    if (provider === "reloadly") {
      const clientId = String(aiCfg?.reloadly_client_id || process.env.RELOADLY_CLIENT_ID || "").trim();
      const clientSecret = String(aiCfg?.reloadly_client_secret || process.env.RELOADLY_CLIENT_SECRET || "").trim();
      if (!clientId || !clientSecret) throw new Error("Reloadly Client ID & Client Secret are not configured.");
      const isSandbox = Boolean(aiCfg?.reloadly_sandbox_mode);
      const audience = isSandbox ? "https://topups-sandbox.reloadly.com" : "https://topups.reloadly.com";
      const tokRes = await fetch("https://auth.reloadly.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials", audience }),
      });
      const tokJson: any = await tokRes.json().catch(() => ({}));
      if (!tokRes.ok || !tokJson?.access_token) throw new Error(tokJson?.message || "Reloadly OAuth failed");
      const carrierKey = (req.carrier || "MTN").toUpperCase().split(" ")[0];
      const operatorId = RELOADLY_NG_OPERATORS[carrierKey] || 341;
      const topRes = await fetch(`${audience}/topups`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokJson.access_token}`,
          Accept: "application/com.reloadly.topups-v1+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operatorId,
          amount: Math.round(req.amount_ngn),
          useLocalAmount: true,
          customIdentifier: reference,
          recipientPhone: { countryCode: "NG", number: msisdn.replace("+", "") },
        }),
      });
      const respPayload: any = await topRes.json().catch(() => ({ http_status: topRes.status }));
      if (topRes.ok && respPayload?.transactionId) {
        return {
          status: isSandbox ? "sandbox_simulated" : "completed",
          providerRef: String(respPayload.transactionId),
          respPayload,
          errMsg: null,
        };
      }
      return { status: "failed", providerRef: reference, respPayload, errMsg: respPayload?.message || `Reloadly HTTP ${topRes.status}` };
    }

    if (provider === "manual" || provider === "external_manual") {
      return {
        status: "completed",
        providerRef: reference,
        respPayload: { manual_ledger_entry: true, notes: req.notes || "Manual / external recharge logged by admin" },
        errMsg: null,
      };
    }

    throw new Error(`Unsupported vending provider '${provider}'`);
  }

  /**
   * Executes Airtime or Data Bundle vending with optional multi-provider auto-failover
   * (Flutterwave -> VTPass -> Reloadly) and records every attempt in gateway_topup_logs.
   */
  static async vendTopup(
    supabase: SupabaseClient,
    req: SimTopupRequest,
    logger: any
  ): Promise<{ success: boolean; log: any; error?: string; provider_used?: string; failover_attempts?: string[] }> {
    const reference = `afgw-${req.topup_type}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const msisdn = normalizeNgPhoneForVending(req.msisdn);
    const localPhone = toLocalNgPhone(msisdn);

    const { data: aiCfg } = await supabase.from("gateway_ai_config").select("*").eq("id", "default").maybeSingle();
    const primaryProvider = req.provider || aiCfg?.vending_provider || "flutterwave";

    const chain: string[] = [primaryProvider];
    if (req.try_failover && primaryProvider !== "manual" && primaryProvider !== "external_manual") {
      const configuredOrder: string[] = Array.isArray(aiCfg?.vending_failover_order)
        ? aiCfg.vending_failover_order
        : ["flutterwave", "vtpass", "reloadly"];
      for (const p of configuredOrder) {
        if (!chain.includes(p)) chain.push(p);
      }
    }

    let finalProvider = primaryProvider;
    let status: "completed" | "failed" | "sandbox_simulated" = "failed";
    let providerRef = reference;
    let respPayload: any = {};
    let errMsg: string | null = null;
    const failoverAttempts: string[] = [];

    for (const prov of chain) {
      finalProvider = prov;
      try {
        const res = await this.executeSingleProviderVend(prov, req, msisdn, localPhone, reference, aiCfg);
        status = res.status;
        providerRef = res.providerRef;
        respPayload = res.respPayload;
        errMsg = res.errMsg;
        if (status === "completed" || status === "sandbox_simulated") break;
        failoverAttempts.push(`${prov}: ${errMsg || "failed"}`);
      } catch (e: any) {
        errMsg = e?.message || "Vending request failed";
        failoverAttempts.push(`${prov}: ${errMsg}`);
        logger?.warn?.(`[GatewayVending] ${prov} error: ${errMsg}`);
      }
    }

    const { data: inserted } = await supabase
      .from("gateway_topup_logs")
      .insert({
        device_id: req.device_id,
        msisdn,
        carrier: req.carrier || "MTN Nigeria",
        topup_type: req.topup_type,
        amount_ngn: req.amount_ngn,
        biller_code: req.biller_code || null,
        item_code: req.item_code || null,
        plan_name: req.plan_name || (req.data_mb ? `${req.data_mb} MB` : null),
        provider: finalProvider,
        provider_ref: providerRef,
        status,
        triggered_by: req.triggered_by || "admin_manual",
        error_message: errMsg,
        response_payload: { ...respPayload, failover_attempts: failoverAttempts.length > 0 ? failoverAttempts : undefined },
      })
      .select()
      .maybeSingle();

    // Update tracked SIM subscription balances on completed recharge (internal or external manual)
    if (status === "completed") {
      const { data: sub } = await supabase
        .from("gateway_sim_subscriptions")
        .select("airtime_balance_ngn, data_balance_mb")
        .eq("device_id", req.device_id)
        .maybeSingle();
      const nowIso = new Date().toISOString();
      const patch: Record<string, any> = {
        device_id: req.device_id,
        msisdn,
        carrier: req.carrier || "MTN Nigeria",
        updated_at: nowIso,
      };
      if (req.topup_type === "airtime") {
        patch.airtime_balance_ngn = Math.round((Number(sub?.airtime_balance_ngn || 0) + Number(req.amount_ngn)) * 100) / 100;
        if (finalProvider === "external_manual" || finalProvider === "manual") {
          patch.last_external_recharge_at = nowIso;
          patch.last_external_recharge_ngn = Number(req.amount_ngn);
        }
      } else if (req.topup_type === "data_bundle" && req.data_mb && req.data_mb > 0) {
        patch.data_balance_mb = Math.round((Number(sub?.data_balance_mb || 0) + Number(req.data_mb)) * 100) / 100;
        if (req.plan_name) patch.active_plan_name = req.plan_name;
        if (finalProvider === "external_manual" || finalProvider === "manual") {
          patch.last_external_recharge_at = nowIso;
        }
      }
      await supabase.from("gateway_sim_subscriptions").upsert(patch, { onConflict: "device_id" });
      await supabase
        .from("gateway_devices")
        .update({
          ...(patch.airtime_balance_ngn !== undefined ? { airtime_balance_ngn: patch.airtime_balance_ngn } : {}),
          ...(patch.data_balance_mb !== undefined ? { data_balance_mb: patch.data_balance_mb } : {}),
          updated_at: nowIso,
        })
        .eq("device_id", req.device_id);
    }

    return {
      success: status === "completed" || status === "sandbox_simulated",
      log: inserted || { status, provider_ref: providerRef, error_message: errMsg },
      error: errMsg || undefined,
      provider_used: finalProvider,
      failover_attempts: failoverAttempts.length > 0 ? failoverAttempts : undefined,
    };
  }
}

export default GatewayAirtimeVendingService;
