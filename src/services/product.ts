import { Lifetime } from "awilix";
import {
  ProductService as MedusaProductService,
  Product,
  User,
} from "@medusajs/medusa";
import {
  CreateProductInput as MedusaCreateProductInput,
  FindProductConfig,
  ProductSelector as MedusaProductSelector,
} from "@medusajs/medusa/dist/types/product";

type ProductSelector = {
  store_id?: string;
} & MedusaProductSelector;

type CreateProductInput = {
  store_id?: string;
} & MedusaCreateProductInput;

class ProductService extends MedusaProductService {
  static LIFE_TIME = Lifetime.SCOPED;
  protected readonly loggedInUser_: User | null;
  protected readonly container_: any;

  constructor(container, options) {
    // @ts-expect-error prefer-rest-params
    super(...arguments);
    this.container_ = container;

    try {
      this.loggedInUser_ = container.loggedInUser;
    } catch (e) {
      // avoid errors when backend first runs
    }
  }

  getLoggedInUser(): User | null {
    let user: any = this.loggedInUser_;
    if (!user && this.container_) {
      try {
        if (typeof this.container_.hasRegistration === "function" && this.container_.hasRegistration("loggedInUser")) {
          user = this.container_.resolve("loggedInUser");
        }
      } catch (e) {}
    }
    return user || null;
  }

  private async resolveCanonicalHandle(rawHandle: string): Promise<string> {
    const trimmed = String(rawHandle || "").trim();
    if (!trimmed || !this.activeManager_) return rawHandle;
    try {
      const exact = await this.activeManager_.query(
        `SELECT handle FROM public.product WHERE handle = $1 AND deleted_at IS NULL LIMIT 1`,
        [trimmed]
      );
      if (exact && exact.length > 0) return exact[0].handle;

      const norm = this.slugifyHandle(trimmed);
      const matched = await this.activeManager_.query(
        `SELECT handle FROM public.product
         WHERE deleted_at IS NULL
           AND (
             LOWER(handle) = LOWER($1)
             OR LOWER(handle) = LOWER($2)
             OR (metadata->'legacy_handles') ? $1
           )
         LIMIT 1`,
        [trimmed, norm]
      );
      return matched?.[0]?.handle || rawHandle;
    } catch {
      return rawHandle;
    }
  }

  async list(
    selector: ProductSelector,
    config?: FindProductConfig
  ): Promise<Product[]> {
    const user = this.getLoggedInUser();
    if (!selector.store_id && user?.store_id) {
      const userRole = (user.role || "").toLowerCase();
      if (userRole !== "admin") {
        selector.store_id = user.store_id;
      }
    }
    const rawHandle = (selector as any)?.handle;
    if (typeof rawHandle === "string" && rawHandle.trim()) {
      (selector as any).handle = await this.resolveCanonicalHandle(rawHandle);
    } else if (Array.isArray(rawHandle) && rawHandle.length > 0) {
      (selector as any).handle = await Promise.all(
        rawHandle.map((h: any) =>
          typeof h === "string" && h.trim() ? this.resolveCanonicalHandle(h) : h
        )
      );
    }

    config = config || ({} as FindProductConfig);
    config.select = config.select || [];
    config.select.push("store_id");

    config.relations = config.relations || [];
    config.relations.push("store");

    return await super.list(selector, config);
  }

  async listAndCount(
    selector: ProductSelector,
    config?: FindProductConfig
  ): Promise<[Product[], number]> {
    const user = this.getLoggedInUser();
    if (!selector.store_id && user?.store_id) {
      const userRole = (user.role || "").toLowerCase();
      if (userRole !== "admin") {
        selector.store_id = user.store_id;
      }
    }
    const rawHandle = (selector as any)?.handle;
    if (typeof rawHandle === "string" && rawHandle.trim()) {
      (selector as any).handle = await this.resolveCanonicalHandle(rawHandle);
    } else if (Array.isArray(rawHandle) && rawHandle.length > 0) {
      (selector as any).handle = await Promise.all(
        rawHandle.map((h: any) =>
          typeof h === "string" && h.trim() ? this.resolveCanonicalHandle(h) : h
        )
      );
    }
    config ??= {};
    if (Array.isArray(config.select) && config.select.length > 0 && !config.select.includes("store_id" as any)) {
      config.select.push("store_id" as any);
    }
    config.relations ??= [];
    if (!config.relations.includes("store")) {
      config.relations.push("store");
    }

    return await super.listAndCount(selector, config);
  }

  private hasPositiveInlinePrices(variants?: any[]): boolean {
    if (!Array.isArray(variants) || variants.length === 0) return false;
    return variants.some(
      (v) =>
        Array.isArray(v?.prices) &&
        v.prices.some((p: any) => Number(p?.amount) > 0)
    );
  }

  private async hasPositivePersistedPrices(productId: string): Promise<boolean> {
    try {
      const manager = this.activeManager_;
      if (!manager) return false;
      const rows = await manager.query(
        `SELECT COUNT(*)::int AS cnt
         FROM product_variant pv
         JOIN product_variant_money_amount pvma ON pvma.variant_id = pv.id AND pvma.deleted_at IS NULL
         JOIN money_amount ma ON ma.id = pvma.money_amount_id AND ma.deleted_at IS NULL
         WHERE pv.product_id = $1
           AND pv.deleted_at IS NULL
           AND ma.amount > 0`,
        [productId]
      );
      return Number(rows?.[0]?.cnt || 0) > 0;
    } catch (_) {
      return false;
    }
  }

  async retrieve(
    productId: string,
    config?: FindProductConfig
  ): Promise<Product> {
    config ??= {};
    config.relations ??= [];
    config.relations.push("store");

    const product = await super.retrieve(productId, config);
    const user = this.getLoggedInUser();

    if (
      product.store?.id &&
      user?.store_id &&
      product.store.id !== user.store_id
    ) {
      const userRole = (user.role || "").toLowerCase();
      if (userRole !== "admin") {
        throw new Error("Product does not exist in store.");
      }
    }

    return product;
  }

  private slugifyHandle(input?: string | null): string {
    return String(input || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64);
  }

  private cleanTitle(input?: string | null): string {
    return String(input || "").trim().replace(/\s+/g, " ");
  }

  private async ensureUniqueHandle(
    rawHandle?: string | null,
    fallbackTitle?: string | null,
    excludeProductId?: string
  ): Promise<string> {
    let base = this.slugifyHandle(rawHandle) || this.slugifyHandle(fallbackTitle) || "product";
    if (base.length < 3) base = `${base}-item`;
    const manager = this.activeManager_;
    if (!manager) return base;

    try {
      let candidate = base;
      for (let attempt = 0; attempt < 25; attempt++) {
        const rows = excludeProductId
          ? await manager.query(
              `SELECT id FROM public.product WHERE LOWER(handle) = LOWER($1) AND id <> $2 LIMIT 1`,
              [candidate, excludeProductId]
            )
          : await manager.query(
              `SELECT id FROM public.product WHERE LOWER(handle) = LOWER($1) LIMIT 1`,
              [candidate]
            );
        if (!rows || rows.length === 0) return candidate;
        candidate = attempt < 10 ? `${base}-${attempt + 2}` : `${base}-${Math.random().toString(36).slice(2, 6)}`;
      }
      return `${base}-${Date.now().toString(36).slice(-4)}`;
    } catch {
      return base;
    }
  }

  async create(productObject: CreateProductInput): Promise<Product> {
    const user = this.getLoggedInUser();
    if (!productObject.store_id && user?.store_id) {
      productObject.store_id = user.store_id;
    }
    if (!productObject.store_id) {
      throw new Error("Store ID is required to create a product.");
    }
    if (user?.store_id && productObject.store_id !== user.store_id) {
      const userRole = (user.role || "").toLowerCase();
      if (userRole !== "admin") {
        throw new Error("You can only create products for your own store.");
      }
    }
    productObject.title = this.cleanTitle(productObject.title);
    if (!productObject.title) {
      throw new Error("Product title is required.");
    }

    // Always normalize and deduplicate URL handle to prevent uppercase/special-char/1-char slugs
    productObject.handle = await this.ensureUniqueHandle(
      productObject.handle,
      productObject.title
    );

    // Enforce pricing before publish: any product created without at least one positive variant price is saved as draft
    if (
      String((productObject as any).status || "").toLowerCase() === "published" &&
      !this.hasPositiveInlinePrices((productObject as any).variants)
    ) {
      (productObject as any).status = "draft";
    }

    // Ensure storefront sales channel is always included so vendor products appear live online
    const defaultStorefrontSalesChannelId = "sc_01HHMEQR8YTK2DZ7PCR6DES1R4";
    const existingChannels = (productObject as any).sales_channels || [];
    const hasStorefrontChannel = existingChannels.some(
      (sc: any) => sc.id === defaultStorefrontSalesChannelId
    );
    if (!hasStorefrontChannel) {
      (productObject as any).sales_channels = [
        ...existingChannels,
        { id: defaultStorefrontSalesChannelId },
      ];
    }

    const created = await super.create(productObject);
    await this.syncMultiCurrencyRegionPrices(created.id);
    return created;
  }

  async update(productId: string, update: any): Promise<Product> {
    if (typeof update?.title === "string") {
      update.title = this.cleanTitle(update.title);
    }
    if (typeof update?.handle === "string") {
      const normalized = this.slugifyHandle(update.handle);
      if (normalized) {
        update.handle = await this.ensureUniqueHandle(normalized, update.title, productId);
      } else {
        delete update.handle;
      }
    }
    if (String(update?.status || "").toLowerCase() === "published") {
      const hasInline = this.hasPositiveInlinePrices(update?.variants);
      if (!hasInline) {
        const hasPersisted = await this.hasPositivePersistedPrices(productId);
        if (!hasPersisted) {
          update.status = "draft";
        }
      }
    }
    const updated = await super.update(productId, update);
    await this.syncMultiCurrencyRegionPrices(productId);
    return updated;
  }

  /**
   * Ensures every variant with at least one positive price has valid `money_amount`
   * rows across all active platform regions (NGN, USD, GHS, EUR, GBP) using live
   * `public.exchange_rate` values and matching `region_id`s so storefront/apps
   * never receive `calculated_price: undefined` (which previously caused `NGNNaN`).
   */
  private async syncMultiCurrencyRegionPrices(productId: string): Promise<void> {
    try {
      const manager = this.activeManager_;
      if (!manager || !productId) return;

      const [regions, fxRows, variants] = await Promise.all([
        manager.query(`SELECT id, LOWER(currency_code) AS currency_code FROM public.region WHERE deleted_at IS NULL`).catch(() => []),
        manager.query(`SELECT LOWER(currency_code) AS currency_code, average_rate FROM public.exchange_rate`).catch(() => []),
        manager.query(`SELECT id FROM public.product_variant WHERE product_id = $1 AND deleted_at IS NULL`, [productId]).catch(() => []),
      ]);

      if (!Array.isArray(variants) || variants.length === 0) return;

      const regionByCurr: Record<string, string> = {};
      for (const r of regions || []) {
        if (r?.currency_code && r?.id) regionByCurr[r.currency_code] = r.id;
      }

      const fxRate: Record<string, number> = {
        usd: 1,
        ngn: 1367.78,
        ghs: 11.87,
        eur: 0.9121,
        gbp: 0.7634,
      };
      for (const r of fxRows || []) {
        const code = String(r?.currency_code || "").toLowerCase();
        const val = Number(r?.average_rate);
        if (code && Number.isFinite(val) && val > 0) fxRate[code] = val;
      }

      const targetCurrencies = Array.from(
        new Set(["ngn", "usd", "ghs", "eur", "gbp", ...Object.keys(regionByCurr)])
      );

      for (const v of variants) {
        const existing = await manager.query(
          `SELECT ma.id, LOWER(ma.currency_code) AS curr, ma.amount, ma.region_id
           FROM public.product_variant_money_amount pvma
           JOIN public.money_amount ma ON ma.id = pvma.money_amount_id
           WHERE pvma.variant_id = $1 AND pvma.deleted_at IS NULL AND ma.deleted_at IS NULL`,
          [v.id]
        );

        const byCurr: Record<string, { id: string; curr: string; amount: number; region_id: string | null }> = {};
        for (const row of existing || []) {
          const curr = String(row.curr || "").toLowerCase();
          if (!curr) continue;
          const amt = Number(row.amount || 0);
          if (!byCurr[curr] || amt > 0) {
            byCurr[curr] = { id: row.id, curr, amount: amt, region_id: row.region_id };
          }
          if (!row.region_id && regionByCurr[curr]) {
            await manager.query(
              `UPDATE public.money_amount SET region_id = $1, updated_at = NOW() WHERE id = $2`,
              [regionByCurr[curr], row.id]
            );
          }
        }

        const base =
          (byCurr.ngn && byCurr.ngn.amount > 0 ? byCurr.ngn : null) ||
          Object.values(byCurr).find((x) => x.amount > 0);
        if (!base) continue;

        const baseRate = fxRate[base.curr] || 1;
        const usdMinor = base.amount / baseRate;

        for (const curr of targetCurrencies) {
          if (byCurr[curr] && byCurr[curr].amount > 0) continue;
          const rate = fxRate[curr];
          if (!rate) continue;
          const convertedMinor = Math.max(50, Math.round(usdMinor * rate));
          const regId = regionByCurr[curr] || null;

          if (byCurr[curr]) {
            await manager.query(
              `UPDATE public.money_amount SET amount = $1, region_id = COALESCE(region_id, $2), updated_at = NOW() WHERE id = $3`,
              [convertedMinor, regId, byCurr[curr].id]
            );
          } else {
            const randHex = () => Math.random().toString(16).slice(2, 14).toUpperCase() + Date.now().toString(36).toUpperCase();
            const maId = `ma_${randHex()}`;
            const pvmaId = `pvma_${randHex()}`;
            await manager.query(
              `INSERT INTO public.money_amount (id, currency_code, amount, region_id, created_at, updated_at)
               VALUES ($1, $2, $3, $4, NOW(), NOW())`,
              [maId, curr, convertedMinor, regId]
            );
            await manager.query(
              `INSERT INTO public.product_variant_money_amount (id, money_amount_id, variant_id, created_at, updated_at)
               VALUES ($1, $2, $3, NOW(), NOW())`,
              [pvmaId, maId, v.id]
            );
          }
        }
      }
    } catch (err) {
      console.warn("[ProductService] syncMultiCurrencyRegionPrices notice:", err);
    }
  }
}

export default ProductService;
