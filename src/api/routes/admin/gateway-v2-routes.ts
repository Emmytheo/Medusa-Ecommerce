import { Router } from "express";
import { MedusaContainer, MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import { Client } from "pg";
import { createClient } from "@supabase/supabase-js";
import DeviceGatewayService from "../../../services/device-gateway-service";
import { GatewayAirtimeVendingService } from "../../../services/gateway-airtime-vending-service";
import { GatewayAiIntentService } from "../../../services/gateway-ai-intent-service";

function normalizeE164(raw: string): string {
  const s = (raw || "").trim();
  const digits = s.replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 11 && digits.startsWith("0")) return "+234" + digits.slice(1);
  if (digits.startsWith("234") && digits.length >= 13) return "+" + digits;
  return s.startsWith("+") ? "+" + digits : "+" + digits;
}

async function queryAudiencePhones(
  audienceType: string,
  roleFilter?: string,
  manualRecipients?: Array<{ phone: string; name?: string; store?: string }>
): Promise<Array<{ phone: string; name: string; store?: string; role: string }>> {
  if (audienceType === "manual" && Array.isArray(manualRecipients)) {
    const out: Array<{ phone: string; name: string; store?: string; role: string }> = [];
    const seen = new Set<string>();
    for (const r of manualRecipients) {
      const p = normalizeE164(r.phone || "");
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push({ phone: p, name: r.name || "Recipient", store: r.store, role: "manual" });
      }
    }
    return out;
  }

  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return [];

  const client = new Client({
    connectionString: dbUrl,
    ssl: dbUrl.includes("localhost") ? false : { rejectUnauthorized: false },
  });
  const results: Array<{ phone: string; name: string; store?: string; role: string }> = [];
  const seen = new Set<string>();

  const pushUnique = (phone: string, name: string, role: string, store?: string) => {
    const p = normalizeE164(phone);
    if (p && p.replace(/\D/g, "").length >= 10 && !seen.has(p)) {
      seen.add(p);
      results.push({ phone: p, name: name || "Valued User", role, store });
    }
  };

  try {
    await client.connect();

    if (audienceType === "customers" || audienceType === "all") {
      const q = await client.query(
        `SELECT phone, first_name, last_name FROM public.customer WHERE phone IS NOT NULL AND length(trim(phone)) >= 10 LIMIT 500`
      );
      for (const row of q.rows) {
        pushUnique(row.phone, `${row.first_name || ""} ${row.last_name || ""}`.trim() || "Customer", "customer");
      }
    }

    if (audienceType === "vendors" || audienceType === "all") {
      const q = await client.query(
        `SELECT s.name AS store_name, u.first_name, u.last_name,
                COALESCE(u.metadata->>'phone', s.metadata->>'phone', s.metadata->>'phone_number', s.metadata->>'whatsapp') AS phone
         FROM public.store s
         LEFT JOIN public."user" u ON u.store_id = s.id
         WHERE COALESCE(u.metadata->>'phone', s.metadata->>'phone', s.metadata->>'phone_number', s.metadata->>'whatsapp') IS NOT NULL
         LIMIT 500`
      );
      for (const row of q.rows) {
        pushUnique(row.phone, `${row.first_name || ""} ${row.last_name || ""}`.trim() || row.store_name, "vendor", row.store_name);
      }
    }

    if (audienceType === "logisticians" || audienceType === "riders" || audienceType === "all") {
      const q = await client.query(
        `SELECT first_name, last_name, metadata->>'phone' AS phone, metadata->>'role' AS mrole
         FROM public."user"
         WHERE metadata->>'phone' IS NOT NULL
           AND (metadata->>'role' IN ('logistics', 'logistics_admin', 'rider', 'driver') OR metadata->>'logistics_org_id' IS NOT NULL)
         LIMIT 300`
      );
      for (const row of q.rows) {
        const r = String(row.mrole || "logistician");
        if (audienceType === "riders" && !["rider", "driver"].includes(r)) continue;
        pushUnique(row.phone, `${row.first_name || ""} ${row.last_name || ""}`.trim() || "Logistics Partner", r);
      }
    }

    if (audienceType === "contact_role" || audienceType === "all") {
      const q = roleFilter
        ? await client.query(
            `SELECT phone_e164, name, role FROM public.gateway_contacts WHERE role = $1 AND role <> 'blocked' LIMIT 500`,
            [roleFilter]
          )
        : await client.query(
            `SELECT phone_e164, name, role FROM public.gateway_contacts WHERE role <> 'blocked' LIMIT 500`
          );
      for (const row of q.rows) {
        pushUnique(row.phone_e164, row.name, row.role);
      }
    }

    await client.end();
  } catch (_) {
    try { await client.end(); } catch (_) {}
  }

  return results;
}

export const requireGatewaySuperAdmin = async (req: MedusaRequest, res: MedusaResponse, next: any) => {
  try {
    let user: any = null;
    try {
      user = req.scope?.resolve("loggedInUser");
    } catch (_) {}

    if (!user) {
      const manager = req.scope?.resolve ? req.scope.resolve("manager") : null;
      const uid = (req as any).user?.id || (req as any).user?.userId || (req as any).session?.user_id;
      if (manager && uid) {
        const rows = await manager.query(
          `SELECT id, email, role, store_id, metadata FROM public."user" WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
          [uid]
        );
        user = Array.isArray(rows) ? rows[0] : rows?.rows?.[0];
      }
    }

    if (!user) {
      return res.status(401).json({ error: "Unauthorized: Super-admin authentication required." });
    }

    const meta = user.metadata && typeof user.metadata === "object" ? user.metadata : {};
    if (meta.access_revoked === true) {
      return res.status(403).json({ error: "Forbidden: Account access revoked." });
    }
    const allowedScopes: string[] = Array.isArray(meta.allowed_scopes)
      ? meta.allowed_scopes.map((s: any) => String(s).toLowerCase())
      : [];
    const metaRole = String(meta.role || meta.account_type || "").toLowerCase();

    const isSuperAdmin =
      Boolean(meta.is_super_admin) ||
      allowedScopes.includes("admin") ||
      allowedScopes.includes("super_admin") ||
      allowedScopes.includes("gateway_admin") ||
      ["super_admin", "superadmin", "admin", "developer"].includes(metaRole) ||
      user.role === "developer" ||
      (user.role === "admin" && !user.store_id && !meta.logistics_org_id);

    if (!isSuperAdmin) {
      return res.status(403).json({
        error: "Forbidden: CellBridge Edge Gateway controls require Super-Admin privileges.",
      });
    }

    return next();
  } catch (err: any) {
    return res.status(500).json({ error: `RBAC guard error: ${err?.message || err}` });
  }
};

export default function attachGatewayV2Routes(
  router: Router,
  getDeviceGatewayService: (container: MedusaContainer) => DeviceGatewayService
) {
  router.use("/gateway", requireGatewaySuperAdmin);

  // =========================================================================
  // 1. SIM AIRTIME & DATA SUBSCRIPTIONS + FLUTTERWAVE / VTPASS VENDING
  // =========================================================================
  router.get("/gateway/subscriptions", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const [subs, logs, aiRes] = await Promise.all([
      sb.from("gateway_sim_subscriptions").select("*").order("updated_at", { ascending: false }).limit(50),
      sb.from("gateway_topup_logs").select("*").order("created_at", { ascending: false }).limit(60),
      sb.from("gateway_ai_config").select("flutterwave_secret_key").eq("id", "default").maybeSingle(),
    ]);
    const fw = GatewayAirtimeVendingService.resolveFlutterwaveKey(aiRes.data);
    res.status(200).json({
      subscriptions: subs.data || [],
      topup_logs: logs.data || [],
      flutterwave_configured: Boolean(fw.key),
      flutterwave_mode: fw.mode,
    });
  });

  router.post("/gateway/subscriptions/:device_id", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const deviceId = req.params.device_id;
    const b = req.body || {};
    const patch: Record<string, any> = {
      device_id: deviceId,
      updated_at: new Date().toISOString(),
    };
    const allowed = [
      "msisdn",
      "carrier",
      "airtime_balance_ngn",
      "data_balance_mb",
      "data_expiry_at",
      "active_plan_name",
      "low_airtime_threshold_ngn",
      "low_data_threshold_mb",
      "auto_topup_enabled",
      "auto_topup_amount_ngn",
      "auto_data_biller_code",
      "auto_data_item_code",
      "vending_provider",
      "auto_balance_poll_hours",
      "estimated_sms_cost_ngn",
      "alert_emails",
      "alert_phones",
    ];
    for (const k of allowed) {
      if (b[k] !== undefined) patch[k] = b[k];
    }

    const { data, error } = await sb
      .from("gateway_sim_subscriptions")
      .upsert(patch, { onConflict: "device_id" })
      .select()
      .maybeSingle();

    if (error) return res.status(500).json({ error: error.message });

    // Sync updated balance down to hardware node too
    if (b.airtime_balance_ngn !== undefined || b.data_balance_mb !== undefined) {
      svc
        .sendRemoteCommand(
          deviceId,
          "update_sim_balance",
          {
            airtime_ngn: b.airtime_balance_ngn,
            data_mb: b.data_balance_mb,
            data_expiry: b.data_expiry_at || "",
          },
          0
        )
        .catch(() => {});
    }

    res.status(200).json({ success: true, subscription: data });
  });

  router.get("/gateway/vending/plans", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient() || undefined;
    const carrier = (req.query.carrier || "MTN").toString();
    const out = await GatewayAirtimeVendingService.listNigerianDataPlans(carrier, sb);
    res.status(200).json(out);
  });

  router.post("/gateway/subscriptions/:device_id/log-external", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const deviceId = req.params.device_id;
    const b = req.body || {};
    const msisdn = (b.msisdn || "+2347063075644").toString().trim();
    const topupType = b.topup_type === "data_bundle" ? "data_bundle" : "airtime";
    const amountNgn = Number(b.amount_ngn || 0);
    const dataMb = Number(b.data_mb || 0);
    if (topupType === "airtime" && amountNgn < 10) {
      return res.status(400).json({ error: "Provide amount_ngn >= 10 for external airtime recharge." });
    }
    if (topupType === "data_bundle" && dataMb <= 0) {
      return res.status(400).json({ error: "Provide data_mb > 0 for external data bundle." });
    }

    const result = await GatewayAirtimeVendingService.vendTopup(
      sb,
      {
        device_id: deviceId,
        msisdn,
        carrier: b.carrier || "MTN Nigeria",
        topup_type: topupType,
        amount_ngn: amountNgn,
        data_mb: dataMb || undefined,
        plan_name: b.plan_name || (topupType === "data_bundle" ? `${dataMb} MB External Data` : `External Recharge (${b.source || "Bank/OPay/Voucher"})`),
        provider: "external_manual",
        triggered_by: b.source ? `external_${String(b.source).toLowerCase().replace(/[^a-z0-9]+/g, "_")}` : "external_manual",
        notes: b.notes || `External recharge via ${b.source || "Bank / OPay / Voucher"}`,
      },
      console
    );

    if (result.success) {
      const { data: sub } = await sb.from("gateway_sim_subscriptions").select("*").eq("device_id", deviceId).maybeSingle();
      if (sub) {
        svc
          .sendRemoteCommand(
            deviceId,
            "update_sim_balance",
            { airtime_ngn: sub.airtime_balance_ngn, data_mb: sub.data_balance_mb, data_expiry: sub.data_expiry_at || "" },
            0
          )
          .catch(() => {});
      }
    }
    res.status(result.success ? 200 : 400).json(result);
  });

  router.post("/gateway/vending/topup", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const b = req.body || {};
    const deviceId = (b.device_id || process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1").toString();
    const msisdn = (b.msisdn || "").toString().trim();
    const amount = Number(b.amount_ngn || b.amount || 0);
    if (!msisdn || amount < 50) {
      return res.status(400).json({ error: "Provide valid 'msisdn' and 'amount_ngn' >= 50." });
    }

    const result = await GatewayAirtimeVendingService.vendTopup(
      sb,
      {
        device_id: deviceId,
        msisdn,
        carrier: b.carrier || "MTN Nigeria",
        topup_type: b.topup_type === "data_bundle" ? "data_bundle" : "airtime",
        amount_ngn: amount,
        data_mb: b.data_mb ? Number(b.data_mb) : undefined,
        biller_code: b.biller_code,
        item_code: b.item_code,
        plan_name: b.plan_name,
        provider: b.provider,
        try_failover: b.try_failover !== false,
        triggered_by: b.triggered_by || "admin_portal",
        notes: b.notes,
      },
      console
    );

    res.status(result.success ? 200 : 400).json(result);
  });

  router.post("/gateway/vending/check-balance", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const deviceId = (req.body?.device_id || process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1").toString();
    const shortcode = (req.body?.shortcode || "323").toString();
    const keyword = (req.body?.keyword || "2").toString();
    const result = await svc.sendRemoteCommand(deviceId, "check_sim_balance", { shortcode, keyword }, 8000);
    res.status(result.success ? 200 : 500).json(result);
  });

  router.post("/gateway/subscriptions/:device_id/reconcile", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const deviceId = req.params.device_id || "af_gateway_1";
    let localSent: any[] = [];

    // 1. Pull any missed real inbox SMS (e.g. MTN N flash) + local sent history from hardware first
    if (req.body?.skip_hardware_sync !== true) {
      const syncCmd = await svc.sendRemoteCommand(deviceId, "sync_inbox_to_cloud", {}, 10000).catch(() => null);
      if (syncCmd?.success && Array.isArray((syncCmd as any).result?.local_sent)) {
        localSent = (syncCmd as any).result.local_sent;
      }
      await new Promise((r) => setTimeout(r, 1800));
      if (localSent.length === 0 && syncCmd?.commandId) {
        const { data: cmdRow } = await sb
          .from("device_command_logs")
          .select("response")
          .eq("command_id", syncCmd.commandId)
          .maybeSingle();
        if (Array.isArray(cmdRow?.response?.local_sent)) {
          localSent = cmdRow.response.local_sent;
        }
      }
    }
    if (localSent.length === 0) {
      const { data: latestSync } = await sb
        .from("device_command_logs")
        .select("response")
        .eq("device_id", deviceId)
        .eq("action", "sync_inbox_to_cloud")
        .eq("status", "completed")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (Array.isArray(latestSync?.response?.local_sent)) {
        localSent = latestSync.response.local_sent;
      }
    }

    // 2. Run authoritative chronological ledger reconciliation (pair-correlated + exact SMS segment cost)
    const report = await GatewayAirtimeVendingService.reconcileSimLedger(sb, deviceId, localSent);

    // 3. Push reconciled ground truth back down to hardware node
    await svc
      .sendRemoteCommand(
        deviceId,
        "update_sim_balance",
        {
          airtime_ngn: report.reconciled_airtime_ngn,
          data_mb: report.data_balance_mb,
          data_expiry: report.data_expiry_at || "",
        },
        6000
      )
      .catch(() => {});

    res.status(200).json({ success: true, report });
  });

  router.post("/gateway/subscriptions/:device_id/purge-simulated", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const deviceId = req.params.device_id || "af_gateway_1";
    const hwRes = await svc.sendRemoteCommand(deviceId, "purge_simulated_sms", {}, 8000).catch(() => null);
    await sb.from("gateway_inbound_messages").delete().eq("device_id", deviceId).eq("raw_pdu_hex", "SIMULATED_PIPELINE_TEST");
    res.status(200).json({ success: true, hardware: hwRes });
  });

  // =========================================================================
  // 2. MANAGED PHONEBOOK & RBAC CONTACT STORE (CLOUD <-> HARDWARE SYNC)
  // =========================================================================
  const pushContactsToHardware = async (svc: DeviceGatewayService, sb: any, deviceId: string) => {
    const { data: contacts } = await sb.from("gateway_contacts").select("*").order("created_at", { ascending: true }).limit(64);
    if (!Array.isArray(contacts)) return null;
    return svc.sendRemoteCommand(deviceId, "sync_contacts", { contacts }, 6000);
  };

  router.get("/gateway/contacts", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });
    const { data, error } = await sb.from("gateway_contacts").select("*").order("created_at", { ascending: false }).limit(200);
    if (error) return res.status(500).json({ error: error.message });
    res.status(200).json({ count: (data || []).length, contacts: data || [] });
  });

  router.post("/gateway/contacts", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const b = req.body || {};
    const phone = normalizeE164(b.phone_e164 || b.phone || "");
    if (!phone) return res.status(400).json({ error: "Valid phone_e164 is required." });

    const role = (b.role || "customer").toString();
    const oobAllowed = role === "super_admin" ? true : Boolean(b.oob_allowed);
    const cmds = Array.isArray(b.oob_commands_allowed)
      ? b.oob_commands_allowed
      : typeof b.allowed_cmds === "string"
      ? b.allowed_cmds.split(",").map((s: string) => s.trim()).filter(Boolean)
      : role === "super_admin"
      ? ["*"]
      : ["STATUS"];

    const { data, error } = await sb
      .from("gateway_contacts")
      .upsert(
        {
          phone_e164: phone,
          name: (b.name || phone).toString().trim(),
          role,
          oob_allowed: oobAllowed,
          oob_commands_allowed: cmds,
          allow_ai_reply: b.allow_ai_reply !== false,
          allow_flash_sms: Boolean(b.allow_flash_sms),
          vendor_premium_sms: Boolean(b.vendor_premium_sms),
          store_id: b.store_id || null,
          notes: b.notes || null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "phone_e164" }
      )
      .select()
      .maybeSingle();

    if (error) return res.status(500).json({ error: error.message });

    const deviceId = (b.device_id || process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1").toString();
    const syncRes = b.sync_hardware === false ? null : await pushContactsToHardware(svc, sb, deviceId).catch(() => null);
    res.status(200).json({ success: true, contact: data, hardware_sync: syncRes });
  });

  router.delete("/gateway/contacts/:id", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const id = req.params.id;
    const { error } = await sb.from("gateway_contacts").delete().eq("id", id);
    if (error) return res.status(500).json({ error: error.message });

    const deviceId = (req.query.device_id || process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1").toString();
    const syncRes = await pushContactsToHardware(svc, sb, deviceId).catch(() => null);
    res.status(200).json({ success: true, hardware_sync: syncRes });
  });

  router.post("/gateway/contacts/sync", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });
    const deviceId = (req.body?.device_id || process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1").toString();
    const syncRes = await pushContactsToHardware(svc, sb, deviceId);
    res.status(syncRes?.success ? 200 : 500).json(syncRes || { success: false, error: "Sync failed" });
  });

  // =========================================================================
  // 3. BULK SMS & CLASS-0 FLASH SMS CAMPAIGN ENGINE
  // =========================================================================
  router.get("/gateway/audiences/preview", async (_req: MedusaRequest, res: MedusaResponse) => {
    const [customers, vendors, logisticians, riders, contacts] = await Promise.all([
      queryAudiencePhones("customers"),
      queryAudiencePhones("vendors"),
      queryAudiencePhones("logisticians"),
      queryAudiencePhones("riders"),
      queryAudiencePhones("contact_role"),
    ]);
    res.status(200).json({
      counts: {
        customers: customers.length,
        vendors: vendors.length,
        logisticians: logisticians.length,
        riders: riders.length,
        contacts: contacts.length,
      },
      flash_guidance: {
        use_flash: GatewayAiIntentService.recommendSmsMode("critical_alert"),
        use_normal: GatewayAiIntentService.recommendSmsMode("order_receipt"),
      },
    });
  });

  router.get("/gateway/campaigns", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });
    const { data } = await sb.from("gateway_bulk_campaigns").select("*").order("created_at", { ascending: false }).limit(50);
    res.status(200).json({ campaigns: data || [] });
  });

  router.post("/gateway/campaigns/send", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const b = req.body || {};
    const name = (b.name || `Campaign ${new Date().toLocaleDateString()}`).toString().trim();
    const deviceId = (b.device_id || process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1").toString();
    const audienceType = (b.audience_type || "manual").toString();
    const template = (b.message_template || b.message || "").toString().trim();
    const flash = Boolean(b.flash_class0 || b.flash);
    const deliveryReport = b.delivery_report !== false;
    const priority = b.priority || (flash ? "critical" : "bulk");
    const billingMode = b.billing_mode || "platform";

    if (!template) return res.status(400).json({ error: "message_template is required." });

    let manualList: Array<{ phone: string; name?: string; store?: string }> = [];
    if (Array.isArray(b.recipients)) {
      manualList = b.recipients;
    } else if (typeof b.recipients_text === "string") {
      manualList = b.recipients_text
        .split(/[\n,;]+/)
        .map((x: string) => x.trim())
        .filter(Boolean)
        .map((phone: string) => ({ phone }));
    }

    const targets = await queryAudiencePhones(audienceType, b.role_filter, manualList);
    if (targets.length === 0) {
      return res.status(400).json({ error: `No valid phone numbers found for audience '${audienceType}'.` });
    }

    const maxBatch = Math.min(targets.length, Number(b.limit || 200));
    const batch = targets.slice(0, maxBatch);

    const { data: camp, error: cErr } = await sb
      .from("gateway_bulk_campaigns")
      .insert({
        name,
        device_id: deviceId,
        audience_type: audienceType,
        audience_filter: b.role_filter ? { role: b.role_filter } : {},
        message_template: template,
        flash_class0: flash,
        delivery_report: deliveryReport,
        priority,
        billing_mode: billingMode,
        total_recipients: batch.length,
        status: "sending",
        recipients: batch.slice(0, 100),
        created_by: b.created_by || "admin",
      })
      .select()
      .maybeSingle();

    if (cErr) return res.status(500).json({ error: cErr.message });

    // Dispatch paced in background (respects ESP32 18 SMS/min rate limiter without blocking HTTP response)
    let sent = 0;
    let failed = 0;
    const dispatchAll = async () => {
      for (const recipient of batch) {
        const personalized = template
          .replace(/\{name\}/gi, recipient.name || "Friend")
          .replace(/\{store\}/gi, recipient.store || "your store")
          .replace(/\{phone\}/gi, recipient.phone);

        const r = await svc.sendSms(
          recipient.phone,
          personalized,
          { purpose: "bulk_campaign", campaign_id: camp?.id, flash, delivery_report: deliveryReport, priority },
          0,
          deviceId,
          0
        );
        if (r.success) sent++;
        else failed++;

        await new Promise((resolve) => setTimeout(resolve, 350));
      }

      if (camp?.id) {
        await sb
          .from("gateway_bulk_campaigns")
          .update({
            sent_count: sent,
            failed_count: failed,
            status: failed === 0 ? "completed" : sent > 0 ? "partial" : "failed",
            updated_at: new Date().toISOString(),
          })
          .eq("id", camp.id);
      }
    };

    if (batch.length <= 5) {
      await dispatchAll();
    } else {
      dispatchAll().catch(() => {});
    }

    res.status(200).json({
      success: true,
      campaign_id: camp?.id,
      total_recipients: batch.length,
      flash_class0: flash,
      estimated_cost_ngn: batch.length * 4,
      status: batch.length <= 5 ? (failed === 0 ? "completed" : "partial") : "sending",
    });
  });

  // =========================================================================
  // 4. DEEPSEEK AI INTENT PARSING, SUPPORT CONVERSATIONS & MONETIZATION CONFIG
  // =========================================================================
  router.get("/gateway/ai/config", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const { data } = await sb.from("gateway_ai_config").select("*").eq("id", "default").maybeSingle();
    const safe = { ...(data || {}) };
    safe.has_deepseek_key = Boolean(safe.deepseek_api_key || process.env.DEEPSEEK_API_KEY);
    safe.deepseek_api_key = safe.deepseek_api_key ? "***" : "";
    safe.has_vtpass_keys = Boolean(safe.vtpass_api_key && safe.vtpass_secret_key);
    safe.vtpass_api_key = safe.vtpass_api_key ? "***" : "";
    safe.vtpass_secret_key = safe.vtpass_secret_key ? "***" : "";
    safe.reloadly_client_secret = safe.reloadly_client_secret ? "***" : "";
    res.status(200).json({ config: safe });
  });

  router.post("/gateway/ai/config", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const b = req.body || {};
    const patch: Record<string, any> = { id: "default", updated_at: new Date().toISOString() };
    const fields = [
      "deepseek_model",
      "deepseek_base_url",
      "ai_auto_reply_enabled",
      "ai_support_enabled",
      "ai_system_prompt",
      "vending_provider",
      "flutterwave_live_mode",
      "flash_sms_policy",
      "cost_recovery_ngn_per_sms",
      "vendor_premium_sms_enabled",
      "vendor_premium_monthly_ngn",
      "reloadly_client_id",
    ];
    for (const k of fields) {
      if (b[k] !== undefined) patch[k] = b[k];
    }
    const secretFields = ["deepseek_api_key", "vtpass_api_key", "vtpass_secret_key", "reloadly_client_secret"];
    for (const k of secretFields) {
      if (typeof b[k] === "string" && b[k].trim() && b[k].trim() !== "***") {
        patch[k] = b[k].trim();
      }
    }

    const { error } = await sb.from("gateway_ai_config").upsert(patch, { onConflict: "id" });
    if (error) return res.status(500).json({ error: error.message });
    res.status(200).json({ success: true });
  });

  router.get("/gateway/conversations", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });
    const limit = Math.min(200, parseInt((req.query.limit as string) || "100", 10));
    const { data } = await sb
      .from("gateway_sms_conversations")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    res.status(200).json({ conversations: data || [] });
  });

  router.post("/gateway/conversations/analyze", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const sender = (req.body?.sender || "+2348000000000").toString();
    const body = (req.body?.body || "").toString().trim();
    if (!body) return res.status(400).json({ error: "body is required." });

    const analysis = await GatewayAiIntentService.analyzeWithDeepSeek(sb, sender, body, req.body?.role || "customer", console);
    res.status(200).json({ success: true, analysis });
  });

  router.post("/gateway/conversations/reply", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const to = normalizeE164(req.body?.phone_e164 || req.body?.to || "");
    const message = (req.body?.message || "").toString().trim();
    const flash = Boolean(req.body?.flash || req.body?.flash_class0);
    const deviceId = (req.body?.device_id || process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1").toString();
    const convId = req.body?.conversation_id;

    if (!to || !message) return res.status(400).json({ error: "phone_e164 and message are required." });

    const sendRes = await svc.sendSms(to, message, { purpose: "support_reply", flash, delivery_report: true }, 0, deviceId, 0);
    if (!sendRes.success) return res.status(500).json(sendRes);

    await sb.from("gateway_sms_conversations").insert({
      phone_e164: to,
      device_id: deviceId,
      direction: "outbound",
      body: message,
      flash_class0: flash,
      intent: "customer_support",
      confidence: 1,
      ai_provider: req.body?.ai_drafted ? "deepseek" : "human",
      ticket_status: "answered",
    });

    if (convId) {
      await sb.from("gateway_sms_conversations").update({ ticket_status: "answered", ai_reply_sent: true, ai_reply_body: message }).eq("id", convId);
    }

    res.status(200).json({ success: true, commandId: sendRes.commandId });
  });

  // =========================================================================
  // 5. SIGNED CLOUD OTA RELEASE HOSTING (SUPABASE STORAGE) & REMOTE DEPLOY
  // =========================================================================
  router.get("/gateway/ota/releases", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });
    const { data } = await sb.from("gateway_ota_releases").select("*").order("created_at", { ascending: false }).limit(30);
    res.status(200).json({ releases: data || [] });
  });

  router.post("/gateway/ota/upload", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const b = req.body || {};
    const version = (b.version || b.firmware_v || "").toString().trim();
    const targetHardware = (b.target_hardware || "esp32s3-sim7670g-stan").toString().trim();
    const sha256 = (b.sha256 || "").toString().trim().toLowerCase();
    const sigHex = (b.signature_ed25519_hex || b.signature || "").toString().trim().toLowerCase();
    const filename = (b.filename || `AF-Gateway-${version || Date.now()}.bin`).toString().replace(/[^a-zA-Z0-9._-]/g, "_");
    const releaseNotes = (b.release_notes || "").toString();
    let downloadUrl = (b.download_url || "").toString().trim();
    let sizeBytes = Number(b.size_bytes || b.size || 0);

    if (!version || (!sigHex && !b.encrypted)) {
      return res.status(400).json({ error: "version and signature_ed25519_hex are required." });
    }

    // If firmware_base64 is provided, upload directly to Supabase Storage public bucket (medusa_media/gateway-ota/)
    if (b.firmware_base64 && typeof b.firmware_base64 === "string") {
      const supaUrl = process.env.SUPABASE_URL || "https://ehhevvujhtrjgcznewzg.supabase.co";
      const serviceKey = process.env.STORAGE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
      const bucket = process.env.BUCKET_NAME || "medusa_media";
      if (!serviceKey) return res.status(500).json({ error: "STORAGE_SERVICE_KEY missing on backend." });

      const adminSb = createClient(supaUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
      const binBuf = Buffer.from(b.firmware_base64, "base64");
      sizeBytes = binBuf.length;
      const objPath = `gateway-ota/${version}/${filename}`;
      const { error: upErr } = await adminSb.storage
        .from(bucket)
        .upload(objPath, binBuf, { contentType: "application/octet-stream", upsert: true });

      if (upErr) return res.status(500).json({ error: `Supabase Storage upload failed: ${upErr.message}` });
      downloadUrl = `${supaUrl}/storage/v1/object/public/${bucket}/${objPath}`;
    }

    if (!downloadUrl) {
      return res.status(400).json({ error: "Provide either firmware_base64 or download_url." });
    }

    const { data, error } = await sb
      .from("gateway_ota_releases")
      .insert({
        version,
        target_hardware: targetHardware,
        filename,
        download_url: downloadUrl,
        sha256: sha256 || "",
        signature_ed25519_hex: sigHex,
        size_bytes: sizeBytes,
        encrypted: Boolean(b.encrypted),
        release_notes: releaseNotes,
      })
      .select()
      .maybeSingle();

    if (error) return res.status(500).json({ error: error.message });
    res.status(200).json({ success: true, release: data });
  });

  router.post("/gateway/ota/deploy", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const b = req.body || {};
    const deviceId = (b.device_id || process.env.GATEWAY_TARGET_DEVICE_ID || "af_gateway_1").toString();
    const allowCellular = Boolean(b.allow_cellular);

    let rel: any = null;
    if (b.release_id) {
      const { data } = await sb.from("gateway_ota_releases").select("*").eq("id", b.release_id).maybeSingle();
      rel = data;
    } else if (b.url && b.signature_ed25519_hex) {
      rel = {
        download_url: b.url,
        target_hardware: b.target_hardware || "esp32s3-sim7670g-stan",
        sha256: b.sha256 || "",
        signature_ed25519_hex: b.signature_ed25519_hex,
      };
    }
    if (!rel) return res.status(404).json({ error: "OTA release not found." });

    const otaPayload = {
      allow_cellular: allowCellular,
      sha256: rel.sha256 || "",
      signature_ed25519_hex: rel.signature_ed25519_hex,
      target_hardware: rel.target_hardware || "esp32s3-sim7670g-stan",
      url: rel.download_url,
    };

    const cmdRes = await svc.sendRemoteCommand(deviceId, "ota_update", otaPayload, 10000);
    if (cmdRes.success && rel.id) {
      const existing = Array.isArray(rel.deployed_devices) ? rel.deployed_devices : [];
      const next = [...existing.filter((x: any) => x.device_id !== deviceId), { device_id: deviceId, at: new Date().toISOString(), command_id: cmdRes.commandId }];
      await sb.from("gateway_ota_releases").update({ deployed_devices: next }).eq("id", rel.id);
    }

    res.status(cmdRes.success ? 200 : 500).json(cmdRes);
  });

  // =========================================================================
  // 6. UNIFIED API & INTEGRATIONS MANAGEMENT HUB (AI, VENDING, AIRTIME & SMS)
  // =========================================================================
  const maskSecret = (val?: string | null): string => {
    const s = String(val || "").trim();
    if (!s) return "";
    if (s.length <= 8) return "••••";
    return `${s.slice(0, 4)}••••${s.slice(-4)}`;
  };

  router.get("/gateway/api-hub", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const { data: cfg } = await sb.from("gateway_ai_config").select("*").eq("id", "default").maybeSingle();
    const c = cfg || {};
    const fw = GatewayAirtimeVendingService.resolveFlutterwaveKey(c);
    const dsKey = String(c.deepseek_api_key || process.env.DEEPSEEK_API_KEY || "").trim();
    const oaiKey = String(c.openai_compat_api_key || "").trim();
    const vtKey = String(c.vtpass_api_key || process.env.VTPASS_API_KEY || "").trim();
    const vtPub = String(c.vtpass_public_key || process.env.VTPASS_PUBLIC_KEY || "").trim();
    const vtSec = String(c.vtpass_secret_key || process.env.VTPASS_SECRET_KEY || "").trim();
    const rlId = String(c.reloadly_client_id || process.env.RELOADLY_CLIENT_ID || "").trim();
    const rlSec = String(c.reloadly_client_secret || process.env.RELOADLY_CLIENT_SECRET || "").trim();

    res.status(200).json({
      ec2_static_ip: process.env.EC2_PUBLIC_IP || "107.22.112.205",
      provider_health: c.provider_health || {},
      ai: {
        deepseek: {
          configured: Boolean(dsKey),
          source: c.deepseek_api_key ? "db" : process.env.DEEPSEEK_API_KEY ? "env" : "none",
          key_preview: maskSecret(dsKey),
          model: c.deepseek_model || "deepseek-chat",
          base_url: c.deepseek_base_url || "https://api.deepseek.com",
        },
        openai_compat: {
          enabled: Boolean(c.openai_compat_enabled),
          configured: Boolean(oaiKey),
          source: oaiKey ? "db" : "none",
          key_preview: maskSecret(oaiKey),
          model: c.openai_compat_model || "gpt-4o-mini",
          base_url: c.openai_compat_base_url || "https://api.openai.com/v1",
        },
        ai_support_enabled: c.ai_support_enabled !== false,
        ai_auto_reply_enabled: Boolean(c.ai_auto_reply_enabled),
        ai_confidence_threshold: Number(c.ai_confidence_threshold ?? 0.75),
        ai_system_prompt: c.ai_system_prompt || "",
        cost_recovery_ngn_per_sms: Number(c.cost_recovery_ngn_per_sms ?? 10),
        vendor_premium_sms_enabled: Boolean(c.vendor_premium_sms_enabled),
        vendor_premium_monthly_ngn: Number(c.vendor_premium_monthly_ngn ?? 5000),
      },
      vending: {
        primary_provider: c.vending_provider || "flutterwave",
        failover_order: Array.isArray(c.vending_failover_order) ? c.vending_failover_order : ["flutterwave", "vtpass", "reloadly"],
        flutterwave: {
          configured: Boolean(fw.key),
          source: fw.source,
          mode: fw.mode,
          key_preview: maskSecret(fw.key),
        },
        vtpass: {
          configured: Boolean(vtKey && (vtSec || vtPub)),
          source: c.vtpass_api_key ? "db" : process.env.VTPASS_API_KEY ? "env" : "none",
          mode: c.vtpass_sandbox_mode ? "sandbox" : "live",
          sandbox_mode: Boolean(c.vtpass_sandbox_mode),
          api_key_preview: maskSecret(vtKey),
          public_key_preview: maskSecret(vtPub),
          secret_key_preview: maskSecret(vtSec),
        },
        reloadly: {
          configured: Boolean(rlId && rlSec),
          source: c.reloadly_client_id ? "db" : process.env.RELOADLY_CLIENT_ID ? "env" : "none",
          mode: c.reloadly_sandbox_mode ? "sandbox" : "live",
          sandbox_mode: Boolean(c.reloadly_sandbox_mode),
          client_id: rlId,
          client_secret_preview: maskSecret(rlSec),
        },
      },
      sms_fallback: {
        termii_configured: Boolean(process.env.TERMII_API_KEY),
        aws_sns_configured: Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY),
        sms_provider_mode: process.env.SMS_PROVIDER || "auto",
      },
    });
  });

  router.post("/gateway/api-hub", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const b = req.body || {};
    const patch: Record<string, any> = { id: "default", updated_at: new Date().toISOString() };

    const plainFields = [
      "deepseek_model",
      "deepseek_base_url",
      "openai_compat_enabled",
      "openai_compat_base_url",
      "openai_compat_model",
      "ai_support_enabled",
      "ai_auto_reply_enabled",
      "ai_confidence_threshold",
      "ai_system_prompt",
      "vending_provider",
      "vending_failover_order",
      "vtpass_sandbox_mode",
      "reloadly_sandbox_mode",
      "reloadly_client_id",
      "cost_recovery_ngn_per_sms",
      "vendor_premium_sms_enabled",
      "vendor_premium_monthly_ngn",
    ];
    for (const k of plainFields) {
      if (b[k] !== undefined) patch[k] = b[k];
    }

    const secretFields = [
      "deepseek_api_key",
      "openai_compat_api_key",
      "flutterwave_secret_key",
      "vtpass_api_key",
      "vtpass_public_key",
      "vtpass_secret_key",
      "reloadly_client_secret",
    ];
    for (const k of secretFields) {
      if (typeof b[k] === "string" && b[k].trim() && !b[k].includes("••••") && b[k].trim() !== "***") {
        patch[k] = b[k].trim();
      }
    }

    // Explicit key revocation / rotation cleanup
    if (Array.isArray(b.clear_keys)) {
      for (const k of b.clear_keys) {
        if (secretFields.includes(k) || k === "reloadly_client_id") {
          patch[k] = null;
        }
      }
    }

    const { error } = await sb.from("gateway_ai_config").upsert(patch, { onConflict: "id" });
    if (error) return res.status(500).json({ error: error.message });
    res.status(200).json({ success: true });
  });

  router.post("/gateway/api-hub/test", async (req: MedusaRequest, res: MedusaResponse) => {
    const svc = getDeviceGatewayService(req.scope);
    const sb = svc.getSupabaseClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });

    const provider = String(req.body?.provider || "").trim().toLowerCase();
    let result: any = null;

    if (provider === "deepseek" || provider === "openai_compat") {
      result = await GatewayAiIntentService.testAiProvider(sb, provider);
    } else if (provider === "flutterwave" || provider === "vtpass" || provider === "reloadly") {
      result = await GatewayAirtimeVendingService.testVendingProvider(sb, provider);
    } else if (provider === "termii") {
      const t0 = Date.now();
      const key = process.env.TERMII_API_KEY || "";
      if (!key) {
        result = { ok: false, provider: "termii", configured: false, latency_ms: 0, message: "TERMII_API_KEY not set in backend env." };
      } else {
        try {
          const r = await fetch(`https://v3.api.termii.com/api/get-balance?api_key=${encodeURIComponent(key)}`);
          const j: any = await r.json().catch(() => ({}));
          result = {
            ok: r.ok && j?.balance !== undefined,
            provider: "termii",
            configured: true,
            balance: j?.balance ?? null,
            currency: j?.currency || "NGN",
            latency_ms: Date.now() - t0,
            message: r.ok && j?.balance !== undefined ? `Connected · Balance ${j.currency || "NGN"} ${j.balance}` : j?.message || `HTTP ${r.status}`,
          };
        } catch (e: any) {
          result = { ok: false, provider: "termii", configured: true, latency_ms: Date.now() - t0, message: e?.message || "Termii test failed" };
        }
      }
    } else {
      return res.status(400).json({ error: "Unsupported provider. Use deepseek, openai_compat, flutterwave, vtpass, reloadly, or termii." });
    }

    // Persist live health snapshot into gateway_ai_config.provider_health
    const { data: cur } = await sb.from("gateway_ai_config").select("provider_health").eq("id", "default").maybeSingle();
    const nextHealth = {
      ...(cur?.provider_health && typeof cur.provider_health === "object" ? cur.provider_health : {}),
      [provider]: { ...result, tested_at: new Date().toISOString() },
    };
    await sb.from("gateway_ai_config").upsert({ id: "default", provider_health: nextHealth, updated_at: new Date().toISOString() }, { onConflict: "id" });

    res.status(200).json({ success: true, result });
  });
}
