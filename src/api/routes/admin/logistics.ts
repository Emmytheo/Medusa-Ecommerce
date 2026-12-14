import { Router } from "express";
import { wrapHandler } from "@medusajs/utils";
import LogisticsOrchestrator, { ActorContext } from "../../../services/logistics-orchestrator";

function getRows(res: any): any[] {
  if (!res) return [];
  if (Array.isArray(res)) return res;
  if (Array.isArray(res.rows)) return res.rows;
  return [];
}

async function resolveActorContext(req: any): Promise<ActorContext | null> {
  const manager = req.scope.resolve("manager");
  let userId: string | null = null;
  try {
    const logged = req.scope.resolve("loggedInUser");
    if (logged?.id) userId = logged.id;
  } catch (_) {}

  if (!userId) {
    userId =
      req.user?.id ||
      req.user?.userId ||
      req.session?.user_id ||
      (req.headers?.["x-user-id"] as string) ||
      null;
  }

  let userRow: any = null;
  if (userId) {
    const rows = getRows(
      await manager.query(
        `SELECT id, email, first_name, last_name, role, store_id, metadata FROM public."user" WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
        [userId]
      )
    );
    userRow = rows[0] || null;
  }

  if (!userRow && req.user?.email) {
    const rows = getRows(
      await manager.query(
        `SELECT id, email, first_name, last_name, role, store_id, metadata FROM public."user" WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL LIMIT 1`,
        [req.user.email]
      )
    );
    userRow = rows[0] || null;
  }

  if (!userRow) return null;

  const meta = userRow.metadata && typeof userRow.metadata === "object" ? userRow.metadata : {};
  const allowedScopes: string[] = Array.isArray(meta.allowed_scopes) ? meta.allowed_scopes : [];
  const isSuperAdmin =
    Boolean(meta.is_super_admin) ||
    allowedScopes.includes("admin") ||
    (userRow.role === "admin" && !userRow.store_id && !meta.logistics_org_id);

  let logisticsOrgId: string | null = meta.logistics_org_id ? String(meta.logistics_org_id) : null;
  if (!logisticsOrgId) {
    const orgRows = getRows(
      await manager
        .query(
          `SELECT id FROM public.logistics_orgs WHERE is_active = true AND (contact_info->>'admin_user_id' = $1 OR LOWER(contact_info->>'email') = LOWER($2)) LIMIT 1`,
          [userRow.id, userRow.email]
        )
        .catch(() => [])
    );
    if (orgRows[0]) logisticsOrgId = String(orgRows[0].id);
  }

  const fullName =
    [userRow.first_name, userRow.last_name].filter(Boolean).join(" ").trim() ||
    meta.full_name ||
    userRow.email;

  return {
    userId: userRow.id,
    email: userRow.email,
    fullName,
    role: userRow.role || "member",
    storeId: userRow.store_id || meta.store_id || null,
    logisticsOrgId,
    isSuperAdmin,
    allowedScopes,
  };
}

let escrowSweeperStarted = false;

export default function attachLogisticsRoutes(adminRouter: Router) {
  const router = Router();

  // Start automatic 24h Post-POD Escrow Release Sweeper (every 15 minutes)
  if (!escrowSweeperStarted) {
    escrowSweeperStarted = true;
    setInterval(async () => {
      try {
        const { dataSource } = require("@medusajs/medusa/dist/loaders/database");
        if (dataSource?.isInitialized) {
          const res = await LogisticsOrchestrator.releaseDueEscrow(dataSource.manager);
          if (res.releasedCount > 0) {
            console.info(`[EscrowSweeper] Auto-released ${res.releasedCount} matured post-POD vendor credit(s).`);
          }
        }
      } catch (_) {}
    }, 15 * 60 * 1000).unref();
  }

  // GET /admin/logistics/network — Active orgs (non-dummy), stations, real user riders, fleet vehicles
  router.get(
    "/network",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      const reqOrgId = (req.query.logistics_org_id as string) || null;
      const scopeOrgId = actor.isSuperAdmin ? reqOrgId : reqOrgId || actor.logisticsOrgId || null;
      const network = await LogisticsOrchestrator.getActiveNetwork(manager, scopeOrgId);
      res.status(200).json({ success: true, ...network });
    })
  );

  // GET /admin/logistics/orders/:orderId/state — Full order logistics state (tracking, pickups, waybills, recommended org)
  router.get(
    "/orders/:orderId/state",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      const tracking = await LogisticsOrchestrator.getOrderTracking(manager, req.params.orderId, {
        includeSensitiveOtp: true,
      });
      if (!tracking) {
        res.status(404).json({ message: "Order not found" });
        return;
      }
      res.status(200).json({ success: true, tracking });
    })
  );

  // POST /admin/logistics/orders/:orderId/pack — Pack order + create real fulfillment + optional auto-routed hub pickup
  router.post(
    "/orders/:orderId/pack",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      try {
        const result = await LogisticsOrchestrator.packOrder(
          req.scope,
          manager,
          req.params.orderId,
          actor,
          req.body || {}
        );
        res.status(200).json({ success: true, ...result });
      } catch (err: any) {
        res.status(400).json({ success: false, message: err?.message || "Failed to pack order" });
      }
    })
  );

  // POST /admin/logistics/orders/:orderId/direct-dispatch — Vendor-initiated / Admin direct dispatch waybill
  router.post(
    "/orders/:orderId/direct-dispatch",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      try {
        const result = await LogisticsOrchestrator.directDispatchOrder(
          req.scope,
          manager,
          req.params.orderId,
          actor,
          req.body || {}
        );
        res.status(200).json({ success: true, ...result });
      } catch (err: any) {
        res.status(400).json({ success: false, message: err?.message || "Failed to dispatch order" });
      }
    })
  );

  // POST /admin/logistics/pickups/:id/dispatch — Convert hub pickup manifest into active courier waybill
  router.post(
    "/pickups/:id/dispatch",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      try {
        const result = await LogisticsOrchestrator.dispatchPickupToWaybill(
          req.scope,
          manager,
          req.params.id,
          actor,
          req.body || {}
        );
        res.status(200).json({ success: true, ...result });
      } catch (err: any) {
        res.status(400).json({ success: false, message: err?.message || "Failed to dispatch pickup" });
      }
    })
  );

  // POST /admin/logistics/deliveries — Create standalone or order-linked waybill safely (always sets region_id, tracking_number, OTP)
  router.post(
    "/deliveries",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      try {
        const result = await LogisticsOrchestrator.createStandaloneWaybill(
          req.scope,
          manager,
          actor,
          req.body || {}
        );
        res.status(200).json({ success: true, ...result });
      } catch (err: any) {
        res.status(400).json({ success: false, message: err?.message || "Failed to create waybill" });
      }
    })
  );

  // POST /admin/logistics/deliveries/:id/assign — Update waybill corridor, org, rider, vehicle, stations
  router.post(
    "/deliveries/:id/assign",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      const delRows = getRows(
        await manager.query(`SELECT * FROM public.deliveries WHERE id = $1 LIMIT 1`, [req.params.id])
      );
      if (delRows.length === 0) {
        res.status(404).json({ message: "Waybill not found" });
        return;
      }
      const del = delRows[0];
      const canEdit =
        actor.isSuperAdmin ||
        (actor.logisticsOrgId && String(del.logistics_org_id || "") === String(actor.logisticsOrgId)) ||
        (del.is_direct_dispatch && del.vendor_id === actor.userId);
      if (!canEdit) {
        res.status(403).json({ message: "Forbidden: cannot modify another organization's waybill." });
        return;
      }

      const b = req.body || {};
      let driverName = b.driver_name !== undefined ? String(b.driver_name || "").trim() || null : del.driver_name;
      let driverPhone = b.driver_phone !== undefined ? String(b.driver_phone || "").trim() || null : del.driver_phone;
      let driverEmail = del.metadata?.driver_email || null;

      if (b.rider_user_id) {
        const uRows = getRows(
          await manager.query(`SELECT first_name, last_name, email, metadata FROM public."user" WHERE id = $1 LIMIT 1`, [b.rider_user_id])
        );
        if (uRows[0]) {
          driverName = [uRows[0].first_name, uRows[0].last_name].filter(Boolean).join(" ").trim() || uRows[0].email;
          driverPhone = uRows[0].metadata?.phone || driverPhone;
          driverEmail = uRows[0].email;
        }
      }

      const nextMeta = {
        ...(del.metadata || {}),
        ...(b.rider_user_id ? { driver_user_id: b.rider_user_id } : {}),
        ...(driverEmail ? { driver_email: driverEmail } : {}),
        ...(b.pod_recipient_name !== undefined ? { recipient_name: b.pod_recipient_name } : {}),
        ...(b.pod_note !== undefined ? { pod_note: b.pod_note } : {}),
        ...(b.pod_photo_url !== undefined ? { pod_image_url: b.pod_photo_url } : {}),
      };

      const upd = getRows(
        await manager.query(
          `UPDATE public.deliveries
           SET logistics_org_id = COALESCE($1, logistics_org_id),
               origin_state = COALESCE($2, origin_state),
               origin_city = COALESCE($3, origin_city),
               origin_address = COALESCE($4, origin_address),
               origin_collection_station_id = COALESCE($5, origin_collection_station_id),
               dest_state = COALESCE($6, dest_state),
               dest_pickup_station_address = COALESCE($7, dest_pickup_station_address),
               dest_collection_station_id = COALESCE($8, dest_collection_station_id),
               rider_user_id = COALESCE($9, rider_user_id),
               driver_name = $10,
               driver_phone = $11,
               vehicle = COALESCE($12, vehicle),
               vehicle_type = COALESCE($13, vehicle_type),
               vehicle_vin_or_plate = COALESCE($14, vehicle_vin_or_plate),
               pod_photo_url = COALESCE(NULLIF($15, ''), pod_photo_url),
               pod_recipient_name = COALESCE(NULLIF($16, ''), pod_recipient_name),
               pod_note = COALESCE(NULLIF($17, ''), pod_note),
               metadata = $18::jsonb,
               updated_at = NOW()
           WHERE id = $19
           RETURNING *`,
          [
            b.logistics_org_id !== undefined ? (b.logistics_org_id ? String(b.logistics_org_id) : null) : null,
            b.origin_state ?? null,
            b.origin_city ?? null,
            b.origin_address ?? null,
            b.origin_collection_station_id !== undefined ? (b.origin_collection_station_id ? String(b.origin_collection_station_id) : null) : null,
            b.dest_state ?? null,
            b.dest_address ?? b.dest_pickup_station_address ?? null,
            b.dest_collection_station_id !== undefined ? (b.dest_collection_station_id ? String(b.dest_collection_station_id) : null) : null,
            b.rider_user_id ?? null,
            driverName,
            driverPhone,
            b.vehicle_id ?? null,
            b.vehicle_type ?? null,
            b.vehicle_vin_or_plate ? String(b.vehicle_vin_or_plate).trim().toUpperCase() : null,
            b.pod_photo_url || "",
            b.pod_recipient_name || "",
            b.pod_note || "",
            JSON.stringify(nextMeta),
            req.params.id,
          ]
        )
      );

      res.status(200).json({ success: true, delivery: upd[0] });
    })
  );

  // POST /admin/logistics/deliveries/:id/milestone — Advance milestone + GPS + Flexible POD + Parent sync + Escrow hold + Carrier ledger
  router.post(
    "/deliveries/:id/milestone",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      try {
        const result = await LogisticsOrchestrator.advanceWaybillMilestone(
          req.scope,
          manager,
          req.params.id,
          actor,
          req.body || {}
        );
        res.status(200).json({ success: true, ...result });
      } catch (err: any) {
        res.status(400).json({ success: false, message: err?.message || "Failed to advance milestone" });
      }
    })
  );

  // POST /admin/logistics/vehicles — Register or update a fleet vehicle safely (with FK-safe primary_region & real user driver link)
  router.post(
    "/vehicles",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      const b = req.body || {};
      const plate = String(b.licence_plate_number || "").trim().toUpperCase();
      if (!plate) {
        res.status(400).json({ message: "Licence plate number is required." });
        return;
      }

      const orgIdNum = b.logistics_org_id
        ? Number(b.logistics_org_id)
        : actor.logisticsOrgId
        ? Number(actor.logisticsOrgId)
        : null;
      if (!actor.isSuperAdmin && actor.logisticsOrgId && orgIdNum && String(orgIdNum) !== String(actor.logisticsOrgId)) {
        res.status(403).json({ message: "Forbidden: cannot manage vehicles for another organization." });
        return;
      }

      // Ensure primary_region is a valid region FK (never raw state text like 'Lagos')
      let validRegionId = "reg_01J601V8NFXHB6D1FV4CHQN69H";
      if (b.primary_region && String(b.primary_region).startsWith("reg_")) {
        validRegionId = String(b.primary_region);
      }

      let driverName = b.driver_name ? String(b.driver_name).trim() : null;
      let driverPhone = b.driver_phone ? String(b.driver_phone).trim() : null;
      if (b.driver_user_id) {
        const uRows = getRows(
          await manager.query(`SELECT first_name, last_name, email, metadata FROM public."user" WHERE id = $1 LIMIT 1`, [b.driver_user_id])
        );
        if (uRows[0]) {
          driverName = [uRows[0].first_name, uRows[0].last_name].filter(Boolean).join(" ").trim() || uRows[0].email;
          driverPhone = uRows[0].metadata?.phone || driverPhone;
        }
      }

      const fleetCat = String(b.fleet_category || "bike").toLowerCase();
      const vehType =
        b.vehicle_type ||
        (fleetCat === "van" ? "Cargo Van" : fleetCat === "truck" ? "Line-Haul Truck" : "Dispatch Bike");

      if (b.id) {
        const rows = getRows(
          await manager.query(
            `UPDATE public.vehicles
             SET licence_plate_number = $1,
                 make = $2,
                 model = $3,
                 fuel_type = $4,
                 color = $5,
                 logistics_org_id = COALESCE($6, logistics_org_id),
                 load_capacity = $7,
                 current_status = $8,
                 gps_tracking_id = $9,
                 primary_region = $10,
                 primary_state = $11,
                 fleet_category = $12,
                 vehicle_type = $13,
                 driver_user_id = $14,
                 driver_name = $15,
                 driver_phone = $16,
                 station_id = $17,
                 notes = $18,
                 is_active = true,
                 last_updated = NOW(),
                 last_updated_by = $19
             WHERE id = $20
             RETURNING *`,
            [
              plate,
              b.make || null,
              b.model || null,
              b.fuel_type || "Petrol",
              b.color || null,
              orgIdNum,
              b.load_capacity ? Number(b.load_capacity) : null,
              b.current_status || "active",
              b.gps_tracking_id || null,
              validRegionId,
              b.primary_state || (!String(b.primary_region || "").startsWith("reg_") ? b.primary_region : null) || "Lagos State",
              fleetCat,
              vehType,
              b.driver_user_id || null,
              driverName,
              driverPhone,
              b.station_id ? Number(b.station_id) : null,
              b.notes || null,
              actor.email,
              b.id,
            ]
          )
        );
        res.status(200).json({ success: true, vehicle: rows[0] });
        return;
      }

      const rows = getRows(
        await manager.query(
          `INSERT INTO public.vehicles (
             licence_plate_number, make, model, fuel_type, color,
             logistics_org_id, load_capacity, current_status, gps_tracking_id,
             primary_region, primary_state, fleet_category, vehicle_type,
             driver_user_id, driver_name, driver_phone, station_id, notes,
             is_active, created_at, last_updated, last_updated_by
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9,
             $10, $11, $12, $13,
             $14, $15, $16, $17, $18,
             true, NOW(), NOW(), $19
           ) RETURNING *`,
          [
            plate,
            b.make || null,
            b.model || null,
            b.fuel_type || "Petrol",
            b.color || null,
            orgIdNum,
            b.load_capacity ? Number(b.load_capacity) : 150,
            b.current_status || "active",
            b.gps_tracking_id || null,
            validRegionId,
            b.primary_state || (!String(b.primary_region || "").startsWith("reg_") ? b.primary_region : null) || "Lagos State",
            fleetCat,
            vehType,
            b.driver_user_id || null,
            driverName,
            driverPhone,
            b.station_id ? Number(b.station_id) : null,
            b.notes || null,
            actor.email,
          ]
        )
      );
      res.status(200).json({ success: true, vehicle: rows[0] });
    })
  );

  // DELETE /admin/logistics/vehicles/:id — Soft-archive fleet vehicle
  router.delete(
    "/vehicles/:id",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      await manager.query(
        `UPDATE public.vehicles SET is_active = false, current_status = 'inactive', last_updated = NOW(), last_updated_by = $1 WHERE id = $2`,
        [actor.email, req.params.id]
      );
      res.status(200).json({ success: true, id: req.params.id });
    })
  );

  // POST /admin/logistics/orgs/register — Full real Logistics Partner onboarding (org + region + HQ station + user scopes)
  router.post(
    "/orgs/register",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      try {
        const result = await LogisticsOrchestrator.registerLogisticsOrg(manager, actor, req.body || {});
        res.status(200).json({ success: true, ...result });
      } catch (err: any) {
        res.status(400).json({ success: false, message: err?.message || "Failed to register logistics organization" });
      }
    })
  );

  // GET /admin/logistics/settlements — Carrier Settlement Ledger (scoped to org for Logistics Partners, global for Admins)
  router.get(
    "/settlements",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      const reqOrgId = (req.query.logistics_org_id as string) || null;
      const filterOrgId = actor.isSuperAdmin ? reqOrgId : actor.logisticsOrgId;

      const rows = getRows(
        filterOrgId
          ? await manager.query(
              `SELECT l.*, o.name AS logistics_org_name
               FROM public.logistics_settlement_ledger l
               LEFT JOIN public.logistics_orgs o ON o.id = l.logistics_org_id
               WHERE l.logistics_org_id = $1
               ORDER BY l.created_at DESC
               LIMIT 150`,
              [Number(filterOrgId)]
            )
          : actor.isSuperAdmin
          ? await manager.query(
              `SELECT l.*, o.name AS logistics_org_name
               FROM public.logistics_settlement_ledger l
               LEFT JOIN public.logistics_orgs o ON o.id = l.logistics_org_id
               ORDER BY l.created_at DESC
               LIMIT 150`
            )
          : []
      );

      res.status(200).json({ success: true, settlements: rows });
    })
  );

  // POST /admin/logistics/settlements/:id/status — Admin approves or marks Carrier Settlement Paid
  router.post(
    "/settlements/:id/status",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor || !actor.isSuperAdmin) {
        res.status(403).json({ message: "Only Platform Admins can update carrier settlement status." });
        return;
      }
      const manager = req.scope.resolve("manager");
      const nextStatus = String(req.body?.status || "").toLowerCase();
      if (!["pending", "approved", "paid", "disputed"].includes(nextStatus)) {
        res.status(400).json({ message: "Invalid settlement status" });
        return;
      }
      const rows = getRows(
        await manager.query(
          `UPDATE public.logistics_settlement_ledger
           SET status = $1,
               payout_reference = COALESCE($2, payout_reference),
               notes = COALESCE($3, notes),
               settled_at = CASE WHEN $1 = 'paid' THEN NOW() ELSE settled_at END,
               updated_at = NOW()
           WHERE id = $4
           RETURNING *`,
          [nextStatus, req.body?.payout_reference || null, req.body?.notes || null, req.params.id]
        )
      );
      res.status(200).json({ success: true, settlement: rows[0] || null });
    })
  );

  // GET /admin/logistics/escrow — Inspect pending/held vendor escrow transactions
  router.get(
    "/escrow",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor || !actor.isSuperAdmin) {
        res.status(403).json({ message: "Only Platform Admins can inspect global escrow holds." });
        return;
      }
      const manager = req.scope.resolve("manager");
      const rows = getRows(
        await manager.query(
          `SELECT wat.*, wa.currency AS account_currency, w.user_id, u.email AS vendor_email, s.name AS store_name
           FROM public.wallet_account_transaction wat
           JOIN public.wallet_account wa ON wa.id = wat.wallet_account_id
           JOIN public.wallet w ON w.id = wa.wallet_id
           LEFT JOIN public."user" u ON u.id = w.user_id
           LEFT JOIN public.store s ON s.id = u.store_id
           WHERE wat.type = 'credit'
           ORDER BY CASE WHEN wat.status = 'pending' THEN 0 ELSE 1 END, wat.created_at DESC
           LIMIT 100`
        )
      );
      res.status(200).json({ success: true, escrow_entries: rows });
    })
  );

  // POST /admin/logistics/escrow/release-due — Trigger 24h post-POD escrow release sweep immediately
  router.post(
    "/escrow/release-due",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor || !actor.isSuperAdmin) {
        res.status(403).json({ message: "Only Platform Admins can trigger escrow sweeps." });
        return;
      }
      const manager = req.scope.resolve("manager");
      const result = await LogisticsOrchestrator.releaseDueEscrow(manager, { actorEmail: actor.email });
      res.status(200).json({ success: true, ...result });
    })
  );

  // POST /admin/logistics/escrow/:txId/action — Admin release / dispute / clear_dispute on a specific escrow credit
  router.post(
    "/escrow/:txId/action",
    wrapHandler(async (req, res) => {
      const actor = await resolveActorContext(req);
      if (!actor || !actor.isSuperAdmin) {
        res.status(403).json({ message: "Only Platform Admins can manage escrow disputes or manual releases." });
        return;
      }
      const manager = req.scope.resolve("manager");
      const action = String(req.body?.action || "").toLowerCase();
      if (action === "release") {
        const result = await LogisticsOrchestrator.releaseDueEscrow(manager, {
          specificTxId: req.params.txId,
          forceImmediate: true,
          actorEmail: actor.email,
        });
        res.status(200).json({ success: true, ...result });
        return;
      }
      if (action === "dispute" || action === "clear_dispute") {
        const flag = action === "dispute";
        const rows = getRows(
          await manager.query(
            `UPDATE public.wallet_account_transaction
             SET dispute_flag = $1,
                 metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
                 updated_at = NOW()
             WHERE id = $3
             RETURNING *`,
            [
              flag,
              JSON.stringify({
                dispute_flag: flag,
                dispute_reason: req.body?.reason || null,
                dispute_updated_by: actor.email,
                dispute_updated_at: new Date().toISOString(),
              }),
              req.params.txId,
            ]
          )
        );
        res.status(200).json({ success: true, transaction: rows[0] || null });
        return;
      }
      res.status(400).json({ message: "Invalid action. Expected 'release', 'dispute', or 'clear_dispute'." });
    })
  );

  adminRouter.use("/logistics", router);
}
