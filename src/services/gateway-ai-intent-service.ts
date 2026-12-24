import { TransactionBaseService } from "@medusajs/medusa";
import { SupabaseClient } from "@supabase/supabase-js";
import { Client } from "pg";

export interface AiIntentAnalysis {
  intent:
    | "otp"
    | "order_status"
    | "vendor_onboard"
    | "customer_support"
    | "logistics_update"
    | "carrier_balance"
    | "admin_oob"
    | "spam"
    | "general";
  confidence: number;
  summary: string;
  extracted: Record<string, any>;
  suggested_reply?: string;
  recommend_flash?: boolean;
  provider: "deepseek" | "openai_compat" | "heuristic";
  escalate?: boolean;
}

export class GatewayAiIntentService extends TransactionBaseService {
  constructor(container?: any) {
    super(container || {});
  }

  /**
   * Smart guidance on Normal SMS vs Class-0 Flash SMS:
   *  - Class-0 Flash SMS pops up immediately on-screen and is NOT saved in most phone inboxes.
   *    Use Flash ONLY for urgent security alerts, critical OTPs, rider-at-door arrivals, or emergencies.
   *  - Normal SMS persists in the handset inbox.
   *    Use Normal for order receipts, tracking codes, vendor credentials, support chats, reminders & promos.
   */
  static recommendSmsMode(purpose: string): { flash: boolean; reason: string } {
    const p = (purpose || "").toLowerCase();
    if (["critical_alert", "urgent_otp", "rider_at_door", "security_breach", "power_critical"].includes(p)) {
      return {
        flash: true,
        reason: "Class-0 Flash pops up immediately on screen for time-critical/urgent awareness.",
      };
    }
    return {
      flash: false,
      reason: "Normal SMS persists in the user's inbox so they can reference details, links, or replies later.",
    };
  }

  /**
   * Looks up real Afriomarkets order/vendor context from Postgres when a sender asks about an order or store.
   */
  static async lookupAfriomarketsContext(phoneE164: string, body: string): Promise<string> {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) return "";

    const orderMatch = body.match(/(?:order|#)\s*#?(\d{2,7})/i);
    const digits = (phoneE164 || "").replace(/\D/g, "");
    const local11 = digits.startsWith("234") && digits.length === 13 ? "0" + digits.slice(3) : digits;

    const client = new Client({ connectionString: dbUrl, ssl: dbUrl.includes("localhost") ? false : { rejectUnauthorized: false } });
    try {
      await client.connect();
      const snippets: string[] = [];

      if (orderMatch && orderMatch[1]) {
        const displayId = parseInt(orderMatch[1], 10);
        const ord = await client.query(
          `SELECT id, display_id, status, fulfillment_status, payment_status, currency_code, created_at
           FROM public."order" WHERE display_id = $1 LIMIT 1`,
          [displayId]
        );
        if (ord.rows[0]) {
          const o = ord.rows[0];
          snippets.push(
            `Order #${o.display_id}: status=${o.status}, payment=${o.payment_status}, fulfillment=${o.fulfillment_status}.`
          );
        } else {
          snippets.push(`Order #${displayId} was not found in database.`);
        }
      }

      if (digits.length >= 10) {
        const cust = await client.query(
          `SELECT c.first_name, c.last_name, c.email,
                  (SELECT o.display_id || ':' || o.fulfillment_status FROM public."order" o WHERE o.customer_id = c.id ORDER BY o.created_at DESC LIMIT 1) AS latest_order
           FROM public.customer c
           WHERE c.phone LIKE $1 OR c.phone LIKE $2
           LIMIT 1`,
          [`%${local11.slice(-10)}`, `%${digits.slice(-10)}`]
        );
        if (cust.rows[0]) {
          const c = cust.rows[0];
          snippets.push(
            `Known customer: ${c.first_name || ""} ${c.last_name || ""} (${c.email || ""})${
              c.latest_order ? `, latest order #${c.latest_order}` : ""
            }.`
          );
        }
      }

      await client.end();
      return snippets.join(" ");
    } catch (_) {
      try { await client.end(); } catch (_) {}
      return "";
    }
  }

  /**
   * Deterministic local intent parser (runs instantaneously and acts as reliable fallback if DeepSeek key is absent).
   */
  static parseHeuristic(sender: string, body: string, liveContext: string): AiIntentAnalysis {
    const low = (body || "").toLowerCase();
    const sLow = (sender || "").toLowerCase();

    if (/^(cb|#af)\s+\d+/i.test(body.trim())) {
      return {
        intent: "admin_oob",
        confidence: 0.99,
        summary: "Out-of-Band gateway control command attempt",
        extracted: {},
        provider: "heuristic",
        escalate: true,
      };
    }

    if (
      sLow.includes("mtn") ||
      sLow.includes("airtel") ||
      sLow.includes("glo") ||
      sLow.includes("9mobile") ||
      ["323", "312", "131", "2442"].includes(sLow.trim())
    ) {
      return {
        intent: "carrier_balance",
        confidence: 0.95,
        summary: "Carrier balance, recharge, or network service notification",
        extracted: { carrier_sender: sender },
        provider: "heuristic",
      };
    }

    const otpMatch = body.match(/(?:otp|code|pin|verification)[^0-9]{0,12}(\d{4,8})/i);
    if (otpMatch) {
      return {
        intent: "otp",
        confidence: 0.92,
        summary: `Verification OTP detected (${otpMatch[1]})`,
        extracted: { otp_code: otpMatch[1] },
        recommend_flash: true,
        provider: "heuristic",
      };
    }

    if (/\b(onboard|register|my store|open shop|become a vendor|sell on afrio)\b/i.test(low)) {
      return {
        intent: "vendor_onboard",
        confidence: 0.88,
        summary: "Merchant onboarding / store registration request",
        extracted: {},
        suggested_reply:
          "Welcome to Afriomarkets! Reply with your Store Name, Market/State, and top items to activate your stall, or visit vendor.afriomarkets.com.",
        recommend_flash: false,
        provider: "heuristic",
      };
    }

    if (/\b(order|track|where is|delivery|package|dispatch|rider|shipped|refund)\b/i.test(low)) {
      const ordMatch = body.match(/#?(\d{2,7})/);
      return {
        intent: "order_status",
        confidence: 0.86,
        summary: liveContext || "Customer order tracking or delivery inquiry",
        extracted: ordMatch ? { order_id: ordMatch[1] } : {},
        suggested_reply: liveContext
          ? `Afriomarkets Update: ${liveContext} Need help? Reply SUPPORT.`
          : "Afriomarkets Support: Please reply with your Order # (e.g. #1042) so we can check live delivery status immediately.",
        recommend_flash: false,
        provider: "heuristic",
      };
    }

    if (/\b(pickup|picked up|delivered|arrived|hub|waybill|driver)\b/i.test(low)) {
      return {
        intent: "logistics_update",
        confidence: 0.82,
        summary: "Logistics / rider fulfillment status update",
        extracted: {},
        recommend_flash: false,
        provider: "heuristic",
      };
    }

    if (/\b(win big|promo|bet9ja|loan|unsubscribe|free data|click here)\b/i.test(low)) {
      return {
        intent: "spam",
        confidence: 0.9,
        summary: "Promotional or unsolicited spam message",
        extracted: {},
        provider: "heuristic",
      };
    }

    if (/\b(help|support|issue|problem|complain|payment|wallet|payout|price|buy)\b/i.test(low)) {
      return {
        intent: "customer_support",
        confidence: 0.8,
        summary: "Customer or vendor support inquiry",
        extracted: {},
        suggested_reply:
          "Hi from Afriomarkets Support! We received your SMS and opened a ticket. An agent will reply shortly, or visit afriomarkets.com.",
        recommend_flash: false,
        provider: "heuristic",
        escalate: true,
      };
    }

    return {
      intent: "general",
      confidence: 0.65,
      summary: "General inbound SMS",
      extracted: {},
      suggested_reply: "Thank you for contacting Afriomarkets. Reply with your Order # or question for quick assistance.",
      recommend_flash: false,
      provider: "heuristic",
    };
  }

  /**
   * Live connection & credit balance test for DeepSeek API (/user/balance + /models)
   * and OpenAI-Compatible Secondary AI provider (/models).
   */
  static async testAiProvider(
    supabase: SupabaseClient,
    provider: "deepseek" | "openai_compat"
  ): Promise<{
    ok: boolean;
    provider: string;
    configured: boolean;
    source: "db" | "env" | "none";
    model?: string;
    balance?: string | null;
    latency_ms: number;
    message: string;
    details?: Record<string, any>;
  }> {
    const t0 = Date.now();
    const { data: cfg } = await supabase.from("gateway_ai_config").select("*").eq("id", "default").maybeSingle();

    try {
      if (provider === "deepseek") {
        const dbKey = String(cfg?.deepseek_api_key || "").trim();
        const envKey = String(process.env.DEEPSEEK_API_KEY || "").trim();
        const apiKey = dbKey || envKey;
        const source: "db" | "env" | "none" = dbKey ? "db" : envKey ? "env" : "none";
        const baseUrl = String(cfg?.deepseek_base_url || "https://api.deepseek.com").replace(/\/+$/, "");
        const model = String(cfg?.deepseek_model || "deepseek-chat");

        if (!apiKey) {
          return {
            ok: false,
            provider,
            configured: false,
            source: "none",
            model,
            latency_ms: Date.now() - t0,
            message: "No DeepSeek API key configured yet. Paste your sk-... key in the API Hub.",
          };
        }

        const balRes = await fetch(`${baseUrl}/user/balance`, {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        });
        const balJson: any = await balRes.json().catch(() => ({}));
        const latency_ms = Date.now() - t0;

        if (balRes.ok) {
          const infos = Array.isArray(balJson?.balance_infos) ? balJson.balance_infos : [];
          const balanceSummary =
            infos.length > 0
              ? infos.map((b: any) => `${b.currency || "USD"} ${b.total_balance ?? "0"}`).join(" / ")
              : balJson?.is_available
              ? "Active"
              : "Check dashboard";
          return {
            ok: true,
            provider,
            configured: true,
            source,
            model,
            balance: balanceSummary,
            latency_ms,
            message: `DeepSeek Connected (${model}) · Balance: ${balanceSummary}`,
            details: { is_available: balJson?.is_available, balance_infos: infos },
          };
        }
        return {
          ok: false,
          provider,
          configured: true,
          source,
          model,
          latency_ms,
          message: balJson?.error?.message || `DeepSeek HTTP ${balRes.status}`,
        };
      }

      // OpenAI-compatible secondary AI provider (OpenAI / Groq / OpenRouter / Gemini OpenAI-compat)
      const apiKey = String(cfg?.openai_compat_api_key || "").trim();
      const baseUrl = String(cfg?.openai_compat_base_url || "https://api.openai.com/v1").replace(/\/+$/, "");
      const model = String(cfg?.openai_compat_model || "gpt-4o-mini");
      if (!apiKey) {
        return {
          ok: false,
          provider,
          configured: false,
          source: "none",
          model,
          latency_ms: Date.now() - t0,
          message: "No secondary OpenAI-compatible API key configured.",
        };
      }
      const mRes = await fetch(`${baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      const mJson: any = await mRes.json().catch(() => ({}));
      const latency_ms = Date.now() - t0;
      if (mRes.ok) {
        const count = Array.isArray(mJson?.data) ? mJson.data.length : 0;
        return {
          ok: true,
          provider,
          configured: true,
          source: "db",
          model,
          latency_ms,
          message: `Connected (${model}) · ${count} models reachable`,
        };
      }
      return {
        ok: false,
        provider,
        configured: true,
        source: "db",
        model,
        latency_ms,
        message: mJson?.error?.message || `HTTP ${mRes.status}`,
      };
    } catch (e: any) {
      return {
        ok: false,
        provider,
        configured: true,
        source: "db",
        latency_ms: Date.now() - t0,
        message: e?.message || "Connection test failed",
      };
    }
  }

  private static async callChatCompletionJson(
    baseUrl: string,
    apiKey: string,
    model: string,
    sysPrompt: string,
    userPrompt: string,
    providerTag: "deepseek" | "openai_compat",
    fallback: AiIntentAnalysis,
    logger?: any
  ): Promise<AiIntentAnalysis | null> {
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content:
                `${sysPrompt}\nReturn ONLY valid JSON with keys: ` +
                `{"intent":"otp|order_status|vendor_onboard|customer_support|logistics_update|general|spam",` +
                `"confidence":0.0-1.0,"summary":"short 1-line summary","extracted":{},` +
                `"suggested_reply":"concise SMS reply <=155 chars","recommend_flash":false,"escalate":false}`,
            },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (!res.ok) {
        const errTxt = await res.text().catch(() => "");
        logger?.warn?.(`[AI:${providerTag}] HTTP ${res.status}: ${errTxt.slice(0, 160)}`);
        return null;
      }
      const json: any = await res.json();
      const content = json?.choices?.[0]?.message?.content || "";
      const parsed = JSON.parse(content);
      return {
        intent: parsed.intent || fallback.intent,
        confidence: Number(parsed.confidence ?? 0.85),
        summary: String(parsed.summary || fallback.summary),
        extracted: parsed.extracted && typeof parsed.extracted === "object" ? parsed.extracted : {},
        suggested_reply: parsed.suggested_reply ? String(parsed.suggested_reply).slice(0, 300) : fallback.suggested_reply,
        recommend_flash: Boolean(parsed.recommend_flash),
        escalate: Boolean(parsed.escalate),
        provider: providerTag,
      };
    } catch (e: any) {
      logger?.warn?.(`[AI:${providerTag}] Error: ${e?.message}`);
      return null;
    }
  }

  /**
   * Calls DeepSeek primary -> OpenAI-Compatible secondary failover -> Built-in Heuristic + Live DB Lookup.
   */
  static async analyzeWithDeepSeek(
    supabase: SupabaseClient,
    sender: string,
    body: string,
    contactRole: string = "unknown",
    logger?: any
  ): Promise<AiIntentAnalysis> {
    const liveContext = await this.lookupAfriomarketsContext(sender, body);
    const fallback = this.parseHeuristic(sender, body, liveContext);

    if (fallback.intent === "carrier_balance" || fallback.intent === "spam" || fallback.intent === "admin_oob") {
      return fallback;
    }

    const { data: cfg } = await supabase.from("gateway_ai_config").select("*").eq("id", "default").maybeSingle();
    const sysPrompt =
      cfg?.ai_system_prompt ||
      "You are Afriomarkets SMS Concierge. Reply concisely under 155 characters (1 SMS).";
    const userPrompt = `Sender: ${sender} (role=${contactRole})\nLive Afriomarkets DB context: ${liveContext || "none"}\nInbound SMS: ${body}`;

    // 1. Primary: DeepSeek API
    const dsKey = String(cfg?.deepseek_api_key || process.env.DEEPSEEK_API_KEY || "").trim();
    if (dsKey) {
      const dsBase = String(cfg?.deepseek_base_url || "https://api.deepseek.com").replace(/\/+$/, "");
      const dsModel = String(cfg?.deepseek_model || "deepseek-chat");
      const r1 = await this.callChatCompletionJson(dsBase, dsKey, dsModel, sysPrompt, userPrompt, "deepseek", fallback, logger);
      if (r1) return r1;
    }

    // 2. Secondary Failover: OpenAI-Compatible (OpenAI / Groq / OpenRouter / Gemini OpenAI-compat)
    const oaiKey = String(cfg?.openai_compat_api_key || "").trim();
    if (cfg?.openai_compat_enabled && oaiKey) {
      const oaiBase = String(cfg?.openai_compat_base_url || "https://api.openai.com/v1").replace(/\/+$/, "");
      const oaiModel = String(cfg?.openai_compat_model || "gpt-4o-mini");
      const r2 = await this.callChatCompletionJson(oaiBase, oaiKey, oaiModel, sysPrompt, userPrompt, "openai_compat", fallback, logger);
      if (r2) return r2;
    }

    return fallback;
  }

  /**
   * Full inbound SMS orchestration: resolves Managed Contact RBAC, runs DeepSeek/Heuristic analysis,
   * logs into public.gateway_sms_conversations, and optionally dispatches an AI auto-reply.
   */
  static async processInboundSms(
    supabase: SupabaseClient,
    deviceId: string,
    sender: string,
    body: string,
    rawInboundId: string | null,
    dispatchSmsFn: (to: string, text: string, flash: boolean, deviceId: string) => Promise<void>,
    logger?: any
  ): Promise<AiIntentAnalysis> {
    const digits = (sender || "").replace(/\D/g, "");
    const normPhone =
      digits.startsWith("0") && digits.length === 11
        ? "+234" + digits.slice(1)
        : digits.startsWith("234")
        ? "+" + digits
        : sender;

    const { data: contact } = await supabase
      .from("gateway_contacts")
      .select("*")
      .eq("phone_e164", normPhone)
      .maybeSingle();

    const contactRole = contact?.role || "unknown";
    const contactName = contact?.name || null;

    if (contactRole === "blocked") {
      return {
        intent: "spam",
        confidence: 1,
        summary: "Sender is blocked in Managed Contacts",
        extracted: {},
        provider: "heuristic",
      };
    }

    const analysis = await this.analyzeWithDeepSeek(supabase, normPhone, body, contactRole, logger);

    const { data: cfg } = await supabase
      .from("gateway_ai_config")
      .select("*")
      .eq("id", "default")
      .maybeSingle();

    const minConf = Number(cfg?.ai_confidence_threshold ?? 0.75);
    const isStandardPhone = digits.length >= 10;
    const shouldAutoReply =
      Boolean(cfg?.ai_auto_reply_enabled) &&
      isStandardPhone &&
      analysis.confidence >= minConf &&
      (contact ? contact.allow_ai_reply !== false : true) &&
      ["order_status", "customer_support", "vendor_onboard", "general"].includes(analysis.intent) &&
      Boolean(analysis.suggested_reply);

    const billingTier = contact?.vendor_premium_sms
      ? "vendor_premium"
      : Number(cfg?.cost_recovery_ngn_per_sms || 0) > 0 && shouldAutoReply
      ? "cost_recovery"
      : "free";

    await supabase.from("gateway_sms_conversations").insert({
      phone_e164: normPhone,
      contact_name: contactName,
      contact_role: contactRole,
      device_id: deviceId,
      direction: "inbound",
      body,
      intent: analysis.intent,
      confidence: analysis.confidence,
      ai_provider: analysis.provider,
      ai_summary: analysis.summary,
      ai_extracted: analysis.extracted || {},
      ai_reply_sent: shouldAutoReply,
      ai_reply_body: analysis.suggested_reply || null,
      billing_tier: billingTier,
      cost_ngn: shouldAutoReply ? Number(cfg?.cost_recovery_ngn_per_sms || 6) : 0,
      ticket_status: analysis.escalate ? "escalated" : shouldAutoReply ? "answered" : "open",
      raw_inbound_id: rawInboundId,
    });

    if (shouldAutoReply && analysis.suggested_reply) {
      await dispatchSmsFn(normPhone, analysis.suggested_reply, Boolean(analysis.recommend_flash), deviceId).catch(
        (e) => logger?.warn?.(`[DeepSeekAI] Auto-reply dispatch failed: ${e?.message}`)
      );
    }

    return analysis;
  }
}

export default GatewayAiIntentService;
