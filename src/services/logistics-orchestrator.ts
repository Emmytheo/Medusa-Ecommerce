import crypto from "crypto";
import { MedusaContainer } from "@medusajs/medusa";
import CustomManualFulfillmentService from "./custom-fufillment-manual";
import EmailService from "./email-service";

export const DEFAULT_NIGERIA_REGION_ID = "reg_01J601V8NFXHB6D1FV4CHQN69H";
export const PUBLIC_STOREFRONT_BASE_URL =
  process.env.STOREFRONT_URL || "https://www.afriomarkets.com";

export type WaybillMilestoneId =
  | "created"
  | "picked_up"
  | "at_station"
  | "in_transit"
  | "out_for_delivery"
  | "delivered"
  | "completed";

export const WAYBILL_MILESTONE_ORDER: Array<{
  id: WaybillMilestoneId;
  label: string;
  dbStatus: "created" | "processing" | "delivered" | "completed";
  customerLabel: string;
}> = [
  {
    id: "created",
    label: "Waybill Created",
    dbStatus: "created",
    customerLabel: "Shipment Registered",
  },
  {
    id: "picked_up",
    label: "Picked Up at Stall",
    dbStatus: "processing",
    customerLabel: "Picked Up from Merchant",
  },
  {
    id: "at_station",
    label: "At Sorting Station",
    dbStatus: "processing",
    customerLabel: "Arrived at Sorting Hub",
  },
  {
    id: "in_transit",
    label: "In Transit",
    dbStatus: "processing",
    customerLabel: "In Transit to Destination",
  },
  {
    id: "out_for_delivery",
    label: "Out for Delivery",
    dbStatus: "processing",
    customerLabel: "Out for Delivery",
  },
  {
    id: "delivered",
    label: "Delivered to Buyer",
    dbStatus: "delivered",
    customerLabel: "Delivered",
  },
  {
    id: "completed",
    label: "POD Verified & Closed",
    dbStatus: "completed",
    customerLabel: "Delivery Confirmed",
  },
];

export interface ActorContext {
  userId: string;
  email: string;
  fullName: string;
  role: string;
  storeId?: string | null;
  logisticsOrgId?: string | null;
  isSuperAdmin: boolean;
  allowedScopes: string[];
}

function getRows(res: any): any[] {
  if (!res) return [];
  if (Array.isArray(res)) return res;
  if (Array.isArray(res.rows)) return res.rows;
  return [];
}

function normalizeStateToken(raw?: string | null): string {
  if (!raw) return "";
  const cleaned = String(raw)
    .trim()
    .replace(/[-_]+/g, " ")
    .replace(/\s+state\.?$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (
    cleaned === "fct" ||
    cleaned === "f.c.t" ||
    cleaned === "f.c.t." ||
    cleaned.includes("federal capital") ||
    cleaned.includes("abuja")
  ) {
    return "fct";
  }
  return cleaned;
}

export function generateTrackingNumber(): string {
  const token = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `AFM-TRK-${token}`;
}

export function generateSixDigitCode(): string {
  return crypto.randomInt(100000, 999999).toString();
}

export function buildPublicTrackingUrl(trackingNumber: string): string {
  const base = PUBLIC_STOREFRONT_BASE_URL.replace(/\/+$/, "");
  return `${base}/track/${encodeURIComponent(trackingNumber)}`;
}

function resolveEmailService(container: MedusaContainer): EmailService {
  for (const key of ["emailService", "emailServiceService"]) {
    try {
      const svc = container.resolve(key) as EmailService;
      if (svc) return svc;
    } catch (_) {}
  }
  let deps: any = container;
  try {
    if ((container as any).cradle) deps = (container as any).cradle;
  } catch (_) {}
  return new EmailService(deps);
}

function extractStoreOriginGeo(storeRow: any): {
  state: string;
  city: string;
  address: string;
  phone: string;
} {
  let meta: any = storeRow?.metadata || {};
  if (typeof meta === "string") {
    try {
      meta = JSON.parse(meta);
    } catch {
      meta = {};
    }
  }
  const state =
    (typeof meta?.state === "string" && meta.state) ||
    (typeof meta?.state?.name === "string" && meta.state.name) ||
    (typeof meta?.market?.state === "string" && meta.market.state) ||
    (typeof meta?.province === "string" && meta.province) ||
    "Lagos State";
  const city =
    (typeof meta?.city === "string" && meta.city) ||
    (typeof meta?.market?.city === "string" && meta.market.city) ||
    (typeof meta?.lga === "string" && meta.lga) ||
    "";
  const marketName =
    (typeof meta?.market === "string" && meta.market) ||
    (typeof meta?.market?.name === "string" && meta.market.name) ||
    (typeof meta?.market_name === "string" && meta.market_name) ||
    "";
  const address =
    (typeof meta?.full_store_address === "string" && meta.full_store_address) ||
    (typeof meta?.address === "string" && meta.address) ||
    [marketName, city, state].filter(Boolean).join(", ");
  const phone =
    (typeof meta?.phone === "string" && meta.phone) ||
    (typeof meta?.whatsapp === "string" && meta.whatsapp) ||
    "";

  return {
    state: String(state).trim(),
    city: String(city).trim(),
    address: String(address).trim(),
    phone: String(phone).trim(),
  };
}

function maskRecipientName(raw?: string | null): string {
  const s = String(raw || "").trim();
  if (!s) return "Verified Buyer";
  const parts = s.split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2) + "***";
  return `${parts[0]} ${parts[1][0]}.`;
}

export class LogisticsOrchestrator {
  static async resolveLogisticsOrgForState(
    manager: any,
    originState?: string | null,
    regionId?: string | null
  ): Promise<{
    org: any | null;
    station: any | null;
    routeStrategy: "partner_state_match" | "inhouse_fallback" | "ops_pool";
  }> {
    const activeOrgs = getRows(
      await manager.query(
        `SELECT * FROM public.logistics_orgs WHERE is_active = true ORDER BY is_inhouse ASC, id ASC`
      )
    );
    const activeStations = getRows(
      await manager.query(
        `SELECT * FROM public.collection_stations WHERE is_active = true ORDER BY id ASC`
      )
    );

    const pickStationForOrg = (orgId: number | string) => {
      const orgStations = activeStations.filter(
        (s) => String(s.logistics_org_id || s.contact_info?.logistics_org_id || "") === String(orgId)
      );
      if (orgStations.length === 0) return null;
      const targetNorm = normalizeStateToken(originState);
      if (targetNorm) {
        const stateMatch = orgStations.find(
          (s) =>
            normalizeStateToken(s.state_name || s.contact_info?.state) === targetNorm ||
            normalizeStateToken(s.city || s.contact_info?.city) === targetNorm
        );
        if (stateMatch) return stateMatch;
      }
      if (regionId) {
        const regMatch = orgStations.find((s) => s.region_id === regionId);
        if (regMatch) return regMatch;
      }
      return orgStations[0];
    };

    const targetStateNorm = normalizeStateToken(originState);
    const partnerOrgs = activeOrgs.filter((o) => !o.is_inhouse);
    const inhouseOrg = activeOrgs.find((o) => o.is_inhouse) || null;

    if (targetStateNorm) {
      const matchingPartners = partnerOrgs.filter((o) => {
        const cov: string[] = Array.isArray(o.coverage_states) ? o.coverage_states : [];
        return cov.some((st) => normalizeStateToken(st) === targetStateNorm);
      });

      if (matchingPartners.length === 1) {
        const chosen = matchingPartners[0];
        return {
          org: chosen,
          station: pickStationForOrg(chosen.id),
          routeStrategy: "partner_state_match",
        };
      }
      // If multiple partners cover the state (e.g. Lagos), check if one has a station in that exact state first, otherwise route via In-House fallback so orders never stall
      if (matchingPartners.length > 1) {
        if (inhouseOrg) {
          return {
            org: inhouseOrg,
            station: pickStationForOrg(inhouseOrg.id),
            routeStrategy: "inhouse_fallback",
          };
        }
        return {
          org: matchingPartners[0],
          station: pickStationForOrg(matchingPartners[0].id),
          routeStrategy: "partner_state_match",
        };
      }
    }

    if (inhouseOrg) {
      return {
        org: inhouseOrg,
        station: pickStationForOrg(inhouseOrg.id),
        routeStrategy: "inhouse_fallback",
      };
    }

    const fallbackOrg = activeOrgs[0] || null;
    return {
      org: fallbackOrg,
      station: fallbackOrg ? pickStationForOrg(fallbackOrg.id) : null,
      routeStrategy: "ops_pool",
    };
  }

  static async getActiveNetwork(manager: any, scopeOrgId?: string | null) {
    const orgs = getRows(
      await manager.query(
        `SELECT o.*,
                COALESCE(
                  (SELECT array_agg(lor.region_id) FROM public.logistics_org_regions lor WHERE lor.logistics_org_id = o.id),
                  '{}'::varchar[]
                ) AS region_ids
         FROM public.logistics_orgs o
         WHERE o.is_active = true
         ORDER BY o.is_inhouse DESC, o.name ASC`
      )
    );

    const stations = getRows(
      await manager.query(
        `SELECT cs.*, s.state AS resolved_state_name, r.name AS region_name
         FROM public.collection_stations cs
         LEFT JOIN public.state s ON s.id = cs.state_id
         LEFT JOIN public.region r ON r.id = cs.region_id
         WHERE cs.is_active = true
         ORDER BY cs.name ASC`
      )
    );

    // Unified real riders & logistics staff from public."user"
    const userRows = getRows(
      scopeOrgId
        ? await manager.query(
            `SELECT id, email, first_name, last_name, role, metadata
             FROM public."user"
             WHERE deleted_at IS NULL
               AND (metadata->>'logistics_org_id' = $1)
             ORDER BY first_name ASC NULLS LAST, email ASC`,
            [String(scopeOrgId)]
          )
        : await manager.query(
            `SELECT id, email, first_name, last_name, role, metadata
             FROM public."user"
             WHERE deleted_at IS NULL
               AND (
                 metadata->>'logistics_org_id' IS NOT NULL
                 OR metadata->'allowed_scopes' ? 'rider'
                 OR metadata->'allowed_scopes' ? 'logistics'
               )
             ORDER BY first_name ASC NULLS LAST, email ASC`
          )
    );

    const ridersFromUsers = userRows.map((u: any) => {
      const m = u.metadata || {};
      const fullName =
        [u.first_name, u.last_name].filter(Boolean).join(" ").trim() ||
        m.full_name ||
        u.email.split("@")[0];
      return {
        id: u.id,
        source: "user",
        user_id: u.id,
        org_id: m.logistics_org_id ? String(m.logistics_org_id) : null,
        name: fullName,
        email: u.email,
        phone: m.phone || m.whatsapp || "",
        role: m.logistics_role || (Array.isArray(m.allowed_scopes) && m.allowed_scopes.includes("rider") ? "rider" : "staff"),
      };
    });

    // Also include any active non-seed rows from public.staff
    const staffRows = getRows(
      scopeOrgId
        ? await manager.query(
            `SELECT * FROM public.staff WHERE is_active = true AND org_id = $1 ORDER BY name ASC`,
            [Number(scopeOrgId)]
          ).catch(() => [])
        : await manager.query(
            `SELECT * FROM public.staff WHERE is_active = true ORDER BY name ASC`
          ).catch(() => [])
    );

    const seenEmails = new Set(ridersFromUsers.map((r) => String(r.email || "").toLowerCase()).filter(Boolean));
    const mergedRiders = [...ridersFromUsers];
    for (const s of staffRows) {
      const sEmail = String(s.contact_info?.email || "").toLowerCase();
      if (sEmail && seenEmails.has(sEmail)) continue;
      mergedRiders.push({
        id: `staff_${s.id}`,
        source: "staff",
        user_id: s.user_id || null,
        org_id: s.org_id ? String(s.org_id) : null,
        name: s.name,
        email: sEmail || "",
        phone: s.contact_info?.phone || "",
        role: s.role || "rider",
      });
    }

    const vehicles = getRows(
      scopeOrgId
        ? await manager.query(
            `SELECT * FROM public.vehicles WHERE is_active = true AND logistics_org_id = $1 ORDER BY created_at DESC`,
            [Number(scopeOrgId)]
          ).catch(() => [])
        : await manager.query(
            `SELECT * FROM public.vehicles WHERE is_active = true ORDER BY created_at DESC LIMIT 100`
          ).catch(() => [])
    );

    return {
      orgs,
      stations,
      riders: mergedRiders,
      vehicles,
    };
  }

  static async syncOrderAndParentShipment(
    container: MedusaContainer,
    manager: any,
    orderIds: string[],
    opts: {
      trackingNumber?: string | null;
      carrier?: string | null;
      markShipped?: boolean;
      markCompleted?: boolean;
      deliveryId?: string | null;
      milestone?: string | null;
      deliveredAt?: string | null;
      completedAt?: string | null;
    }
  ) {
    const nowIso = new Date().toISOString();
    const touchedParentIds = new Set<string>();

    for (const orderId of orderIds) {
      if (!orderId) continue;
      const ordRows = getRows(
        await manager.query(`SELECT id, metadata, fulfillment_status, status FROM public."order" WHERE id = $1 LIMIT 1`, [orderId])
      );
      if (ordRows.length === 0) continue;
      const ord = ordRows[0];
      const meta = ord.metadata && typeof ord.metadata === "object" ? ord.metadata : {};
      const parentId: string | null = meta.parent || null;
      if (parentId) touchedParentIds.add(parentId);

      // Load active fulfillments for this order
      const fulRows = getRows(
        await manager.query(
          `SELECT id, shipped_at, tracking_numbers, metadata FROM public.fulfillment WHERE order_id = $1 AND canceled_at IS NULL`,
          [orderId]
        )
      );

      for (const f of fulRows) {
        const curTrackings: string[] = Array.isArray(f.tracking_numbers) ? f.tracking_numbers : [];
        const nextTrackings =
          opts.trackingNumber && !curTrackings.includes(opts.trackingNumber)
            ? [...curTrackings, opts.trackingNumber]
            : curTrackings;

        const metaPatch: Record<string, any> = {
          ...(opts.deliveryId ? { delivery_id: opts.deliveryId } : {}),
          ...(opts.trackingNumber ? { tracking_number: opts.trackingNumber, tracking_url: buildPublicTrackingUrl(opts.trackingNumber) } : {}),
          ...(opts.carrier ? { carrier: opts.carrier } : {}),
          ...(opts.milestone ? { delivery_status: opts.milestone } : {}),
          ...(opts.deliveredAt ? { delivered_at: opts.deliveredAt } : {}),
          ...(opts.completedAt ? { completed_at: opts.completedAt } : {}),
        };

        await manager.query(
          `UPDATE public.fulfillment
           SET shipped_at = CASE WHEN $1::boolean AND shipped_at IS NULL THEN $2::timestamptz ELSE shipped_at END,
               tracking_numbers = $3::jsonb,
               metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb,
               updated_at = $2::timestamptz
           WHERE id = $5`,
          [Boolean(opts.markShipped), nowIso, JSON.stringify(nextTrackings), JSON.stringify(metaPatch), f.id]
        );

        // Also sync linked parent fulfillment directly (by explicit ID or linked_child_order_id)
        const linkedParentFulId = f.metadata?.linked_parent_fulfillment_id;
        if (linkedParentFulId) {
          await manager.query(
            `UPDATE public.fulfillment
             SET shipped_at = CASE WHEN $1::boolean AND shipped_at IS NULL THEN $2::timestamptz ELSE shipped_at END,
                 tracking_numbers = $3::jsonb,
                 metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb,
                 updated_at = $2::timestamptz
             WHERE id = $5 AND canceled_at IS NULL`,
            [Boolean(opts.markShipped), nowIso, JSON.stringify(nextTrackings), JSON.stringify(metaPatch), linkedParentFulId]
          );
        } else if (parentId) {
          await manager.query(
            `UPDATE public.fulfillment
             SET shipped_at = CASE WHEN $1::boolean AND shipped_at IS NULL THEN $2::timestamptz ELSE shipped_at END,
                 tracking_numbers = $3::jsonb,
                 metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb,
                 updated_at = $2::timestamptz
             WHERE order_id = $5
               AND canceled_at IS NULL
               AND (metadata->>'linked_child_order_id' = $6 OR metadata->>'linked_child_fulfillment_id' = $7)`,
            [
              Boolean(opts.markShipped),
              nowIso,
              JSON.stringify(nextTrackings),
              JSON.stringify(metaPatch),
              parentId,
              orderId,
              f.id,
            ]
          );
        }
      }

      // Advance order fulfillment_status & status
      if (opts.markCompleted) {
        await manager.query(
          `UPDATE public."order"
           SET fulfillment_status = 'shipped',
               status = 'completed',
               updated_at = $1::timestamptz
           WHERE id = $2 AND status != 'canceled'`,
          [nowIso, orderId]
        );
      } else if (opts.markShipped) {
        await manager.query(
          `UPDATE public."order"
           SET fulfillment_status = 'shipped',
               updated_at = $1::timestamptz
           WHERE id = $2 AND status != 'canceled'`,
          [nowIso, orderId]
        );
      }
    }

    // Recompute every affected Parent Order's aggregate fulfillment & completion status accurately across all active child orders
    for (const parentId of Array.from(touchedParentIds)) {
      const siblings = getRows(
        await manager.query(
          `SELECT id, status, fulfillment_status FROM public."order" WHERE metadata->>'parent' = $1 AND status != 'canceled'`,
          [parentId]
        )
      );
      if (siblings.length === 0) continue;

      const allCompleted = siblings.every((s) => s.status === "completed");
      const allShipped = siblings.every(
        (s) => s.fulfillment_status === "shipped" || s.status === "completed"
      );
      const someShipped = siblings.some(
        (s) =>
          s.fulfillment_status === "shipped" ||
          s.fulfillment_status === "partially_shipped" ||
          s.status === "completed"
      );
      const allFulfilled = siblings.every(
        (s) =>
          s.fulfillment_status === "fulfilled" ||
          s.fulfillment_status === "shipped" ||
          s.status === "completed"
      );
      const someFulfilled = siblings.some(
        (s) =>
          s.fulfillment_status === "fulfilled" ||
          s.fulfillment_status === "partially_fulfilled" ||
          s.fulfillment_status === "shipped" ||
          s.status === "completed"
      );

      const parentFulStatus = allShipped
        ? "shipped"
        : someShipped
        ? "partially_shipped"
        : allFulfilled
        ? "fulfilled"
        : someFulfilled
        ? "partially_fulfilled"
        : "not_fulfilled";

      if (allCompleted) {
        await manager.query(
          `UPDATE public."order"
           SET fulfillment_status = 'shipped',
               status = 'completed',
               updated_at = $1::timestamptz
           WHERE id = $2 AND status != 'canceled'`,
          [nowIso, parentId]
        );
      } else {
        await manager.query(
          `UPDATE public."order"
           SET fulfillment_status = $1,
               updated_at = $2::timestamptz
           WHERE id = $3 AND status != 'canceled'`,
          [parentFulStatus, nowIso, parentId]
        );
      }
    }
  }

  static async ensureFulfillmentForOrder(
    container: MedusaContainer,
    manager: any,
    orderId: string,
    actor: ActorContext,
    extraMeta: Record<string, any> = {}
  ): Promise<{ fulfillmentId: string; created: boolean }> {
    const existing = getRows(
      await manager.query(
        `SELECT id FROM public.fulfillment WHERE order_id = $1 AND canceled_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        [orderId]
      )
    );
    if (existing.length > 0) {
      if (Object.keys(extraMeta).length > 0) {
        await manager.query(
          `UPDATE public.fulfillment SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb, updated_at = NOW() WHERE id = $2`,
          [JSON.stringify(extraMeta), existing[0].id]
        );
      }
      return { fulfillmentId: existing[0].id, created: false };
    }

    const lineItems = getRows(
      await manager.query(
        `SELECT id, quantity, fulfilled_quantity, variant_id FROM public.line_item WHERE order_id = $1`,
        [orderId]
      )
    );
    const itemsToFulfill = lineItems
      .map((li) => ({
        item_id: li.id,
        quantity: Math.max(0, Number(li.quantity || 1) - Number(li.fulfilled_quantity || 0)),
      }))
      .filter((x) => x.quantity > 0);

    // Prefer Medusa core OrderService.createFulfillment (which automatically triggers CustomManualFulfillmentService parent sync!)
    try {
      const orderService: any = container.resolve("orderService");
      if (orderService && itemsToFulfill.length > 0) {
        await orderService.createFulfillment(orderId, itemsToFulfill, {
          metadata: {
            created_by: actor.email,
            ...extraMeta,
          },
          no_notification: true,
        });
        const createdRows = getRows(
          await manager.query(
            `SELECT id FROM public.fulfillment WHERE order_id = $1 AND canceled_at IS NULL ORDER BY created_at DESC LIMIT 1`,
            [orderId]
          )
        );
        if (createdRows.length > 0) {
          return { fulfillmentId: createdRows[0].id, created: true };
        }
      }
    } catch (coreErr: any) {
      console.warn(`[LogisticsOrchestrator] Core createFulfillment fallback for ${orderId}:`, coreErr?.message);
    }

    // Resilient DB fallback if Medusa core provider hook errored (e.g. legacy order without shipping_method)
    const fulId = `ful_${crypto.randomBytes(12).toString("hex").toUpperCase()}`;
    const nowIso = new Date().toISOString();
    await manager.query(
      `INSERT INTO public.fulfillment (id, order_id, provider_id, tracking_numbers, data, metadata, no_notification, created_at, updated_at)
       VALUES ($1, $2, 'custom-fulfillment-manual', '[]'::jsonb, '{}'::jsonb, $3::jsonb, true, $4::timestamptz, $4::timestamptz)`,
      [fulId, orderId, JSON.stringify({ created_by: actor.email, ...extraMeta }), nowIso]
    );
    for (const it of itemsToFulfill) {
      await manager.query(
        `INSERT INTO public.fulfillment_item (fulfillment_id, item_id, quantity) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [fulId, it.item_id, it.quantity]
      );
      await manager.query(
        `UPDATE public.line_item SET fulfilled_quantity = quantity, updated_at = $1::timestamptz WHERE id = $2`,
        [nowIso, it.item_id]
      );
    }
    await manager.query(
      `UPDATE public."order" SET fulfillment_status = 'fulfilled', updated_at = $1::timestamptz WHERE id = $2 AND fulfillment_status = 'not_fulfilled'`,
      [nowIso, orderId]
    );

    // Ensure bidirectional parent fulfillment link even in DB-fallback mode
    await this.ensureLinkedParentFulfillment(manager, orderId, fulId, extraMeta);

    return { fulfillmentId: fulId, created: true };
  }

  /**
   * Guarantees a child fulfillment is bidirectionally linked to a matching active fulfillment
   * on its parent order (`linked_parent_fulfillment_id` <-> `linked_child_fulfillment_id`)
   * and recomputes the parent order's aggregate `fulfillment_status`.
   */
  static async ensureLinkedParentFulfillment(
    manager: any,
    childOrderId: string,
    childFulfillmentId: string,
    extraMeta: Record<string, any> = {}
  ): Promise<string | null> {
    const ordRows = getRows(
      await manager.query(
        `SELECT id, store_id, metadata FROM public."order" WHERE id = $1 LIMIT 1`,
        [childOrderId]
      )
    );
    const childOrder = ordRows[0];
    if (!childOrder || childOrder.metadata?.type !== "childOrder" || !childOrder.metadata?.parent) {
      return null;
    }

    const parentOrderId = String(childOrder.metadata.parent);
    const childFulRows = getRows(
      await manager.query(
        `SELECT id, metadata, tracking_numbers, shipped_at FROM public.fulfillment WHERE id = $1 AND canceled_at IS NULL LIMIT 1`,
        [childFulfillmentId]
      )
    );
    const childFul = childFulRows[0];
    if (!childFul) return null;

    let parentFulId: string | null = childFul.metadata?.linked_parent_fulfillment_id || null;
    if (parentFulId) {
      const checkParent = getRows(
        await manager.query(
          `SELECT id FROM public.fulfillment WHERE id = $1 AND canceled_at IS NULL LIMIT 1`,
          [parentFulId]
        )
      );
      if (checkParent.length === 0) parentFulId = null;
    }

    if (!parentFulId) {
      const existingParent = getRows(
        await manager.query(
          `SELECT id FROM public.fulfillment
           WHERE order_id = $1
             AND canceled_at IS NULL
             AND (metadata->>'linked_child_fulfillment_id' = $2 OR metadata->>'linked_child_order_id' = $3)
           ORDER BY created_at DESC LIMIT 1`,
          [parentOrderId, childFulfillmentId, childOrderId]
        )
      );
      if (existingParent.length > 0) {
        parentFulId = existingParent[0].id;
      }
    }

    const nowIso = new Date().toISOString();
    if (!parentFulId) {
      parentFulId = `ful_${crypto.randomBytes(12).toString("hex").toUpperCase()}`;
      const parentMeta = {
        ...extraMeta,
        linked_child_order_id: childOrderId,
        linked_child_fulfillment_id: childFulfillmentId,
        linked_store_id: childOrder.store_id || null,
      };
      await manager.query(
        `INSERT INTO public.fulfillment (id, order_id, provider_id, tracking_numbers, data, metadata, shipped_at, no_notification, created_at, updated_at)
         VALUES ($1, $2, 'custom-fulfillment-manual', $3::jsonb, '{}'::jsonb, $4::jsonb, $5::timestamptz, true, $6::timestamptz, $6::timestamptz)`,
        [
          parentFulId,
          parentOrderId,
          JSON.stringify(Array.isArray(childFul.tracking_numbers) ? childFul.tracking_numbers : []),
          JSON.stringify(parentMeta),
          childFul.shipped_at || null,
          nowIso,
        ]
      );

      // Link matching parent line items proportionally
      const childItems = getRows(
        await manager.query(
          `SELECT fi.quantity, li.variant_id
           FROM public.fulfillment_item fi
           JOIN public.line_item li ON li.id = fi.item_id
           WHERE fi.fulfillment_id = $1`,
          [childFulfillmentId]
        )
      );
      const parentItems = getRows(
        await manager.query(
          `SELECT id, variant_id, quantity, fulfilled_quantity FROM public.line_item WHERE order_id = $1`,
          [parentOrderId]
        )
      );
      for (const ci of childItems) {
        const pMatch = parentItems.find(
          (pi) =>
            pi.variant_id === ci.variant_id &&
            Math.max(0, Number(pi.quantity || 0) - Number(pi.fulfilled_quantity || 0)) > 0
        );
        if (!pMatch) continue;
        const remaining = Math.max(0, Number(pMatch.quantity || 0) - Number(pMatch.fulfilled_quantity || 0));
        const qty = Math.min(Number(ci.quantity || 1), remaining);
        if (qty > 0) {
          pMatch.fulfilled_quantity = Number(pMatch.fulfilled_quantity || 0) + qty;
          await manager.query(
            `INSERT INTO public.fulfillment_item (fulfillment_id, item_id, quantity) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [parentFulId, pMatch.id, qty]
          );
          await manager.query(
            `UPDATE public.line_item SET fulfilled_quantity = LEAST(quantity, COALESCE(fulfilled_quantity, 0) + $1), updated_at = $2::timestamptz WHERE id = $3`,
            [qty, nowIso, pMatch.id]
          );
        }
      }
    } else {
      await manager.query(
        `UPDATE public.fulfillment
         SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb,
             updated_at = $2::timestamptz
         WHERE id = $3`,
        [
          JSON.stringify({
            ...extraMeta,
            linked_child_order_id: childOrderId,
            linked_child_fulfillment_id: childFulfillmentId,
            linked_store_id: childOrder.store_id || null,
          }),
          nowIso,
          parentFulId,
        ]
      );
    }

    // Back-link child fulfillment to parent fulfillment
    await manager.query(
      `UPDATE public.fulfillment
       SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb,
           updated_at = $2::timestamptz
       WHERE id = $3`,
      [
        JSON.stringify({
          linked_parent_fulfillment_id: parentFulId,
          linked_parent_order_id: parentOrderId,
        }),
        nowIso,
        childFulfillmentId,
      ]
    );

    // Recompute parent order aggregate fulfillment_status
    const siblings = getRows(
      await manager.query(
        `SELECT id, status, fulfillment_status FROM public."order" WHERE metadata->>'parent' = $1 AND status != 'canceled'`,
        [parentOrderId]
      )
    );
    if (siblings.length > 0) {
      const allShipped = siblings.every((s) => s.fulfillment_status === "shipped" || s.status === "completed");
      const someShipped = siblings.some((s) => s.fulfillment_status === "shipped" || s.fulfillment_status === "partially_shipped" || s.status === "completed");
      const allFulfilled = siblings.every((s) => ["fulfilled", "shipped"].includes(s.fulfillment_status) || s.status === "completed");
      const someFulfilled = siblings.some((s) => ["fulfilled", "partially_fulfilled", "shipped", "partially_shipped"].includes(s.fulfillment_status) || s.status === "completed");
      const nextStatus = allShipped
        ? "shipped"
        : someShipped
        ? "partially_shipped"
        : allFulfilled
        ? "fulfilled"
        : someFulfilled
        ? "partially_fulfilled"
        : "not_fulfilled";
      await manager.query(
        `UPDATE public."order" SET fulfillment_status = $1, updated_at = $2::timestamptz WHERE id = $3 AND status != 'canceled'`,
        [nextStatus, nowIso, parentOrderId]
      );
    }

    return parentFulId;
  }

  static async packOrder(
    container: MedusaContainer,
    manager: any,
    orderId: string,
    actor: ActorContext,
    body: {
      create_pickup_request?: boolean;
      logistics_org_id?: number | string | null;
      collection_station_id?: number | string | null;
      note?: string;
      scheduled_window?: string;
    }
  ) {
    const ordRows = getRows(
      await manager.query(`SELECT * FROM public."order" WHERE id = $1 LIMIT 1`, [orderId])
    );
    if (ordRows.length === 0) throw new Error("Order not found");
    const ord = ordRows[0];

    if (!actor.isSuperAdmin && actor.storeId && ord.store_id && ord.store_id !== actor.storeId) {
      throw new Error("Access denied: this order belongs to another store.");
    }

    const storeRows = ord.store_id
      ? getRows(await manager.query(`SELECT * FROM public.store WHERE id = $1 LIMIT 1`, [ord.store_id]))
      : [];
    const originGeo = extractStoreOriginGeo(storeRows[0]);
    const nowIso = new Date().toISOString();

    const { fulfillmentId } = await this.ensureFulfillmentForOrder(container, manager, orderId, actor, {
      packing_status: "packed",
      packed_at: nowIso,
      packed_by: actor.email,
    });

    const parentId: string | null = ord.metadata?.parent || null;
    let pickupRequest: any = null;

    if (body.create_pickup_request !== false) {
      // Resolve Logistics Org + Collection Station (explicit choice OR smart state-based auto-routing)
      let chosenOrgId: number | null = body.logistics_org_id ? Number(body.logistics_org_id) : null;
      let chosenStationId: number | null = body.collection_station_id ? Number(body.collection_station_id) : null;
      let routeStrategy = "explicit_selection";

      if (!chosenOrgId) {
        const routed = await this.resolveLogisticsOrgForState(manager, originGeo.state, ord.region_id);
        chosenOrgId = routed.org ? Number(routed.org.id) : null;
        if (!chosenStationId && routed.station) {
          chosenStationId = Number(routed.station.id);
        }
        routeStrategy = routed.routeStrategy;
      } else if (!chosenStationId) {
        const stRows = getRows(
          await manager.query(
            `SELECT id FROM public.collection_stations WHERE is_active = true AND logistics_org_id = $1 ORDER BY id ASC LIMIT 1`,
            [chosenOrgId]
          )
        );
        if (stRows.length > 0) chosenStationId = Number(stRows[0].id);
      }

      // Check if an open pickup request already includes this order
      const existingPickups = getRows(
        await manager.query(
          `SELECT * FROM public.pickup_requests WHERE $1 = ANY(order_ids) AND status != 'processed' ORDER BY created_at DESC LIMIT 1`,
          [orderId]
        )
      );

      if (existingPickups.length > 0) {
        pickupRequest = existingPickups[0];
      } else {
        const pickupCode = generateSixDigitCode();
        const ins = getRows(
          await manager.query(
            `INSERT INTO public.pickup_requests (
               vendor_id, store_id, logistics_org_id, collection_station_id, region_id,
               status, packaged, packaged_at, processed, note,
               order_ids, parent_order_ids, fulfillment_ids,
               pickup_code, scheduled_window, origin_state, origin_city, origin_address,
               order_confirmations, requested_at, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5,
               'packaged', true, $6::timestamptz, false, $7,
               $8::varchar[], $9::text[], $10::varchar[],
               $11, $12, $13, $14, $15,
               $16::jsonb, $6::timestamptz, $6::timestamptz, $6::timestamptz
             ) RETURNING *`,
            [
              actor.userId,
              ord.store_id || actor.storeId || null,
              chosenOrgId,
              chosenStationId,
              ord.region_id || DEFAULT_NIGERIA_REGION_ID,
              nowIso,
              body.note?.trim() || `Order #${ord.display_id} packed at ${storeRows[0]?.name || "Merchant Stall"} (${routeStrategy})`,
              [orderId],
              parentId ? [parentId] : [],
              [fulfillmentId],
              pickupCode,
              body.scheduled_window || null,
              originGeo.state,
              originGeo.city || null,
              originGeo.address || null,
              JSON.stringify({ [orderId]: false }),
            ]
          )
        );
        pickupRequest = ins[0];
      }

      await manager.query(
        `UPDATE public.fulfillment
         SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb, updated_at = NOW()
         WHERE id = $2`,
        [JSON.stringify({ pickup_request_id: pickupRequest?.id }), fulfillmentId]
      );

      // Notify Logistics Partner Org via email (best-effort)
      if (chosenOrgId) {
        try {
          const orgRows = getRows(
            await manager.query(`SELECT name, contact_info FROM public.logistics_orgs WHERE id = $1 LIMIT 1`, [chosenOrgId])
          );
          const orgEmail = orgRows[0]?.contact_info?.email || orgRows[0]?.contact_info?.contact_email;
          if (orgEmail) {
            const emailService = resolveEmailService(container);
            await emailService.sendEmail({
              to: orgEmail,
              subject: `New Stall Pickup Ready (#${pickupRequest.id}) — Order #${ord.display_id}`,
              text: `A packaged stall order (#${ord.display_id}) from ${storeRows[0]?.name || "Merchant Stall"} (${originGeo.address || originGeo.state}) is ready for pickup. Pickup Code: ${pickupRequest.pickup_code || "N/A"}. Manage at https://logistics.afriomarkets.com/portal/pickups/${pickupRequest.id}`,
              html: `<div style="font-family:Arial,sans-serif;max-width:540px;margin:auto;padding:24px;border:1px solid #eae4d9;border-radius:14px;">
                <h2 style="color:#1b3a0a;margin-top:0;">New Stall Pickup Assigned (#${pickupRequest.id})</h2>
                <p><strong>Merchant:</strong> ${storeRows[0]?.name || "Verified Store"}</p>
                <p><strong>Pickup Location:</strong> ${originGeo.address || originGeo.state}</p>
                <p><strong>Order:</strong> #${ord.display_id} · <strong>Stall Pickup Code:</strong> <code style="font-size:16px;font-weight:bold;">${pickupRequest.pickup_code || "N/A"}</code></p>
                <p style="margin:22px 0;"><a href="https://logistics.afriomarkets.com/portal/pickups/${pickupRequest.id}" style="background:#344F16;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:bold;">Open Pickup Manifest</a></p>
              </div>`,
            });
          }
        } catch (_) {}
      }
    }

    return {
      order_id: orderId,
      fulfillment_id: fulfillmentId,
      pickup_request: pickupRequest,
    };
  }

  static async sendBuyerTrackingNotification(
    container: MedusaContainer,
    manager: any,
    delivery: any,
    stageTitle: string
  ) {
    try {
      const orderIds: string[] = Array.isArray(delivery.order_ids) ? delivery.order_ids : [];
      if (orderIds.length === 0) return;

      const ordRows = getRows(
        await manager.query(
          `SELECT o.id, o.display_id, o.email, o.metadata, a.first_name, a.last_name, a.phone
           FROM public."order" o
           LEFT JOIN public.address a ON a.id = o.shipping_address_id
           WHERE o.id = $1 LIMIT 1`,
          [orderIds[0]]
        )
      );
      if (ordRows.length === 0) return;
      const ord = ordRows[0];
      const buyerEmail = ord.email;
      const buyerName = [ord.first_name, ord.last_name].filter(Boolean).join(" ").trim() || "Valued Customer";
      const trackingNumber = delivery.tracking_number || `AFM-TRK-${String(delivery.id).slice(0, 8).toUpperCase()}`;
      const trackingUrl = buildPublicTrackingUrl(trackingNumber);
      const otp = delivery.handover_otp || delivery.metadata?.handover_code || null;
      const isCompleted = delivery.status === "delivered" || delivery.status === "completed";

      if (buyerEmail) {
        const emailService = resolveEmailService(container);
        await emailService.sendEmail({
          to: buyerEmail,
          subject: `${stageTitle} — Track Parcel ${trackingNumber}`,
          text: `Hi ${buyerName}, your Afriomarkets parcel (${trackingNumber}) is now: ${stageTitle}. Track live: ${trackingUrl}${otp && !isCompleted ? ` | Your 6-digit Handover OTP (share ONLY when receiving parcel): ${otp}` : ""}`,
          html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;border:1px solid #eae4d9;border-radius:16px;background:#ffffff;">
            <p style="font-size:11px;font-weight:bold;letter-spacing:1.5px;color:#E48629;text-transform:uppercase;margin:0 0 6px;">Afriomarkets Logistics Update</p>
            <h2 style="color:#152418;margin:0 0 12px;">${stageTitle}</h2>
            <p style="color:#374151;font-size:14px;">Hi ${buyerName}, your shipment <strong>${trackingNumber}</strong> (${delivery.origin_state || "Merchant Hub"} &rarr; ${delivery.dest_state || "Your Address"}) has been updated.</p>
            ${
              otp && !isCompleted
                ? `<div style="margin:18px 0;padding:16px;border-radius:12px;background:#FAF8F5;border:1px dashed #344F16;text-align:center;">
                    <div style="font-size:11px;font-weight:bold;color:#5F6E62;text-transform:uppercase;letter-spacing:1px;">Your 6-Digit Delivery Handover Code</div>
                    <div style="font-size:28px;font-weight:900;letter-spacing:6px;color:#152418;font-family:monospace;margin:6px 0;">${otp}</div>
                    <div style="font-size:12px;color:#5F6E62;">Share this code with your courier ONLY after inspecting & receiving your parcel.</div>
                  </div>`
                : ""
            }
            ${
              delivery.driver_name
                ? `<p style="font-size:13px;color:#374151;"><strong>Courier:</strong> ${delivery.driver_name}${delivery.driver_phone ? ` · ${delivery.driver_phone}` : ""}${delivery.vehicle_vin_or_plate ? ` (${delivery.vehicle_vin_or_plate})` : ""}</p>`
                : ""
            }
            <p style="margin:24px 0 8px;">
              <a href="${trackingUrl}" style="display:inline-block;background:#344F16;color:#ffffff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:14px;">Track Shipment Live</a>
            </p>
            <p style="font-size:11px;color:#6b7280;word-break:break-all;">Direct tracking link: ${trackingUrl}</p>
          </div>`,
        });
      }
    } catch (err: any) {
      console.warn("[LogisticsOrchestrator] Buyer tracking email skipped:", err?.message);
    }
  }

  static async directDispatchOrder(
    container: MedusaContainer,
    manager: any,
    orderId: string,
    actor: ActorContext,
    body: {
      logistics_org_id?: number | string | null;
      rider_user_id?: string | null;
      driver_name?: string;
      driver_phone?: string;
      vehicle_type?: string;
      vehicle_vin_or_plate?: string;
      origin_state?: string;
      origin_city?: string;
      origin_address?: string;
      dest_state?: string;
      dest_address?: string;
      delivery_mode?: string;
      note?: string;
    }
  ) {
    const ordRows = getRows(
      await manager.query(
        `SELECT o.*, a.address_1, a.address_2, a.city AS addr_city, a.province AS addr_province, a.phone AS addr_phone
         FROM public."order" o
         LEFT JOIN public.address a ON a.id = o.shipping_address_id
         WHERE o.id = $1 LIMIT 1`,
        [orderId]
      )
    );
    if (ordRows.length === 0) throw new Error("Order not found");
    const ord = ordRows[0];

    if (!actor.isSuperAdmin && actor.storeId && ord.store_id && ord.store_id !== actor.storeId) {
      throw new Error("Access denied: this order belongs to another store.");
    }

    const storeRows = ord.store_id
      ? getRows(await manager.query(`SELECT * FROM public.store WHERE id = $1 LIMIT 1`, [ord.store_id]))
      : [];
    const originGeo = extractStoreOriginGeo(storeRows[0]);

    const smRows = getRows(
      await manager.query(`SELECT price, shipping_option_id FROM public.shipping_method WHERE order_id = $1 LIMIT 1`, [orderId])
    );
    const shippingFeeMinor = Number(smRows[0]?.price || 0);

    const { fulfillmentId } = await this.ensureFulfillmentForOrder(container, manager, orderId, actor, {
      dispatch_mode: "direct_dispatch",
    });

    const trackingNumber = generateTrackingNumber();
    const handoverOtp = generateSixDigitCode();
    const nowIso = new Date().toISOString();
    const originState = body.origin_state?.trim() || originGeo.state || "Lagos State";
    const destState = body.dest_state?.trim() || ord.addr_province || originState;
    const destAddr =
      body.dest_address?.trim() ||
      [ord.address_1, ord.address_2, ord.addr_city, ord.addr_province].filter(Boolean).join(", ");
    const parentId: string | null = ord.metadata?.parent || null;

    let driverName = body.driver_name?.trim() || actor.fullName || "Merchant Direct Courier";
    let driverPhone = body.driver_phone?.trim() || originGeo.phone || "";
    if (body.rider_user_id) {
      const uRows = getRows(
        await manager.query(`SELECT first_name, last_name, email, metadata FROM public."user" WHERE id = $1 LIMIT 1`, [body.rider_user_id])
      );
      if (uRows[0]) {
        driverName = [uRows[0].first_name, uRows[0].last_name].filter(Boolean).join(" ").trim() || uRows[0].email;
        driverPhone = uRows[0].metadata?.phone || driverPhone;
      }
    }

    const routeCategory =
      normalizeStateToken(originState) === normalizeStateToken(destState)
        ? "intra_state"
        : "inter_state";

    const metadata = {
      milestone: "in_transit" as WaybillMilestoneId,
      tracking_number: trackingNumber,
      tracking_url: buildPublicTrackingUrl(trackingNumber),
      handover_code: handoverOtp,
      dispatch_type: "direct_dispatch",
      created_by: actor.email,
      note: body.note?.trim() || undefined,
      history: [
        {
          stage: "created",
          label: "Waybill Created (Direct Dispatch)",
          at: nowIso,
          actor: actor.fullName || actor.email,
        },
        {
          stage: "in_transit",
          label: "Dispatched Directly from Stall",
          at: nowIso,
          actor: actor.fullName || actor.email,
        },
      ],
    };

    const ins = getRows(
      await manager.query(
        `INSERT INTO public.deliveries (
           region_id, logistics_org_id, is_institutional_delivery, is_direct_dispatch,
           shipping_option, delivery_mode, route_category, vendor_customer_relation,
           origin_state, origin_city, origin_address,
           dest_state, dest_pickup_station_address,
           rider_user_id, driver_name, driver_phone, vehicle_type, vehicle_vin_or_plate,
           order_ids, parent_order_ids, fulfillment_ids, vendor_id,
           tracking_number, handover_otp, shipping_fee_minor, currency_code,
           status, metadata, created_at, updated_at
         ) VALUES (
           $1, $2, $3, true,
           $4, $5, $6, 'one_to_one',
           $7, $8, $9,
           $10, $11,
           $12, $13, $14, $15, $16,
           $17::varchar[], $18::text[], $19::text[], $20,
           $21, $22, $23, $24,
           'processing', $25::jsonb, $26::timestamptz, $26::timestamptz
         ) RETURNING *`,
        [
          ord.region_id || DEFAULT_NIGERIA_REGION_ID,
          body.logistics_org_id ? String(body.logistics_org_id) : null,
          Boolean(body.logistics_org_id),
          smRows[0]?.shipping_option_id || "standard",
          body.delivery_mode || "doorstep",
          routeCategory,
          originState,
          body.origin_city?.trim() || originGeo.city || null,
          body.origin_address?.trim() || originGeo.address || null,
          destState,
          destAddr || null,
          body.rider_user_id || null,
          driverName,
          driverPhone || null,
          body.vehicle_type || "Dispatch Bike",
          body.vehicle_vin_or_plate?.trim()?.toUpperCase() || null,
          [orderId],
          parentId ? [parentId] : [],
          [fulfillmentId],
          actor.userId,
          trackingNumber,
          handoverOtp,
          shippingFeeMinor,
          (ord.currency_code || "ngn").toLowerCase(),
          JSON.stringify(metadata),
          nowIso,
        ]
      )
    );
    const delivery = ins[0];

    await this.syncOrderAndParentShipment(container, manager, [orderId], {
      trackingNumber,
      carrier: driverName,
      markShipped: true,
      deliveryId: delivery.id,
      milestone: "in_transit",
    });

    await this.sendBuyerTrackingNotification(
      container,
      manager,
      delivery,
      "Your Order Is On Its Way!"
    );

    return {
      delivery,
      tracking_number: trackingNumber,
      tracking_url: buildPublicTrackingUrl(trackingNumber),
    };
  }

  static async dispatchPickupToWaybill(
    container: MedusaContainer,
    manager: any,
    pickupId: string | number,
    actor: ActorContext,
    body: {
      logistics_org_id?: number | string | null;
      origin_collection_station_id?: number | string | null;
      dest_collection_station_id?: number | string | null;
      origin_state?: string;
      origin_city?: string;
      origin_address?: string;
      dest_state?: string;
      dest_address?: string;
      rider_user_id?: string | null;
      driver_name?: string;
      driver_phone?: string;
      vehicle_id?: string | null;
      vehicle_type?: string;
      vehicle_vin_or_plate?: string;
      delivery_mode?: string;
      order_confirmations?: Record<string, boolean>;
    }
  ) {
    const pkRows = getRows(
      await manager.query(`SELECT * FROM public.pickup_requests WHERE id = $1 LIMIT 1`, [Number(pickupId)])
    );
    if (pkRows.length === 0) throw new Error("Pickup request not found");
    const pk = pkRows[0];

    const orderIds: string[] = Array.isArray(pk.order_ids) ? pk.order_ids.filter(Boolean) : [];
    const parentOrderIds: string[] = Array.isArray(pk.parent_order_ids) ? pk.parent_order_ids.filter(Boolean) : [];
    const fulfillmentIds: string[] = Array.isArray(pk.fulfillment_ids) ? pk.fulfillment_ids.filter(Boolean) : [];

    // Resolve region, dest address, parent IDs, and shipping fees from linked orders
    let resolvedRegionId = pk.region_id || DEFAULT_NIGERIA_REGION_ID;
    let resolvedDestState = body.dest_state?.trim() || "";
    let resolvedDestAddress = body.dest_address?.trim() || "";
    let shippingFeeMinor = 0;
    let currencyCode = "ngn";

    if (orderIds.length > 0) {
      const ordRows = getRows(
        await manager.query(
          `SELECT o.id, o.region_id, o.currency_code, o.metadata, a.address_1, a.address_2, a.city, a.province
           FROM public."order" o
           LEFT JOIN public.address a ON a.id = o.shipping_address_id
           WHERE o.id = ANY($1::varchar[])`,
          [orderIds]
        )
      );
      if (ordRows[0]) {
        resolvedRegionId = ordRows[0].region_id || resolvedRegionId;
        currencyCode = (ordRows[0].currency_code || "ngn").toLowerCase();
        if (!resolvedDestState && ordRows[0].province) resolvedDestState = ordRows[0].province;
        if (!resolvedDestAddress) {
          resolvedDestAddress = [ordRows[0].address_1, ordRows[0].address_2, ordRows[0].city, ordRows[0].province]
            .filter(Boolean)
            .join(", ");
        }
      }
      for (const o of ordRows) {
        if (o.metadata?.parent && !parentOrderIds.includes(o.metadata.parent)) {
          parentOrderIds.push(o.metadata.parent);
        }
        const fRes = await this.ensureFulfillmentForOrder(container, manager, o.id, actor, {
          pickup_request_id: pk.id,
        });
        if (!fulfillmentIds.includes(fRes.fulfillmentId)) {
          fulfillmentIds.push(fRes.fulfillmentId);
        }
      }

      const smRows = getRows(
        await manager.query(
          `SELECT COALESCE(SUM(price), 0)::int AS total_fee FROM public.shipping_method WHERE order_id = ANY($1::varchar[])`,
          [orderIds]
        )
      );
      shippingFeeMinor = Number(smRows[0]?.total_fee || 0);
    }

    const orgId = body.logistics_org_id
      ? String(body.logistics_org_id)
      : pk.logistics_org_id
      ? String(pk.logistics_org_id)
      : actor.logisticsOrgId || null;

    let driverName = body.driver_name?.trim() || actor.fullName || "Field Courier";
    let driverPhone = body.driver_phone?.trim() || "";
    let driverEmail = "";
    if (body.rider_user_id) {
      const uRows = getRows(
        await manager.query(`SELECT first_name, last_name, email, metadata FROM public."user" WHERE id = $1 LIMIT 1`, [body.rider_user_id])
      );
      if (uRows[0]) {
        driverName = [uRows[0].first_name, uRows[0].last_name].filter(Boolean).join(" ").trim() || uRows[0].email;
        driverPhone = uRows[0].metadata?.phone || driverPhone;
        driverEmail = uRows[0].email;
      }
    }

    let vehiclePlate = body.vehicle_vin_or_plate?.trim()?.toUpperCase() || null;
    let vehicleType = body.vehicle_type || "Dispatch Bike";
    if (body.vehicle_id) {
      const vRows = getRows(
        await manager.query(`SELECT licence_plate_number, fleet_category, make, model FROM public.vehicles WHERE id = $1 LIMIT 1`, [body.vehicle_id])
      );
      if (vRows[0]) {
        vehiclePlate = vehiclePlate || vRows[0].licence_plate_number;
        if (!body.vehicle_type && vRows[0].fleet_category) {
          vehicleType =
            vRows[0].fleet_category === "van"
              ? "Cargo Van"
              : vRows[0].fleet_category === "truck"
              ? "Line-Haul Truck"
              : "Dispatch Bike";
        }
      }
    }

    const originState = body.origin_state?.trim() || pk.origin_state || "Lagos State";
    const destState = resolvedDestState || originState;
    const trackingNumber = generateTrackingNumber();
    const handoverOtp = generateSixDigitCode();
    const nowIso = new Date().toISOString();

    const routeCategory =
      normalizeStateToken(originState) === normalizeStateToken(destState)
        ? "intra_state"
        : "inter_state";

    const metadata = {
      milestone: "picked_up" as WaybillMilestoneId,
      pickup_request_id: pk.id,
      pickup_note: pk.note || undefined,
      tracking_number: trackingNumber,
      tracking_url: buildPublicTrackingUrl(trackingNumber),
      handover_code: handoverOtp,
      driver_user_id: body.rider_user_id || undefined,
      driver_email: driverEmail || undefined,
      dispatched_by: actor.email,
      history: [
        {
          stage: "created",
          label: "Waybill Created from Stall Pickup",
          at: nowIso,
          actor: actor.fullName || actor.email,
        },
        {
          stage: "picked_up",
          label: "Picked Up at Merchant Stall",
          at: nowIso,
          actor: actor.fullName || actor.email,
        },
      ],
    };

    const ins = getRows(
      await manager.query(
        `INSERT INTO public.deliveries (
           region_id, logistics_org_id, is_institutional_delivery, is_direct_dispatch,
           shipping_option, delivery_mode, route_category, vendor_customer_relation,
           origin_state, origin_city, origin_address, origin_collection_station_id,
           dest_state, dest_collection_station_id, dest_pickup_station_address,
           vehicle, rider_user_id, driver_name, driver_phone, vehicle_type, vehicle_vin_or_plate,
           order_ids, parent_order_ids, fulfillment_ids, pickup_request_id, vendor_id,
           tracking_number, handover_otp, shipping_fee_minor, currency_code,
           status, metadata, created_at, updated_at
         ) VALUES (
           $1, $2, true, false,
           'standard', $3, $4, 'one_to_one',
           $5, $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14, $15, $16, $17,
           $18::varchar[], $19::text[], $20::text[], $21, $22,
           $23, $24, $25, $26,
           'processing', $27::jsonb, $28::timestamptz, $28::timestamptz
         ) RETURNING *`,
        [
          resolvedRegionId,
          orgId,
          body.delivery_mode || "doorstep",
          routeCategory,
          originState,
          body.origin_city?.trim() || pk.origin_city || null,
          body.origin_address?.trim() || pk.origin_address || null,
          body.origin_collection_station_id
            ? String(body.origin_collection_station_id)
            : pk.collection_station_id
            ? String(pk.collection_station_id)
            : null,
          destState,
          body.dest_collection_station_id ? String(body.dest_collection_station_id) : null,
          resolvedDestAddress || null,
          body.vehicle_id || null,
          body.rider_user_id || null,
          driverName,
          driverPhone || null,
          vehicleType,
          vehiclePlate,
          orderIds,
          parentOrderIds,
          fulfillmentIds,
          pk.vendor_id || null,
          trackingNumber,
          handoverOtp,
          shippingFeeMinor,
          currencyCode,
          JSON.stringify(metadata),
          nowIso,
        ]
      )
    );
    const delivery = ins[0];

    // Mark pickup_requests processed
    const mergedConfirmations =
      body.order_confirmations && typeof body.order_confirmations === "object"
        ? body.order_confirmations
        : orderIds.reduce<Record<string, boolean>>((acc, oid) => {
            acc[oid] = true;
            return acc;
          }, {});

    await manager.query(
      `UPDATE public.pickup_requests
       SET status = 'processed',
           processed = true,
           processed_at = $1::timestamptz,
           packaged = true,
           packaged_at = COALESCE(packaged_at, $1::timestamptz),
           assigned_rider_user_id = COALESCE($2, assigned_rider_user_id),
           order_confirmations = $3::jsonb,
           updated_at = $1::timestamptz
       WHERE id = $4`,
      [nowIso, body.rider_user_id || null, JSON.stringify(mergedConfirmations), pk.id]
    );

    if (orderIds.length > 0) {
      await this.syncOrderAndParentShipment(container, manager, orderIds, {
        trackingNumber,
        carrier: driverName,
        markShipped: true,
        deliveryId: delivery.id,
        milestone: "picked_up",
      });
    }

    await this.sendBuyerTrackingNotification(
      container,
      manager,
      delivery,
      "Parcel Picked Up from Merchant Stall"
    );

    return {
      delivery,
      tracking_number: trackingNumber,
      tracking_url: buildPublicTrackingUrl(trackingNumber),
    };
  }

  static async createStandaloneWaybill(
    container: MedusaContainer,
    manager: any,
    actor: ActorContext,
    body: {
      logistics_org_id?: number | string | null;
      origin_collection_station_id?: number | string | null;
      dest_collection_station_id?: number | string | null;
      origin_state: string;
      origin_city?: string;
      origin_address?: string;
      dest_state: string;
      dest_address?: string;
      shipping_option?: string;
      weight_kg?: number;
      estimated_shipping_ngn?: number | null;
      rider_user_id?: string | null;
      driver_name?: string;
      driver_phone?: string;
      vehicle_id?: string | null;
      vehicle_type?: string;
      vehicle_vin_or_plate?: string;
      order_ids?: string[];
      region_id?: string;
    }
  ) {
    const orderIds = Array.isArray(body.order_ids) ? body.order_ids.filter(Boolean) : [];
    const parentOrderIds: string[] = [];
    const fulfillmentIds: string[] = [];
    let resolvedRegionId = body.region_id || DEFAULT_NIGERIA_REGION_ID;
    let shippingFeeMinor = body.estimated_shipping_ngn ? Math.round(Number(body.estimated_shipping_ngn) * 100) : 0;
    let currencyCode = "ngn";

    if (orderIds.length > 0) {
      const ordRows = getRows(
        await manager.query(`SELECT id, region_id, currency_code, metadata FROM public."order" WHERE id = ANY($1::varchar[])`, [orderIds])
      );
      if (ordRows[0]) {
        resolvedRegionId = ordRows[0].region_id || resolvedRegionId;
        currencyCode = (ordRows[0].currency_code || "ngn").toLowerCase();
      }
      for (const o of ordRows) {
        if (o.metadata?.parent && !parentOrderIds.includes(o.metadata.parent)) {
          parentOrderIds.push(o.metadata.parent);
        }
        const fRes = await this.ensureFulfillmentForOrder(container, manager, o.id, actor);
        if (!fulfillmentIds.includes(fRes.fulfillmentId)) fulfillmentIds.push(fRes.fulfillmentId);
      }
      const smRows = getRows(
        await manager.query(`SELECT COALESCE(SUM(price), 0)::int AS total_fee FROM public.shipping_method WHERE order_id = ANY($1::varchar[])`, [orderIds])
      );
      if (Number(smRows[0]?.total_fee || 0) > 0) {
        shippingFeeMinor = Number(smRows[0].total_fee);
      }
    }

    let driverName = body.driver_name?.trim() || null;
    let driverPhone = body.driver_phone?.trim() || null;
    let driverEmail = "";
    if (body.rider_user_id) {
      const uRows = getRows(
        await manager.query(`SELECT first_name, last_name, email, metadata FROM public."user" WHERE id = $1 LIMIT 1`, [body.rider_user_id])
      );
      if (uRows[0]) {
        driverName = [uRows[0].first_name, uRows[0].last_name].filter(Boolean).join(" ").trim() || uRows[0].email;
        driverPhone = uRows[0].metadata?.phone || driverPhone;
        driverEmail = uRows[0].email;
      }
    }

    const trackingNumber = generateTrackingNumber();
    const handoverOtp = generateSixDigitCode();
    const nowIso = new Date().toISOString();
    const orgId = body.logistics_org_id
      ? String(body.logistics_org_id)
      : actor.logisticsOrgId || null;

    const routeCategory =
      normalizeStateToken(body.origin_state) === normalizeStateToken(body.dest_state)
        ? "intra_state"
        : "inter_state";

    const metadata = {
      milestone: "created" as WaybillMilestoneId,
      tracking_number: trackingNumber,
      tracking_url: buildPublicTrackingUrl(trackingNumber),
      handover_code: handoverOtp,
      weight_kg: Number(body.weight_kg) || 1,
      estimated_shipping_ngn: body.estimated_shipping_ngn ?? Math.round(shippingFeeMinor / 100),
      driver_user_id: body.rider_user_id || undefined,
      driver_email: driverEmail || undefined,
      created_by: actor.email,
      history: [
        {
          stage: "created",
          label: "Waybill Created",
          at: nowIso,
          actor: actor.fullName || actor.email,
        },
      ],
    };

    const ins = getRows(
      await manager.query(
        `INSERT INTO public.deliveries (
           region_id, logistics_org_id, is_institutional_delivery, is_direct_dispatch,
           shipping_option, delivery_mode, route_category, vendor_customer_relation,
           origin_state, origin_city, origin_address, origin_collection_station_id,
           dest_state, dest_collection_station_id, dest_pickup_station_address,
           vehicle, rider_user_id, driver_name, driver_phone, vehicle_type, vehicle_vin_or_plate,
           order_ids, parent_order_ids, fulfillment_ids, vendor_id,
           tracking_number, handover_otp, shipping_fee_minor, currency_code,
           status, metadata, created_at, updated_at
         ) VALUES (
           $1, $2, $3, false,
           $4, 'doorstep', $5, 'one_to_one',
           $6, $7, $8, $9,
           $10, $11, $12,
           $13, $14, $15, $16, $17, $18,
           $19::varchar[], $20::text[], $21::text[], $22,
           $23, $24, $25, $26,
           'created', $27::jsonb, $28::timestamptz, $28::timestamptz
         ) RETURNING *`,
        [
          resolvedRegionId,
          orgId,
          Boolean(orgId),
          body.shipping_option || "standard",
          routeCategory,
          body.origin_state || "Lagos State",
          body.origin_city?.trim() || null,
          body.origin_address?.trim() || null,
          body.origin_collection_station_id ? String(body.origin_collection_station_id) : null,
          body.dest_state || "FCT",
          body.dest_collection_station_id ? String(body.dest_collection_station_id) : null,
          body.dest_address?.trim() || null,
          body.vehicle_id || null,
          body.rider_user_id || null,
          driverName,
          driverPhone,
          body.vehicle_type || "Dispatch Bike",
          body.vehicle_vin_or_plate?.trim()?.toUpperCase() || null,
          orderIds.length > 0 ? orderIds : null,
          parentOrderIds.length > 0 ? parentOrderIds : null,
          fulfillmentIds.length > 0 ? fulfillmentIds : null,
          actor.storeId ? actor.userId : null,
          trackingNumber,
          handoverOtp,
          shippingFeeMinor,
          currencyCode,
          JSON.stringify(metadata),
          nowIso,
        ]
      )
    );

    const delivery = ins[0];
    if (orderIds.length > 0) {
      await this.sendBuyerTrackingNotification(container, manager, delivery, "Shipment Waybill Registered");
    }

    return {
      delivery,
      tracking_number: trackingNumber,
      tracking_url: buildPublicTrackingUrl(trackingNumber),
    };
  }

  static async advanceWaybillMilestone(
    container: MedusaContainer,
    manager: any,
    deliveryId: string,
    actor: ActorContext,
    body: {
      milestone: WaybillMilestoneId;
      handover_otp?: string;
      pod_photo_url?: string;
      pod_recipient_name?: string;
      pod_note?: string;
      admin_override?: boolean;
      override_reason?: string;
      gps?: { lat: number; lng: number; accuracy_m?: number; label?: string };
    }
  ) {
    const rows = getRows(
      await manager.query(`SELECT * FROM public.deliveries WHERE id = $1 LIMIT 1`, [deliveryId])
    );
    if (rows.length === 0) throw new Error("Delivery waybill not found");
    const del = rows[0];

    // Scope guard: only SuperAdmin, assigned Logistics Org / Rider, or the Vendor who created a direct dispatch can mutate milestones
    const canMutate =
      actor.isSuperAdmin ||
      (actor.logisticsOrgId && String(del.logistics_org_id || "") === String(actor.logisticsOrgId)) ||
      (del.rider_user_id && del.rider_user_id === actor.userId) ||
      (del.is_direct_dispatch && del.vendor_id === actor.userId);

    if (!canMutate) {
      throw new Error("Unauthorized: only assigned Logistics Hub, Rider, Direct-Dispatch Vendor, or Admin can advance this waybill.");
    }

    const targetIdx = WAYBILL_MILESTONE_ORDER.findIndex((m) => m.id === body.milestone);
    if (targetIdx < 0) throw new Error(`Invalid milestone "${body.milestone}"`);
    const targetDef = WAYBILL_MILESTONE_ORDER[targetIdx];

    const curMilestone = (del.metadata?.milestone as WaybillMilestoneId) || del.status || "created";
    const curIdx = Math.max(0, WAYBILL_MILESTONE_ORDER.findIndex((m) => m.id === curMilestone));

    if (!actor.isSuperAdmin && targetIdx < curIdx) {
      throw new Error("Milestones cannot be rolled backward once recorded.");
    }

    const nowIso = new Date().toISOString();
    const expectedOtp = String(del.handover_otp || del.metadata?.handover_code || "").trim();
    const providedOtp = String(body.handover_otp || "").trim();
    const otpMatches = Boolean(expectedOtp && providedOtp && providedOtp === expectedOtp);
    const podRecipient = (body.pod_recipient_name || del.pod_recipient_name || del.metadata?.recipient_name || "").trim();
    const podPhoto = (body.pod_photo_url || del.pod_photo_url || del.metadata?.pod_image_url || "").trim();
    const podNote = (body.pod_note || del.pod_note || del.metadata?.pod_note || "").trim();

    if (targetDef.id === "delivered" || targetDef.id === "completed") {
      if (providedOtp && expectedOtp && !otpMatches) {
        throw new Error("Buyer Handover OTP does not match this waybill.");
      }
      const hasPhotoAndName = Boolean(podPhoto && podRecipient);
      const hasPreviouslyVerified = Boolean(del.handover_verified_at || del.metadata?.handover_verified);
      const hasAdminOverride = Boolean(actor.isSuperAdmin && body.admin_override && body.override_reason?.trim());

      if (!otpMatches && !hasPhotoAndName && !hasPreviouslyVerified && !hasAdminOverride) {
        throw new Error(
          "Proof of Delivery required: enter the buyer's 6-digit Handover OTP OR provide both a POD Photo and Recipient Name (Admins may supply an override reason)."
        );
      }
    }

    const prevMeta = del.metadata && typeof del.metadata === "object" ? del.metadata : {};
    const history = Array.isArray(prevMeta.history) ? [...prevMeta.history] : [];
    const checkpoints = Array.isArray(prevMeta.gps_checkpoints) ? [...prevMeta.gps_checkpoints] : [];

    if (body.gps && Number.isFinite(body.gps.lat) && Number.isFinite(body.gps.lng)) {
      checkpoints.push({
        lat: Number(body.gps.lat.toFixed(6)),
        lng: Number(body.gps.lng.toFixed(6)),
        accuracy_m: Math.round(body.gps.accuracy_m || 0),
        label: body.gps.label || targetDef.label,
        at: nowIso,
        actor: actor.fullName || actor.email,
      });
    }

    history.push({
      stage: targetDef.id,
      label: targetDef.label,
      at: nowIso,
      actor: actor.fullName || actor.email,
      ...(otpMatches ? { verified_via: "buyer_otp" } : podPhoto && podRecipient ? { verified_via: "pod_photo_and_name" } : {}),
      ...(actor.isSuperAdmin && body.admin_override ? { admin_override_reason: body.override_reason } : {}),
    });

    const isPodStage = targetDef.id === "delivered" || targetDef.id === "completed";
    const deliveredAt = isPodStage ? del.delivered_at || nowIso : del.delivered_at || null;
    const completedAt = targetDef.id === "completed" ? nowIso : del.completed_at || null;
    const escrowReleaseAt = isPodStage
      ? del.escrow_release_at || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
      : del.escrow_release_at || null;

    const nextMeta = {
      ...prevMeta,
      milestone: targetDef.id,
      tracking_number: del.tracking_number || prevMeta.tracking_number,
      tracking_url: del.tracking_number ? buildPublicTrackingUrl(del.tracking_number) : prevMeta.tracking_url,
      recipient_name: podRecipient || prevMeta.recipient_name,
      pod_note: podNote || prevMeta.pod_note,
      pod_image_url: podPhoto || prevMeta.pod_image_url,
      handover_verified: Boolean(prevMeta.handover_verified) || otpMatches,
      delivered_at: deliveredAt,
      completed_at: completedAt,
      escrow_release_at: escrowReleaseAt,
      ...(checkpoints.length > 0 ? { gps_checkpoints: checkpoints, last_gps: checkpoints[checkpoints.length - 1] } : {}),
      updated_by: actor.email,
      history,
    };

    const updRows = getRows(
      await manager.query(
        `UPDATE public.deliveries
         SET status = $1,
             handover_verified_at = CASE WHEN $2::boolean AND handover_verified_at IS NULL THEN $3::timestamptz ELSE handover_verified_at END,
             delivered_at = COALESCE($4::timestamptz, delivered_at),
             completed_at = COALESCE($5::timestamptz, completed_at),
             escrow_release_at = COALESCE($6::timestamptz, escrow_release_at),
             pod_photo_url = COALESCE(NULLIF($7, ''), pod_photo_url),
             pod_recipient_name = COALESCE(NULLIF($8, ''), pod_recipient_name),
             pod_note = COALESCE(NULLIF($9, ''), pod_note),
             metadata = $10::jsonb,
             updated_at = $3::timestamptz
         WHERE id = $11
         RETURNING *`,
        [
          targetDef.dbStatus,
          otpMatches,
          nowIso,
          deliveredAt,
          completedAt,
          escrowReleaseAt,
          podPhoto,
          podRecipient,
          podNote,
          JSON.stringify(nextMeta),
          deliveryId,
        ]
      )
    );
    const updatedDelivery = updRows[0];

    const orderIds: string[] = Array.isArray(updatedDelivery.order_ids) ? updatedDelivery.order_ids.filter(Boolean) : [];
    const shouldMarkShipped = ["picked_up", "at_station", "in_transit", "out_for_delivery", "delivered", "completed"].includes(targetDef.id);

    if (orderIds.length > 0 && shouldMarkShipped) {
      await this.syncOrderAndParentShipment(container, manager, orderIds, {
        trackingNumber: updatedDelivery.tracking_number,
        carrier: updatedDelivery.driver_name,
        markShipped: true,
        markCompleted: isPodStage,
        deliveryId: updatedDelivery.id,
        milestone: targetDef.id,
        deliveredAt: deliveredAt ? String(deliveredAt) : null,
        completedAt: completedAt ? String(completedAt) : null,
      });
    }

    // Schedule 24h Post-POD Escrow Release on linked vendor wallet pending transactions + record Carrier Settlement Ledger!
    if (isPodStage) {
      if (orderIds.length > 0 && escrowReleaseAt) {
        await manager.query(
          `UPDATE public.wallet_account_transaction
           SET escrow_release_at = COALESCE(escrow_release_at, $1::timestamptz),
               metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
               updated_at = NOW()
           WHERE status = 'pending'
             AND type = 'credit'
             AND (metadata->>'order_id' = ANY($3::text[]))`,
          [
            escrowReleaseAt,
            JSON.stringify({
              pod_verified_at: deliveredAt || nowIso,
              delivery_id: updatedDelivery.id,
              tracking_number: updatedDelivery.tracking_number,
              escrow_stage: "pod_hold_24h",
            }),
            orderIds,
          ]
        );
      }

      // Log earned delivery fee into logistics_settlement_ledger for partner / in-house org
      if (updatedDelivery.logistics_org_id) {
        const orgIdNum = Number(updatedDelivery.logistics_org_id);
        if (Number.isFinite(orgIdNum) && orgIdNum > 0) {
          const orgRows = getRows(
            await manager.query(`SELECT commission_bps FROM public.logistics_orgs WHERE id = $1 LIMIT 1`, [orgIdNum])
          );
          const commissionBps = Number(orgRows[0]?.commission_bps || 0);
          const grossMinor = Math.max(0, Number(updatedDelivery.shipping_fee_minor || 0));
          const commissionMinor = Math.round((grossMinor * commissionBps) / 10000);
          const netMinor = Math.max(0, grossMinor - commissionMinor);
          const parentIds: string[] = Array.isArray(updatedDelivery.parent_order_ids) ? updatedDelivery.parent_order_ids : [];

          await manager.query(
            `INSERT INTO public.logistics_settlement_ledger (
               logistics_org_id, delivery_id, tracking_number, order_ids, parent_order_ids,
               amount_minor, amount_major, platform_commission_minor, net_carrier_minor,
               currency_code, status, metadata, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4::text[], $5::text[],
               $6, $7, $8, $9,
               $10, 'pending', $11::jsonb, NOW(), NOW()
             )
             ON CONFLICT (delivery_id) DO UPDATE SET
               amount_minor = EXCLUDED.amount_minor,
               amount_major = EXCLUDED.amount_major,
               net_carrier_minor = EXCLUDED.net_carrier_minor,
               updated_at = NOW()`,
            [
              orgIdNum,
              updatedDelivery.id,
              updatedDelivery.tracking_number,
              orderIds,
              parentIds,
              grossMinor,
              Number((grossMinor / 100).toFixed(2)),
              commissionMinor,
              netMinor,
              updatedDelivery.currency_code || "ngn",
              JSON.stringify({
                pod_verified_at: deliveredAt || nowIso,
                route: `${updatedDelivery.origin_state || ""} -> ${updatedDelivery.dest_state || ""}`,
              }),
            ]
          );
        }
      }
    }

    // Send buyer notifications at key customer-facing milestones
    if (["in_transit", "out_for_delivery", "delivered", "completed"].includes(targetDef.id)) {
      await this.sendBuyerTrackingNotification(
        container,
        manager,
        updatedDelivery,
        targetDef.customerLabel
      );
    }

    return {
      delivery: updatedDelivery,
      escrow_release_at: escrowReleaseAt,
    };
  }

  static async releaseDueEscrow(
    manager: any,
    opts?: { specificTxId?: string; forceImmediate?: boolean; actorEmail?: string }
  ): Promise<{ releasedCount: number; releasedIds: string[] }> {
    const dueRows = getRows(
      opts?.specificTxId
        ? await manager.query(
            `SELECT wat.*, wa.wallet_id, w.user_id, wa.currency AS acc_currency
             FROM public.wallet_account_transaction wat
             JOIN public.wallet_account wa ON wa.id = wat.wallet_account_id
             JOIN public.wallet w ON w.id = wa.wallet_id
             WHERE wat.id = $1 AND wat.status = 'pending' AND wat.type = 'credit'`,
            [opts.specificTxId]
          )
        : await manager.query(
            `SELECT wat.*, wa.wallet_id, w.user_id, wa.currency AS acc_currency
             FROM public.wallet_account_transaction wat
             JOIN public.wallet_account wa ON wa.id = wat.wallet_account_id
             JOIN public.wallet w ON w.id = wa.wallet_id
             WHERE wat.status = 'pending'
               AND wat.type = 'credit'
               AND COALESCE(wat.dispute_flag, false) = false
               AND wat.escrow_release_at IS NOT NULL
               AND wat.escrow_release_at <= NOW()
             LIMIT 100`
          )
    );

    const releasedIds: string[] = [];
    for (const row of dueRows) {
      if (row.dispute_flag && !opts?.forceImmediate) continue;
      const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
      const alreadyCredited = meta.escrow_credited_to_balance === true || meta.escrow_held === false;
      const amount = Number(row.amount || 0);
      const currency = String(row.currency || row.acc_currency || "ngn").toLowerCase();

      // Atomic transition from pending -> completed prevents any double-release race
      const updated = getRows(
        await manager.query(
          `UPDATE public.wallet_account_transaction
           SET status = 'completed',
               metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb,
               updated_at = NOW()
           WHERE id = $2 AND status = 'pending'
           RETURNING id`,
          [
            JSON.stringify({
              escrow_stage: "released",
              escrow_released_at: new Date().toISOString(),
              escrow_credited_to_balance: true,
              ...(opts?.actorEmail ? { escrow_released_by: opts.actorEmail } : { escrow_released_by: "auto_24h_sweeper" }),
            }),
            row.id,
          ]
        )
      );
      if (updated.length === 0) continue;

      if (!alreadyCredited && amount > 0) {
        await manager.query(
          `UPDATE public.wallet_account SET balance = ROUND((COALESCE(balance, 0) + $1)::numeric, 2), updated_at = NOW() WHERE id = $2`,
          [amount, row.wallet_account_id]
        );
        const wRows = getRows(
          await manager.query(`SELECT id, total_balance FROM public.wallet WHERE id = $1 LIMIT 1`, [row.wallet_id])
        );
        if (wRows[0]) {
          const tb = wRows[0].total_balance && typeof wRows[0].total_balance === "object" ? { ...wRows[0].total_balance } : {};
          tb[currency] = Number((Number(tb[currency] || 0) + amount).toFixed(2));
          await manager.query(
            `UPDATE public.wallet SET total_balance = $1::jsonb, updated_at = NOW() WHERE id = $2`,
            [JSON.stringify(tb), row.wallet_id]
          );
        }
      }

      releasedIds.push(row.id);
    }

    return { releasedCount: releasedIds.length, releasedIds };
  }

  static async registerLogisticsOrg(
    manager: any,
    actor: ActorContext,
    body: {
      name: string;
      email?: string;
      phone?: string;
      region?: string;
      state_name?: string;
      city?: string;
      address?: string;
      cac_number?: string;
      delivery_sla?: string;
      coverage_states?: string[];
      station_name?: string;
      station_address?: string;
      region_id?: string;
      fleet_summary?: { bikes?: number; vans?: number; trucks?: number };
    }
  ) {
    const cleanName = String(body.name || "").trim();
    if (!cleanName) throw new Error("Logistics organization name is required.");

    const code =
      cleanName
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 14) || `ORG-${Date.now().toString().slice(-4)}`;

    const coverageStates =
      Array.isArray(body.coverage_states) && body.coverage_states.length > 0
        ? body.coverage_states.map((s) => String(s).trim()).filter(Boolean)
        : [body.state_name || body.region || "Lagos"].map((s) => s.replace(/\s+State$/i, "").trim());

    const contactInfo = {
      email: (body.email || actor.email || "").trim().toLowerCase(),
      phone: (body.phone || "").trim(),
      region: (body.region || body.state_name || "Nigeria").trim(),
      state: (body.state_name || body.region || "Lagos State").trim(),
      address: (body.address || "").trim(),
      cac_number: (body.cac_number || "").trim(),
      delivery_sla: (body.delivery_sla || "24h Intra-State · 48-72h Inter-State").trim(),
      is_active: true,
      admin_user_id: actor.userId,
      contact_person: actor.fullName || actor.email,
      fleet_summary: {
        bikes: Number(body.fleet_summary?.bikes ?? 3),
        vans: Number(body.fleet_summary?.vans ?? 1),
        trucks: Number(body.fleet_summary?.trucks ?? 0),
      },
    };

    const orgRows = getRows(
      await manager.query(
        `INSERT INTO public.logistics_orgs (name, code, is_active, is_inhouse, coverage_states, service_modes, contact_info, created_at, updated_at)
         VALUES ($1, $2, true, false, $3::text[], ARRAY['hub_pickup','doorstep','interstate']::text[], $4::jsonb, NOW(), NOW())
         RETURNING *`,
        [cleanName, code, coverageStates, JSON.stringify(contactInfo)]
      )
    );
    const org = orgRows[0];

    const regionId = body.region_id || DEFAULT_NIGERIA_REGION_ID;
    await manager.query(
      `INSERT INTO public.logistics_org_regions (logistics_org_id, region_id, fulfillment_provider)
       VALUES ($1, $2, 'custom-fulfillment-manual')
       ON CONFLICT DO NOTHING`,
      [org.id, regionId]
    ).catch(() => {});

    // Look up matching state_id if possible
    const stateNorm = normalizeStateToken(body.state_name || coverageStates[0]);
    let stateId: string | null = null;
    if (stateNorm) {
      const stRows = getRows(
        await manager.query(`SELECT id, state FROM public.state`)
      );
      const matched = stRows.find((s) => normalizeStateToken(s.state) === stateNorm);
      if (matched) stateId = matched.id;
    }

    // Create HQ collection station
    const stationRows = getRows(
      await manager.query(
        `INSERT INTO public.collection_stations (
           name, address, region_id, state_id, logistics_org_id, is_active, city, state_name, station_type, contact_info, created_at, updated_at
         ) VALUES ($1, $2, $3, $4::uuid, $5, true, $6, $7, 'central_hub', $8::jsonb, NOW(), NOW())
         RETURNING *`,
        [
          body.station_name?.trim() || `${cleanName} Central Hub`,
          body.station_address?.trim() || body.address?.trim() || `${body.state_name || "Lagos"} Central Terminal`,
          regionId,
          stateId,
          org.id,
          body.city?.trim() || null,
          body.state_name?.trim() || null,
          JSON.stringify({
            email: contactInfo.email,
            phone: contactInfo.phone,
            city: body.city?.trim() || null,
            state: body.state_name?.trim() || null,
            logistics_org_id: Number(org.id),
            hours: "Mon–Sat · 8:00 AM – 6:30 PM",
          }),
        ]
      )
    );

    // Unlock logistics & rider scopes on the registering user without breaking existing vendor/admin scopes
    const uRows = getRows(
      await manager.query(`SELECT id, metadata FROM public."user" WHERE id = $1 LIMIT 1`, [actor.userId])
    );
    if (uRows[0]) {
      const existingMeta = uRows[0].metadata && typeof uRows[0].metadata === "object" ? uRows[0].metadata : {};
      const existingScopes = Array.isArray(existingMeta.allowed_scopes) ? existingMeta.allowed_scopes : ["vendor"];
      const nextMeta = {
        ...existingMeta,
        logistics_org_id: String(org.id),
        logistics_org_name: org.name,
        logistics_role: "admin",
        allowed_scopes: Array.from(new Set([...existingScopes, "logistics", "rider"])),
      };
      await manager.query(
        `UPDATE public."user" SET metadata = $1::jsonb, updated_at = NOW() WHERE id = $2`,
        [JSON.stringify(nextMeta), actor.userId]
      );
    }

    return {
      org,
      station: stationRows[0] || null,
    };
  }

  static async getPublicTracking(manager: any, rawCode: string) {
    const code = String(rawCode || "").trim();
    if (!code) return null;

    const rows = getRows(
      await manager.query(
        `SELECT d.*, o.name AS logistics_org_name, o.contact_info AS logistics_org_contact,
                os.name AS origin_station_name, ds.name AS dest_station_name
         FROM public.deliveries d
         LEFT JOIN public.logistics_orgs o ON o.id::text = d.logistics_org_id
         LEFT JOIN public.collection_stations os ON os.id::text = d.origin_collection_station_id
         LEFT JOIN public.collection_stations ds ON ds.id::text = d.dest_collection_station_id
         WHERE LOWER(d.tracking_number) = LOWER($1)
            OR LOWER(d.id) = LOWER($1)
            OR LOWER(d.id) LIKE LOWER($2)
         ORDER BY d.created_at DESC
         LIMIT 1`,
        [code, `${code}%`]
      )
    );
    if (rows.length === 0) return null;
    const d = rows[0];
    const meta = d.metadata && typeof d.metadata === "object" ? d.metadata : {};
    const milestone = (meta.milestone as WaybillMilestoneId) || d.status || "created";
    const milestoneIdx = Math.max(
      0,
      WAYBILL_MILESTONE_ORDER.findIndex((m) => m.id === milestone)
    );

    const history = Array.isArray(meta.history)
      ? meta.history.map((h: any) => ({
          stage: h.stage,
          label: h.label || h.stage,
          at: h.at,
        }))
      : [];

    // Privacy-safe public payload (never expose buyer OTP or full street address publicly)
    return {
      tracking_number: d.tracking_number || `AFM-TRK-${String(d.id).slice(0, 8).toUpperCase()}`,
      tracking_url: buildPublicTrackingUrl(
        d.tracking_number || `AFM-TRK-${String(d.id).slice(0, 8).toUpperCase()}`
      ),
      delivery_id: d.id,
      status: d.status || "created",
      milestone,
      milestone_index: milestoneIdx,
      milestones: WAYBILL_MILESTONE_ORDER.map((m, i) => ({
        id: m.id,
        label: m.customerLabel,
        completed: i <= milestoneIdx,
        current: i === milestoneIdx,
      })),
      carrier_name: d.logistics_org_name || (d.is_direct_dispatch ? "Merchant Direct Courier" : "Afriomarkets Express"),
      carrier_hotline: d.logistics_org_contact?.phone || null,
      route_category: d.route_category || "inter_state",
      delivery_mode: d.delivery_mode || "doorstep",
      origin_state: d.origin_state || "Origin Hub",
      origin_city: d.origin_city || null,
      origin_station: d.origin_station_name || null,
      dest_state: d.dest_state || "Destination",
      dest_station: d.dest_station_name || null,
      vehicle_type: d.vehicle_type || "Courier",
      driver_first_name: d.driver_name ? String(d.driver_name).split(" ")[0] : null,
      last_gps: meta.last_gps
        ? { lat: meta.last_gps.lat, lng: meta.last_gps.lng, at: meta.last_gps.at, label: meta.last_gps.label }
        : null,
      pod_verified: Boolean(d.handover_verified_at || d.pod_photo_url || d.status === "completed"),
      pod_recipient_masked: d.pod_recipient_name ? maskRecipientName(d.pod_recipient_name) : null,
      delivered_at: d.delivered_at || meta.delivered_at || null,
      completed_at: d.completed_at || meta.completed_at || null,
      created_at: d.created_at,
      updated_at: d.updated_at,
      history,
    };
  }

  static async getOrderTracking(
    manager: any,
    orderId: string,
    opts?: { includeSensitiveOtp?: boolean }
  ) {
    const ordRows = getRows(
      await manager.query(
        `SELECT o.*, a.first_name, a.last_name, a.address_1, a.city, a.province, a.country_code, a.phone
         FROM public."order" o
         LEFT JOIN public.address a ON a.id = o.shipping_address_id
         WHERE o.id = $1 LIMIT 1`,
        [orderId]
      )
    );
    if (ordRows.length === 0) return null;
    const targetOrder = ordRows[0];

    // If this is a parent order, resolve all child orders; if it's a child order, inspect it directly
    const isChild = targetOrder.metadata?.type === "childOrder";
    const childOrders = isChild
      ? [targetOrder]
      : getRows(
          await manager.query(
            `SELECT o.*, s.name AS store_name
             FROM public."order" o
             LEFT JOIN public.store s ON s.id = o.store_id
             WHERE o.metadata->>'parent' = $1
             ORDER BY o.created_at ASC`,
            [orderId]
          )
        );

    const trackedOrders = childOrders.length > 0 ? childOrders : [targetOrder];
    const allOrderIds = Array.from(new Set([orderId, ...trackedOrders.map((c) => c.id)]));

    const [delivRows, pickupRows, fulRows] = await Promise.all([
      manager.query(
        `SELECT d.*, o.name AS logistics_org_name, o.contact_info AS logistics_org_contact,
                os.name AS origin_station_name, ds.name AS dest_station_name
         FROM public.deliveries d
         LEFT JOIN public.logistics_orgs o ON o.id::text = d.logistics_org_id
         LEFT JOIN public.collection_stations os ON os.id::text = d.origin_collection_station_id
         LEFT JOIN public.collection_stations ds ON ds.id::text = d.dest_collection_station_id
         WHERE d.order_ids && $1::varchar[]
            OR d.parent_order_ids && $1::text[]
         ORDER BY d.created_at DESC`,
        [allOrderIds]
      ).then(getRows),
      manager.query(
        `SELECT p.*, o.name AS logistics_org_name, cs.name AS station_name
         FROM public.pickup_requests p
         LEFT JOIN public.logistics_orgs o ON o.id = p.logistics_org_id
         LEFT JOIN public.collection_stations cs ON cs.id = p.collection_station_id
         WHERE p.order_ids && $1::varchar[]
            OR p.parent_order_ids && $1::text[]
         ORDER BY p.requested_at DESC`,
        [allOrderIds]
      ).then(getRows),
      manager.query(
        `SELECT id, order_id, shipped_at, tracking_numbers, metadata, created_at
         FROM public.fulfillment
         WHERE order_id = ANY($1::varchar[]) AND canceled_at IS NULL`,
        [allOrderIds]
      ).then(getRows),
    ]);

    const parcels = trackedOrders.map((child: any) => {
      const matchedDelivery = delivRows.find(
        (d: any) =>
          (Array.isArray(d.order_ids) && d.order_ids.includes(child.id)) ||
          (Array.isArray(d.parent_order_ids) && d.parent_order_ids.includes(orderId))
      );
      const matchedPickup = pickupRows.find(
        (p: any) =>
          (Array.isArray(p.order_ids) && p.order_ids.includes(child.id)) ||
          (Array.isArray(p.parent_order_ids) && p.parent_order_ids.includes(orderId))
      );
      const matchedFul = fulRows.find((f: any) => f.order_id === child.id);

      const dMeta = matchedDelivery?.metadata && typeof matchedDelivery.metadata === "object" ? matchedDelivery.metadata : {};
      let milestone: WaybillMilestoneId = "created";
      if (matchedDelivery) {
        milestone = (dMeta.milestone as WaybillMilestoneId) || matchedDelivery.status || "created";
      } else if (child.status === "completed") {
        milestone = "completed";
      } else if (child.fulfillment_status === "shipped") {
        milestone = "in_transit";
      } else if (matchedPickup?.packaged || matchedFul) {
        milestone = "created";
      }

      const milestoneIdx = Math.max(
        0,
        WAYBILL_MILESTONE_ORDER.findIndex((m) => m.id === milestone)
      );
      const trackingNumber =
        matchedDelivery?.tracking_number ||
        matchedFul?.tracking_numbers?.[0] ||
        null;

      return {
        child_order_id: child.id,
        child_display_id: child.display_id,
        store_id: child.store_id || null,
        store_name: child.store_name || "Afriomarkets Merchant",
        order_status: child.status,
        fulfillment_status: child.fulfillment_status,
        pickup_status: matchedPickup?.status || null,
        pickup_station: matchedPickup?.station_name || null,
        delivery_id: matchedDelivery?.id || null,
        tracking_number: trackingNumber,
        tracking_url: trackingNumber ? buildPublicTrackingUrl(trackingNumber) : null,
        carrier_name:
          matchedDelivery?.logistics_org_name ||
          matchedPickup?.logistics_org_name ||
          (matchedDelivery?.is_direct_dispatch ? "Merchant Direct Courier" : "Afriomarkets Express"),
        driver_name: matchedDelivery?.driver_name || null,
        driver_phone: matchedDelivery?.driver_phone || null,
        vehicle_type: matchedDelivery?.vehicle_type || null,
        vehicle_plate: matchedDelivery?.vehicle_vin_or_plate || null,
        origin_state: matchedDelivery?.origin_state || matchedPickup?.origin_state || null,
        dest_state: matchedDelivery?.dest_state || targetOrder.province || null,
        milestone,
        milestone_index: milestoneIdx,
        milestones: WAYBILL_MILESTONE_ORDER.map((m, i) => ({
          id: m.id,
          label: m.customerLabel,
          completed: Boolean(matchedDelivery || child.status === "completed") && i <= milestoneIdx,
          current: Boolean(matchedDelivery) && i === milestoneIdx,
        })),
        handover_otp: opts?.includeSensitiveOtp
          ? matchedDelivery?.handover_otp || dMeta.handover_code || null
          : null,
        handover_verified: Boolean(matchedDelivery?.handover_verified_at || dMeta.handover_verified),
        pod_photo_url: matchedDelivery?.pod_photo_url || dMeta.pod_image_url || null,
        pod_recipient_name: matchedDelivery?.pod_recipient_name || dMeta.recipient_name || null,
        delivered_at: matchedDelivery?.delivered_at || dMeta.delivered_at || null,
        completed_at: matchedDelivery?.completed_at || dMeta.completed_at || null,
        history: Array.isArray(dMeta.history) ? dMeta.history : [],
      };
    });

    return {
      order_id: targetOrder.id,
      display_id: targetOrder.display_id,
      status: targetOrder.status,
      fulfillment_status: targetOrder.fulfillment_status,
      payment_status: targetOrder.payment_status,
      parcel_count: parcels.length,
      parcels,
    };
  }
}

export default LogisticsOrchestrator;
