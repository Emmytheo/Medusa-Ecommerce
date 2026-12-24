import { TransactionBaseService } from "@medusajs/medusa";
import { SupabaseClient } from "@supabase/supabase-js";
import crypto from "crypto";

export interface SimTopupRequest {
  device_id: string;
  msisdn: string;
  carrier?: string;
  topup_type: "airtime" | "data_bundle";
  amount_ngn: number;
  biller_code?: string;
  item_code?: string;
  plan_name?: string;
  provider?: "flutterwave" | "vtpass" | "reloadly" | "manual";
  triggered_by?: string;
}

export interface ParsedCarrierBalance {
  matched: boolean;
  airtime_ngn?: number;
  data_mb?: number;
  data_expiry?: string;
  carrier?: string;
}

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

export class GatewayAirtimeVendingService extends TransactionBaseService {
  constructor(container?: any) {
    super(container || {});
  }

  /**
   * Parses Nigerian carrier SMS (MTN, Airtel, Glo, 9mobile) for airtime balance,
   * recharge confirmations, and data bundle MB/GB + expiry dates.
   */
  static parseCarrierSms(sender: string, body: string): ParsedCarrierBalance {
    const s = (sender || "").toLowerCase();
    const b = body || "";
    const low = b.toLowerCase();

    const isCarrier =
      s.includes("mtn") ||
      s.includes("airtel") ||
      s.includes("glo") ||
      s.includes("9mobile") ||
      ["323", "312", "131", "127", "228", "556", "310"].includes(s.trim());

    if (!isCarrier) return { matched: false };

    const out: ParsedCarrierBalance = { matched: false };
    if (s.includes("mtn") || s === "323" || s === "312") out.carrier = "MTN Nigeria";
    else if (s.includes("airtel")) out.carrier = "Airtel Nigeria";
    else if (s.includes("glo")) out.carrier = "Glo Nigeria";
    else if (s.includes("9mobile")) out.carrier = "9mobile Nigeria";

    // 1. Airtime balance regex: "New balance: N 100.10", "Main Bal: NGN 520.00", "balance is N250"
    const balMatch = b.match(/(?:new\s+balance|main\s+bal(?:ance)?|airtime\s+bal(?:ance)?|balance(?:\s+is)?)\s*[:=]?\s*(?:NGN|N|₦)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i);
    if (balMatch && balMatch[1]) {
      const val = parseFloat(balMatch[1].replace(/,/g, ""));
      if (!Number.isNaN(val)) {
        out.airtime_ngn = val;
        out.matched = true;
      }
    }

    // 2. Data bundle regex: "don't have any active data bundle", "1.5GB", "500 MB", "2048MB"
    if (/don['’]t have any active data|no active data|0\s*mb/i.test(low)) {
      out.data_mb = 0;
      out.matched = true;
    } else {
      const gbMatch = b.match(/([0-9]+(?:\.[0-9]+)?)\s*GB/i);
      const mbMatch = b.match(/([0-9]+(?:\.[0-9]+)?)\s*MB/i);
      if (gbMatch && gbMatch[1]) {
        const val = parseFloat(gbMatch[1]);
        if (!Number.isNaN(val)) {
          out.data_mb = Math.round(val * 1024 * 100) / 100;
          out.matched = true;
        }
      } else if (mbMatch && mbMatch[1]) {
        const val = parseFloat(mbMatch[1]);
        if (!Number.isNaN(val)) {
          out.data_mb = Math.round(val * 100) / 100;
          out.matched = true;
        }
      }
    }

    // 3. Optional expiry date extraction
    const expMatch = b.match(/(?:expir(?:es|y|ing)\s*(?:on)?|valid\s*(?:till|until))\s*[:=]?\s*([0-9]{2,4}[\/-][0-9]{2}[\/-][0-9]{2,4})/i);
    if (expMatch && expMatch[1]) {
      const parsedDate = new Date(expMatch[1]);
      if (!Number.isNaN(parsedDate.getTime())) {
        out.data_expiry = parsedDate.toISOString();
      }
    }

    return out;
  }

  /**
   * Ingests a carrier SMS into gateway_sim_subscriptions + gateway_devices,
   * checks low-balance thresholds, and triggers alert / optional auto-topup.
   */
  static async ingestCarrierBalanceSms(
    supabase: SupabaseClient,
    deviceId: string,
    sender: string,
    body: string,
    logger: any,
    notifyCallback?: (subject: string, text: string, deviceId: string) => Promise<void>
  ): Promise<ParsedCarrierBalance> {
    const parsed = this.parseCarrierSms(sender, body);
    if (!parsed.matched) return parsed;

    const nowIso = new Date().toISOString();
    const { data: existing } = await supabase
      .from("gateway_sim_subscriptions")
      .select("*")
      .eq("device_id", deviceId)
      .maybeSingle();

    const nextAirtime =
      parsed.airtime_ngn !== undefined ? parsed.airtime_ngn : existing?.airtime_balance_ngn ?? 0;
    const nextData =
      parsed.data_mb !== undefined ? parsed.data_mb : existing?.data_balance_mb ?? 0;
    const nextExpiry = parsed.data_expiry || existing?.data_expiry_at || null;

    await supabase.from("gateway_sim_subscriptions").upsert(
      {
        device_id: deviceId,
        carrier: parsed.carrier || existing?.carrier || "MTN Nigeria",
        msisdn: existing?.msisdn || null,
        airtime_balance_ngn: nextAirtime,
        data_balance_mb: nextData,
        data_expiry_at: nextExpiry,
        last_checked_at: nowIso,
        raw_carrier_sms: body.slice(0, 600),
        updated_at: nowIso,
      },
      { onConflict: "device_id" }
    );

    await supabase
      .from("gateway_devices")
      .update({
        airtime_balance_ngn: nextAirtime,
        data_balance_mb: nextData,
        data_expiry_at: nextExpiry,
        updated_at: nowIso,
      })
      .eq("device_id", deviceId);

    // Check low-balance threshold & rate-limit alerts (max once per 6 hours)
    const lowAirtimeThr = Number(existing?.low_airtime_threshold_ngn ?? 200);
    const lowDataThr = Number(existing?.low_data_threshold_mb ?? 250);
    const isLowAirtime = parsed.airtime_ngn !== undefined && nextAirtime < lowAirtimeThr;
    const isLowData = parsed.data_mb !== undefined && nextData < lowDataThr;

    if (isLowAirtime || isLowData) {
      const lastAlertMs = existing?.last_low_alert_at
        ? new Date(existing.last_low_alert_at).getTime()
        : 0;
      if (Date.now() - lastAlertMs > 6 * 3600 * 1000) {
        await supabase
          .from("gateway_sim_subscriptions")
          .update({ last_low_alert_at: nowIso })
          .eq("device_id", deviceId);

        const alertMsg = `Gateway ${deviceId} SIM subscription low: Airtime NGN ${nextAirtime.toFixed(
          2
        )} (threshold NGN ${lowAirtimeThr}), Data ${nextData.toFixed(0)} MB (threshold ${lowDataThr} MB).`;
        logger?.warn?.(`[GatewayVending] ${alertMsg}`);
        if (notifyCallback) {
          await notifyCallback(`Low SIM Balance Alert — ${deviceId}`, alertMsg, deviceId).catch(() => {});
        }

        // Auto-topup if explicitly enabled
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
   * Lists live Nigerian data bundle plans from Flutterwave v3 Bill Categories
   * (with clean curated MTN/Airtel/Glo/9mobile fallback catalog when using test/offline keys).
   */
  static async listNigerianDataPlans(carrier: string = "MTN"): Promise<{
    source: string;
    plans: Array<{ biller_code: string; item_code: string; name: string; amount_ngn: number; validity: string; carrier: string }>;
  }> {
    const fwKey = process.env.FW_KEY || process.env.FLUTTERWAVE_SECRET_KEY || "";
    const carrierUpper = (carrier || "MTN").toUpperCase();

    if (fwKey) {
      try {
        const resp = await fetch(
          "https://api.flutterwave.com/v3/bill-categories?data_bundle=1&country=NG",
          { headers: { Authorization: `Bearer ${fwKey}` } }
        );
        if (resp.ok) {
          const json: any = await resp.json();
          if (json?.status === "success" && Array.isArray(json.data) && json.data.length > 0) {
            const filtered = json.data
              .filter((p: any) =>
                !carrierUpper ||
                String(p.biller_name || p.name || "").toUpperCase().includes(carrierUpper.split(" ")[0])
              )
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
              return { source: fwKey.startsWith("FLWSECK_TEST") ? "flutterwave_sandbox" : "flutterwave_live", plans: filtered };
            }
          }
        }
      } catch (_) {}
    }

    // Curated standard Nigerian carrier data bundle catalog (works with Flutterwave / VTPass)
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

  /**
   * Executes Airtime or Data Bundle vending via Flutterwave v3 Bills API, VTPass, or Reloadly,
   * and records every attempt in public.gateway_topup_logs.
   */
  static async vendTopup(
    supabase: SupabaseClient,
    req: SimTopupRequest,
    logger: any
  ): Promise<{ success: boolean; log: any; error?: string }> {
    const reference = `afgw-${req.topup_type}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const msisdn = normalizeNgPhoneForVending(req.msisdn);
    const localPhone = toLocalNgPhone(msisdn);

    // Load runtime vending config
    const { data: aiCfg } = await supabase
      .from("gateway_ai_config")
      .select("*")
      .eq("id", "default")
      .maybeSingle();

    const provider = req.provider || aiCfg?.vending_provider || "flutterwave";
    let status: "completed" | "failed" | "sandbox_simulated" = "failed";
    let providerRef = reference;
    let respPayload: any = {};
    let errMsg: string | null = null;

    try {
      if (provider === "flutterwave") {
        const fwKey = process.env.FW_KEY || process.env.FLUTTERWAVE_SECRET_KEY || "";
        if (!fwKey) {
          throw new Error("FW_KEY (Flutterwave Secret Key) is not configured on backend.");
        }
        const isTestKey = fwKey.startsWith("FLWSECK_TEST");
        const fwBody = {
          country: "NG",
          customer: msisdn,
          amount: Math.round(req.amount_ngn),
          recurrence: "ONCE",
          type: req.topup_type === "airtime" ? "AIRTIME" : (req.plan_name || "MTN 1GB"),
          biller_name: req.topup_type === "airtime" ? "AIRTIME" : req.plan_name,
          reference,
        };

        const fwRes = await fetch("https://api.flutterwave.com/v3/bills", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${fwKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(fwBody),
        });
        respPayload = await fwRes.json().catch(() => ({ http_status: fwRes.status }));

        if (fwRes.ok && respPayload?.status === "success") {
          status = isTestKey ? "sandbox_simulated" : "completed";
          providerRef = respPayload?.data?.flw_ref || respPayload?.data?.tx_ref || reference;
        } else {
          errMsg = respPayload?.message || `Flutterwave HTTP ${fwRes.status}`;
        }
      } else if (provider === "vtpass") {
        const apiKey = aiCfg?.vtpass_api_key || process.env.VTPASS_API_KEY || "";
        const secretKey = aiCfg?.vtpass_secret_key || process.env.VTPASS_SECRET_KEY || "";
        if (!apiKey || !secretKey) {
          throw new Error("VTPass API Key & Secret Key are not configured in AI & Vending Settings.");
        }
        const carrierKey = (req.carrier || "mtn").toLowerCase().split(" ")[0];
        const serviceID = req.topup_type === "airtime" ? carrierKey : `${carrierKey}-data`;
        const vtRes = await fetch("https://vtpass.com/api/pay", {
          method: "POST",
          headers: {
            "api-key": apiKey,
            "secret-key": secretKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            request_id: reference,
            serviceID,
            amount: Math.round(req.amount_ngn),
            phone: localPhone,
            billersCode: localPhone,
            variation_code: req.item_code || undefined,
          }),
        });
        respPayload = await vtRes.json().catch(() => ({ http_status: vtRes.status }));
        if (vtRes.ok && respPayload?.code === "000") {
          status = "completed";
          providerRef = respPayload?.content?.transactions?.transactionId || reference;
        } else {
          errMsg = respPayload?.response_description || `VTPass HTTP ${vtRes.status}`;
        }
      } else if (provider === "manual") {
        status = "completed";
        respPayload = { manual_ledger_entry: true, note: "Recorded manual recharge / voucher top-up" };
      } else {
        throw new Error(`Unsupported vending provider '${provider}'`);
      }
    } catch (e: any) {
      errMsg = e?.message || "Vending request failed";
      logger?.warn?.(`[GatewayVending] ${provider} vend error: ${errMsg}`);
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
        plan_name: req.plan_name || null,
        provider,
        provider_ref: providerRef,
        status,
        triggered_by: req.triggered_by || "admin_manual",
        error_message: errMsg,
        response_payload: respPayload,
      })
      .select()
      .maybeSingle();

    // Update optimistic tracked balance on success/manual
    if (status === "completed" && req.topup_type === "airtime") {
      const { data: sub } = await supabase
        .from("gateway_sim_subscriptions")
        .select("airtime_balance_ngn")
        .eq("device_id", req.device_id)
        .maybeSingle();
      const updatedBal = Number(sub?.airtime_balance_ngn || 0) + Number(req.amount_ngn);
      await supabase
        .from("gateway_sim_subscriptions")
        .upsert(
          {
            device_id: req.device_id,
            msisdn,
            carrier: req.carrier || "MTN Nigeria",
            airtime_balance_ngn: updatedBal,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "device_id" }
        );
    }

    return {
      success: status === "completed" || status === "sandbox_simulated",
      log: inserted || { status, provider_ref: providerRef, error_message: errMsg },
      error: errMsg || undefined,
    };
  }
}

export default GatewayAirtimeVendingService;
