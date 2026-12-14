import crypto from "crypto";
import { Router } from "express";
import { wrapHandler } from "@medusajs/utils";

const DEFAULT_SALES_CHANNEL_ID = "sc_01HHMEQR8YTK2DZ7PCR6DES1R4";
const FALLBACK_FX: Record<string, number> = {
  usd: 1,
  ngn: 1367.78,
  ghs: 11.87,
  eur: 0.9121,
  gbp: 0.7634,
};

function getRows(res: any): any[] {
  if (!res) return [];
  if (Array.isArray(res)) return res;
  if (Array.isArray(res.rows)) return res.rows;
  return [];
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(13).toString("hex").toUpperCase()}`;
}

function slugifyHandle(input: string, fallback = "product"): string {
  const cleaned = String(input || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function normalizeMarketToken(raw: any): string {
  if (!raw) return "";
  const val =
    typeof raw === "string"
      ? raw
      : typeof raw === "object"
      ? raw.market_name || raw.name || raw.title || ""
      : String(raw);
  return String(val)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

interface ResolvedUserActor {
  userId: string;
  email: string;
  fullName: string;
  role: string;
  storeId: string | null;
  isSuperAdmin: boolean;
  isMarketAgent: boolean;
  allowedScopes: string[];
  assignedMarketIds: string[];
  assignedStoreIds: string[];
  metadata: Record<string, any>;
}

async function resolveActor(req: any): Promise<ResolvedUserActor | null> {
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
        `SELECT id, email, first_name, last_name, role, store_id, metadata
         FROM public."user"
         WHERE id = $1 AND deleted_at IS NULL
         LIMIT 1`,
        [userId]
      )
    );
    userRow = rows[0] || null;
  }

  if (!userRow && req.user?.email) {
    const rows = getRows(
      await manager.query(
        `SELECT id, email, first_name, last_name, role, store_id, metadata
         FROM public."user"
         WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL
         LIMIT 1`,
        [req.user.email]
      )
    );
    userRow = rows[0] || null;
  }

  if (!userRow) return null;

  const meta = userRow.metadata && typeof userRow.metadata === "object" ? userRow.metadata : {};
  if (meta.access_revoked === true) return null;

  const allowedScopes: string[] = Array.isArray(meta.allowed_scopes)
    ? meta.allowed_scopes.map((s: any) => String(s).toLowerCase())
    : [];

  const isSuperAdmin =
    Boolean(meta.is_super_admin) ||
    allowedScopes.includes("admin") ||
    (userRow.role === "admin" && !userRow.store_id && !meta.logistics_org_id);

  const isMarketAgent =
    isSuperAdmin ||
    allowedScopes.includes("market_agent") ||
    String(meta.account_type || "").toLowerCase() === "market_agent";

  const assignedMarketIds: string[] = Array.isArray(meta.assigned_market_ids)
    ? meta.assigned_market_ids.map((x: any) => String(x)).filter(Boolean)
    : [];
  const assignedStoreIds: string[] = Array.isArray(meta.assigned_store_ids)
    ? meta.assigned_store_ids.map((x: any) => String(x)).filter(Boolean)
    : [];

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
    isSuperAdmin,
    isMarketAgent,
    allowedScopes,
    assignedMarketIds,
    assignedStoreIds,
    metadata: meta,
  };
}

async function resolveAccessibleStores(manager: any, actor: ResolvedUserActor) {
  const [allStores, allMarkets] = await Promise.all([
    manager
      .query(
        `SELECT id, name, default_currency_code, metadata, created_at
         FROM public.store
         ORDER BY name ASC
         LIMIT 500`
      )
      .then(getRows),
    manager
      .query(
        `SELECT id, market_name, state, state_id
         FROM public.markets
         ORDER BY market_name ASC
         LIMIT 500`
      )
      .then(getRows)
      .catch(() => []),
  ]);

  if (actor.isSuperAdmin) {
    return { stores: allStores, markets: allMarkets };
  }

  const assignedMarketRows = allMarkets.filter((m: any) =>
    actor.assignedMarketIds.includes(String(m.id))
  );
  const assignedMarketTokens = new Set(
    assignedMarketRows.map((m: any) => normalizeMarketToken(m.market_name)).filter(Boolean)
  );
  const assignedMarketIdSet = new Set(actor.assignedMarketIds.map(String));
  const assignedStoreIdSet = new Set(actor.assignedStoreIds.map(String));
  if (actor.storeId) assignedStoreIdSet.add(String(actor.storeId));

  const matchedStores = allStores.filter((st: any) => {
    if (assignedStoreIdSet.has(String(st.id))) return true;
    if (!actor.isMarketAgent) return false;
    const sm = st.metadata && typeof st.metadata === "object" ? st.metadata : {};
    const stMarketId = String(sm.market_id || (typeof sm.market === "object" ? sm.market?.id : "") || "");
    if (stMarketId && assignedMarketIdSet.has(stMarketId)) return true;

    const stMarketToken =
      normalizeMarketToken(sm.market) ||
      normalizeMarketToken(sm.nearby_market) ||
      normalizeMarketToken(sm.custom_market);
    if (stMarketToken && assignedMarketTokens.has(stMarketToken)) return true;

    return false;
  });

  return {
    stores: matchedStores,
    markets: assignedMarketRows,
  };
}

export default function attachMarketAgentRoutes(adminRouter: Router) {
  const router = Router();

  // GET /admin/market-agent/my-stores — Stores & markets the signed-in agent/vendor/admin can upload to
  router.get(
    "/my-stores",
    wrapHandler(async (req, res) => {
      const actor = await resolveActor(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      const { stores, markets } = await resolveAccessibleStores(manager, actor);
      res.status(200).json({
        success: true,
        is_super_admin: actor.isSuperAdmin,
        is_market_agent: actor.isMarketAgent,
        assigned_market_ids: actor.assignedMarketIds,
        assigned_store_ids: actor.assignedStoreIds,
        stores,
        markets,
      });
    })
  );

  // GET /admin/market-agent/agents — SuperAdmin overview of field market agents & assignments
  router.get(
    "/agents",
    wrapHandler(async (req, res) => {
      const actor = await resolveActor(req);
      if (!actor || !actor.isSuperAdmin) {
        res.status(403).json({ message: "Super Admin clearance required." });
        return;
      }
      const manager = req.scope.resolve("manager");
      const users = getRows(
        await manager.query(
          `SELECT id, email, first_name, last_name, role, store_id, metadata, created_at
           FROM public."user"
           WHERE deleted_at IS NULL
           ORDER BY created_at DESC
           LIMIT 300`
        )
      );
      const agents = users.filter((u: any) => {
        const scopes = Array.isArray(u.metadata?.allowed_scopes)
          ? u.metadata.allowed_scopes.map((s: any) => String(s).toLowerCase())
          : [];
        return (
          scopes.includes("market_agent") ||
          String(u.metadata?.account_type || "").toLowerCase() === "market_agent"
        );
      });
      res.status(200).json({ success: true, agents });
    })
  );

  // POST /admin/market-agent/assign — SuperAdmin assigns/updates a user's Market Agent scope, markets & stores
  router.post(
    "/assign",
    wrapHandler(async (req, res) => {
      const actor = await resolveActor(req);
      if (!actor || !actor.isSuperAdmin) {
        res.status(403).json({ message: "Super Admin clearance required." });
        return;
      }
      const manager = req.scope.resolve("manager");
      const {
        user_id,
        enable = true,
        assigned_market_ids = [],
        assigned_store_ids = [],
      } = req.body || {};

      if (!user_id) {
        res.status(400).json({ message: "user_id is required" });
        return;
      }

      const uRows = getRows(
        await manager.query(
          `SELECT id, email, role, metadata FROM public."user" WHERE id = $1 LIMIT 1`,
          [user_id]
        )
      );
      if (uRows.length === 0) {
        res.status(404).json({ message: "User not found" });
        return;
      }
      const target = uRows[0];
      const existingMeta = target.metadata && typeof target.metadata === "object" ? target.metadata : {};
      const curScopes: string[] = Array.isArray(existingMeta.allowed_scopes)
        ? existingMeta.allowed_scopes.map((s: any) => String(s).toLowerCase())
        : [];

      const nextScopes = enable
        ? Array.from(new Set([...curScopes, "market_agent"]))
        : curScopes.filter((s) => s !== "market_agent");

      const nextMeta = {
        ...existingMeta,
        allowed_scopes: nextScopes,
        assigned_market_ids: Array.isArray(assigned_market_ids)
          ? Array.from(new Set(assigned_market_ids.map(String).filter(Boolean)))
          : [],
        assigned_store_ids: Array.isArray(assigned_store_ids)
          ? Array.from(new Set(assigned_store_ids.map(String).filter(Boolean)))
          : [],
        market_agent_assigned_by: actor.email,
        market_agent_updated_at: new Date().toISOString(),
      };

      const upd = getRows(
        await manager.query(
          `UPDATE public."user"
           SET metadata = $1::jsonb, updated_at = NOW()
           WHERE id = $2
           RETURNING id, email, first_name, last_name, role, store_id, metadata`,
          [JSON.stringify(nextMeta), user_id]
        )
      );

      res.status(200).json({ success: true, user: upd[0] });
    })
  );

  // POST /admin/market-agent/bulk-products — Atomic Visual Bulk Product Creation (Zero-CSV)
  router.post(
    "/bulk-products",
    wrapHandler(async (req, res) => {
      const actor = await resolveActor(req);
      if (!actor) {
        res.status(401).json({ message: "Unauthorized" });
        return;
      }
      const manager = req.scope.resolve("manager");
      const { store_id, items } = req.body || {};

      if (!store_id || typeof store_id !== "string") {
        res.status(400).json({ message: "Target store_id is required." });
        return;
      }
      if (!Array.isArray(items) || items.length === 0) {
        res.status(400).json({ message: "Provide at least one product card to upload." });
        return;
      }
      if (items.length > 60) {
        res.status(400).json({ message: "Maximum 60 products per batch. Split larger batches into 2 uploads." });
        return;
      }

      // Strict store-level RBAC check
      const { stores: allowedStores } = await resolveAccessibleStores(manager, actor);
      const targetStore = allowedStores.find((s: any) => String(s.id) === String(store_id));
      if (!targetStore) {
        res.status(403).json({
          message: "Access denied: you are not assigned to upload products for this store.",
        });
        return;
      }

      // Load active regions, live FX rates, default sales channel & default shipping profile once per batch
      const [regions, fxRows, scRows, spRows] = await Promise.all([
        manager.query(`SELECT id, currency_code FROM public.region WHERE deleted_at IS NULL`).then(getRows),
        manager.query(`SELECT currency_code, average_rate FROM public.exchange_rate`).then(getRows).catch(() => []),
        manager
          .query(`SELECT id FROM public.sales_channel WHERE id = $1 LIMIT 1`, [DEFAULT_SALES_CHANNEL_ID])
          .then(getRows),
        manager
          .query(`SELECT id FROM public.shipping_profile WHERE type = 'default' LIMIT 1`)
          .then(getRows),
      ]);

      const regionByCurr: Record<string, string> = {};
      for (const r of regions) {
        if (r?.currency_code && r?.id) {
          regionByCurr[String(r.currency_code).toLowerCase()] = r.id;
        }
      }
      const fxRate: Record<string, number> = { ...FALLBACK_FX };
      for (const r of fxRows) {
        const c = String(r?.currency_code || "").toLowerCase();
        const val = Number(r?.average_rate);
        if (c && Number.isFinite(val) && val > 0) fxRate[c] = val;
      }
      const targetCurrencies = Array.from(
        new Set(["ngn", "ghs", "usd", "gbp", "eur", ...Object.keys(regionByCurr)])
      );

      let salesChannelId = scRows[0]?.id || DEFAULT_SALES_CHANNEL_ID;
      if (!scRows[0]) {
        const anySc = getRows(await manager.query(`SELECT id FROM public.sales_channel LIMIT 1`));
        if (anySc[0]?.id) salesChannelId = anySc[0].id;
      }
      const shippingProfileId: string | null = spRows[0]?.id || null;

      const results: Array<{
        index: number;
        client_id?: string;
        success: boolean;
        product_id?: string;
        handle?: string;
        status?: string;
        error?: string;
      }> = [];

      const storeDefaultCurr = String(targetStore.default_currency_code || "ngn").toLowerCase();

      for (let i = 0; i < items.length; i++) {
        const item = items[i] || {};
        try {
          const title = String(item.title || "").trim();
          if (!title) {
            throw new Error("Product title is required");
          }

          const priceMajor = parseFloat(String(item.price_major ?? "").replace(/,/g, "").trim());
          const hasValidPrice = Number.isFinite(priceMajor) && priceMajor > 0;
          const requestedStatus = String(item.status || "published").toLowerCase() === "draft" ? "draft" : "published";
          const effectiveStatus = requestedStatus === "published" && !hasValidPrice ? "draft" : requestedStatus;
          const currencyCode = String(item.currency_code || storeDefaultCurr || "ngn").toLowerCase();
          const stockQty = Math.max(0, Math.floor(Number(item.inventory_quantity ?? 10) || 0));

          const images: string[] = Array.isArray(item.images)
            ? item.images.map((u: any) => String(u || "").trim()).filter(Boolean)
            : [];
          const thumbnail = String(item.thumbnail || images[0] || "").trim() || null;
          if (thumbnail && !images.includes(thumbnail)) {
            images.unshift(thumbnail);
          }

          const nowIso = new Date().toISOString();
          const productId = genId("prod");
          const suffix = crypto.randomBytes(2).toString("hex");
          const handle = `${slugifyHandle(title, "product")}-${suffix}`;

          const productMetadata = {
            uploaded_by_user_id: actor.userId,
            uploaded_by_email: actor.email,
            uploaded_by_name: actor.fullName,
            uploaded_via: "visual_bulk_studio",
            uploaded_as_role: actor.isSuperAdmin
              ? "admin"
              : actor.isMarketAgent
              ? "market_agent"
              : "vendor",
          };

          await manager.query(
            `INSERT INTO public.product (
               id, title, description, handle, status, is_giftcard, discountable,
               thumbnail, store_id, origin_country, metadata, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, false, true,
               $6, $7, 'NG', $8::jsonb, $9::timestamptz, $9::timestamptz
             )`,
            [
              productId,
              title,
              String(item.description || "").trim() || null,
              handle,
              effectiveStatus,
              thumbnail,
              targetStore.id,
              JSON.stringify(productMetadata),
              nowIso,
            ]
          );

          // Categories
          const categoryIds: string[] = Array.isArray(item.category_ids)
            ? item.category_ids.map(String).filter(Boolean)
            : item.category_id
            ? [String(item.category_id)]
            : [];
          for (const cid of Array.from(new Set(categoryIds))) {
            await manager.query(
              `INSERT INTO public.product_category_product (product_id, product_category_id)
               VALUES ($1, $2) ON CONFLICT DO NOTHING`,
              [productId, cid]
            );
          }

          // Images
          for (const imgUrl of images) {
            const exImg = getRows(
              await manager.query(
                `SELECT id FROM public.image WHERE url = $1 AND deleted_at IS NULL LIMIT 1`,
                [imgUrl]
              )
            );
            let imgId = exImg[0]?.id;
            if (!imgId) {
              imgId = genId("img");
              await manager.query(
                `INSERT INTO public.image (id, url, created_at, updated_at)
                 VALUES ($1, $2, $3::timestamptz, $3::timestamptz)`,
                [imgId, imgUrl, nowIso]
              );
            }
            await manager.query(
              `INSERT INTO public.product_images (product_id, image_id)
               VALUES ($1, $2) ON CONFLICT DO NOTHING`,
              [productId, imgId]
            );
          }

          // Default Variant
          const variantId = genId("variant");
          const sku = `AFR-${Date.now().toString(36).slice(-4).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
          await manager.query(
            `INSERT INTO public.product_variant (
               id, title, product_id, sku, inventory_quantity,
               allow_backorder, manage_inventory, variant_rank, created_at, updated_at
             ) VALUES (
               $1, 'Standard', $2, $3, $4,
               false, true, 0, $5::timestamptz, $5::timestamptz
             )`,
            [variantId, productId, sku, stockQty, nowIso]
          );

          // Multi-currency prices (with region_id + live FX auto-conversion — prevents NGNNaN!)
          if (hasValidPrice) {
            const anchorMinor = Math.round(priceMajor * 100);
            const anchorRate = fxRate[currencyCode] || 1;
            const usdMinor = anchorMinor / anchorRate;

            for (const curr of targetCurrencies) {
              const minorVal =
                curr === currencyCode
                  ? anchorMinor
                  : fxRate[curr]
                  ? Math.max(50, Math.round(usdMinor * fxRate[curr]))
                  : null;
              if (!minorVal || minorVal <= 0) continue;

              const maId = genId("ma");
              const regId = regionByCurr[curr] || null;
              await manager.query(
                `INSERT INTO public.money_amount (id, currency_code, amount, region_id, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz)`,
                [maId, curr, minorVal, regId, nowIso]
              );
              await manager.query(
                `INSERT INTO public.product_variant_money_amount (id, money_amount_id, variant_id, created_at, updated_at)
                 VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz)`,
                [genId("pvma"), maId, variantId, nowIso]
              );
            }
          }

          // Bind Sales Channel + Shipping Profile
          if (salesChannelId) {
            await manager.query(
              `INSERT INTO public.product_sales_channel (product_id, sales_channel_id)
               VALUES ($1, $2) ON CONFLICT DO NOTHING`,
              [productId, salesChannelId]
            );
          }
          if (shippingProfileId) {
            await manager.query(
              `INSERT INTO public.product_shipping_profile (profile_id, product_id)
               VALUES ($1, $2) ON CONFLICT DO NOTHING`,
              [shippingProfileId, productId]
            );
          }

          results.push({
            index: i,
            client_id: item.client_id,
            success: true,
            product_id: productId,
            handle,
            status: effectiveStatus,
          });
        } catch (err: any) {
          results.push({
            index: i,
            client_id: item.client_id,
            success: false,
            error: err?.message || "Failed to create product",
          });
        }
      }

      const createdCount = results.filter((r) => r.success).length;
      const failedCount = results.length - createdCount;

      res.status(200).json({
        success: createdCount > 0,
        store_id: targetStore.id,
        store_name: targetStore.name,
        created_count: createdCount,
        failed_count: failedCount,
        results,
      });
    })
  );

  adminRouter.use("/market-agent", router);
}
