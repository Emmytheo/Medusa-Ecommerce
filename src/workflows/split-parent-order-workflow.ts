import {
  createStep,
  StepResponse,
  createWorkflow,
} from "@medusajs/workflows-sdk";
import { MedusaContainer } from "@medusajs/medusa/dist/types/global";
import {
  CartService,
  DraftOrderService,
  EventBusService,
  ProductVariantService,
} from "@medusajs/medusa";
import { Logger } from "winston";
import ExchangeRateService from "../services/exchange-rate";
import {
  ProductVariant,
  MoneyAmount,
  LineItem,
} from "@medusajs/medusa/dist/models";
import { ProductVariantPricesUpdateReq } from "@medusajs/medusa/dist/types/product-variant";
import DraftOrderRepository from "@medusajs/medusa/dist/repositories/draft-order";
import LineItemRepository from "@medusajs/medusa/dist/repositories/line-item";
import ShippingMethodRepository from "@medusajs/medusa/dist/repositories/shipping-method";
import OrderRepository from "src/repositories/order";
import WalletRepository from "src/repositories/wallet";
import WalletAccountRepository from "src/repositories/wallet-account";
import WalletAccountTransactionRepository from "src/repositories/wallet-account-transaction";
import { Product } from "../models/product";
import { Order } from "../models/order";
import { DraftOrderCreateProps } from "@medusajs/medusa/dist/types/draft-orders";
import { User } from "../models/user";
import { Wallet } from "src/models/wallet";
import { WalletAccount } from "src/models/wallet-account";
import { WalletAccountTransaction } from "src/models/wallet-account-transaction";
import WalletPaymentProcessorService from "src/services/wallet-payment-processor";
import { Store } from "../models/store";
import OrderService from "../services/order";
import ProductService from "../services/product";
import EmailService from "../services/email-service";
import CustomManualFulfillmentService from "../services/custom-fufillment-manual";
import LogisticsOrchestrator from "../services/logistics-orchestrator";
import UserRepository from "src/repositories/user";
import StoreRepository from "src/repositories/store";

type WorkflowOutput = {
  message: string;
};

type WorkflowInput = {
  id: string;
};

function resolveEmailService(container: MedusaContainer): EmailService {
  for (const key of ["emailService", "emailServiceService"]) {
    try {
      const svc = container.resolve(key);
      if (svc) return svc;
    } catch (_) {}
  }
  let deps: any = container;
  try {
    if (container && typeof (container as any).resolve === "function" && (container as any).cradle) {
      deps = (container as any).cradle;
    }
  } catch (_) {
    deps = container;
  }
  return new EmailService(deps);
}

async function convertCurrencyViaDb(
  manager: any,
  amountMajor: number,
  fromCurrency: string,
  toCurrency: string
): Promise<{ convertedAmount: number; targetCurrency: string; fxRate: number; converted: boolean }> {
  const from = (fromCurrency || "ngn").toLowerCase();
  const to = (toCurrency || from).toLowerCase();
  if (from === to) {
    return {
      convertedAmount: Number(amountMajor.toFixed(2)),
      targetCurrency: to,
      fxRate: 1,
      converted: true,
    };
  }

  try {
    const rows = await manager.query(
      `SELECT UPPER(currency_code) AS code, average_rate FROM public.exchange_rate WHERE UPPER(currency_code) IN ($1, $2)`,
      [from.toUpperCase(), to.toUpperCase()]
    );
    const rateMap: Record<string, number> = { USD: 1 };
    for (const r of rows || []) {
      const code = String(r.code || "").toUpperCase();
      const rate = Number(r.average_rate);
      if (code && Number.isFinite(rate) && rate > 0) {
        rateMap[code] = rate;
      }
    }
    const fromRate = rateMap[from.toUpperCase()];
    const toRate = rateMap[to.toUpperCase()];
    if (fromRate > 0 && toRate > 0) {
      const fxRate = toRate / fromRate;
      return {
        convertedAmount: Number((amountMajor * fxRate).toFixed(2)),
        targetCurrency: to,
        fxRate,
        converted: true,
      };
    }
  } catch (_) {}

  // Never credit an unconverted amount into a mismatched currency account
  return {
    convertedAmount: Number(amountMajor.toFixed(2)),
    targetCurrency: from,
    fxRate: 1,
    converted: false,
  };
}

const splitOrder = createStep("splitOrder", async (input: WorkflowInput, context) => {
  const container: MedusaContainer = context.container;
  const logger: Logger = container.resolve("logger");
  const manager: any = container.resolve("manager");
  const emailService: EmailService = resolveEmailService(container);
  const exchangeRateService: ExchangeRateService = container.resolve(
    "exchangeRateService"
  );
  const productService: ProductService = container.resolve("productService");
  const orderRepository: typeof OrderRepository =
    container.resolve("orderRepository");
  const eventBusService: EventBusService = container.resolve("eventBusService");
  const orderService: OrderService = container.resolve("orderService");
  const draftOrderService: DraftOrderService =
    container.resolve("draftOrderService");
  const cartService: CartService = container.resolve("cartService");

  const lineItemRepository: typeof LineItemRepository =
    container.resolve("lineItemRepository");
  const shippingMethodRepository: typeof ShippingMethodRepository =
    container.resolve("shippingMethodRepository");
  const draftOrderRepository: typeof DraftOrderRepository = container.resolve(
    "draftOrderRepository"
  );
  const walletRepository: typeof WalletRepository =
    container.resolve("walletRepository");
  const walletAccountRepository: typeof WalletAccountRepository =
    container.resolve("walletAccountRepository");
  const walletAccountTransactionRepository = container.resolve<
    typeof WalletAccountTransactionRepository
  >("walletAccountTransactionRepository");
  const userRepository: typeof UserRepository =
    container.resolve("userRepository");
  const storeRepository: typeof StoreRepository =
    container.resolve("storeRepository");
  const walletPaymentProcessorService: WalletPaymentProcessorService =
    container.resolve("walletPaymentProcessorService");

  async function findUsersByStoreId(store_id: string): Promise<User[]> {
    const users = await userRepository.find({ where: { store_id } });
    return users || [];
  }

  async function getStore(store_id: string): Promise<Store | null> {
    const result = await storeRepository.findOne({ where: { id: store_id } });
    return result;
  }

  async function createWalletAccount(
    user_id: string,
    currencyCode: string
  ): Promise<WalletAccount> {
    const walletAccount = await walletAccountRepository.createAccount(
      user_id,
      currencyCode
    );

    console.log(walletAccount, walletAccount.id);
    return walletAccount;
  }

  async function recordAndCreditTransaction(
    user_id: string,
    walletAccount: WalletAccount,
    amount: number,
    currencyCode: string,
    metadata?: Record<string, unknown>
  ): Promise<WalletAccountTransaction> {
    return walletPaymentProcessorService.recordTransaction(
      user_id,
      walletAccount.id,
      amount,
      currencyCode,
      "credit",
      metadata,
      { holdInEscrow: true }
    );
  }

  console.log(`Parent Order received: ${input.id}`);
  try {
    // Retrieve parent order with totals and relations for both splitting and confirmation email
    const orderRelations = [
      "items",
      "items.variant",
      "cart",
      "shipping_methods",
      "shipping_methods.shipping_option",
      "shipping_address",
      "billing_address",
      "customer",
      "payments",
      "region",
    ];
    let order: Order;
    try {
      order = (await (orderService as any).retrieveWithTotals(input.id, {
        relations: orderRelations,
      })) as Order;
    } catch (_) {
      order = (await orderService.retrieve(input.id, {
        relations: orderRelations,
      })) as Order;
    }

    // Check if order is a parent order (not a vendor childOrder and not created from a draft order)
    const metadata = (order.metadata || {}) as Record<string, any>;
    const isParentOrder =
      metadata.type !== "childOrder" && !order.draft_order_id;

    if (!isParentOrder) {
      return new StepResponse(
        `Order ${input.id} is not a parent order. Skipping split.`
      );
    }

    // Dispatch Customer Order Confirmation Email (idempotent, non-blocking on SMTP issues)
    if (order.email && !metadata.customer_order_email_sent_at) {
      try {
        const itemsSubtotalMinor =
          order.subtotal ??
          (order.items || []).reduce(
            (sum, it) => sum + Number(it.unit_price || 0) * Number(it.quantity || 1),
            0
          );
        const shippingMinor =
          order.shipping_total ??
          (order.shipping_methods || []).reduce(
            (sum, sm) => sum + Number(sm.price || 0),
            0
          );
        const totalMinor =
          order.total ??
          itemsSubtotalMinor + shippingMinor + Number(order.tax_total || 0) - Number(order.discount_total || 0);
        const customerName =
          [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(" ").trim() ||
          [order.shipping_address?.first_name, order.shipping_address?.last_name].filter(Boolean).join(" ").trim() ||
          undefined;
        const shippingMethodName =
          (order.shipping_methods?.[0] as any)?.shipping_option?.name || undefined;

        const emailRes = await emailService.sendOrderConfirmationEmail({
          to: order.email,
          customerName,
          orderId: order.id,
          displayId: order.display_id,
          createdAt: order.created_at,
          currencyCode: order.currency_code || "ngn",
          items: (order.items || []).map((it) => ({
            title: it.title,
            description: it.description,
            quantity: it.quantity,
            unit_price: it.unit_price,
            thumbnail: it.thumbnail,
          })),
          subtotalMinor: itemsSubtotalMinor,
          shippingMinor,
          taxMinor: Number(order.tax_total || 0),
          discountMinor: Number(order.discount_total || 0),
          totalMinor,
          shippingMethodName,
          shippingAddress: order.shipping_address,
        });

        if (emailRes.success) {
          await manager.query(
            `UPDATE "order" SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2`,
            [JSON.stringify({ customer_order_email_sent_at: new Date().toISOString() }), order.id]
          ).catch(() => {});
          logger.info(
            `[OrderEmail] Customer confirmation sent to ${order.email} for order #${order.display_id} (${order.id})`
          );
        } else {
          logger.warn(
            `[OrderEmail] Failed sending customer confirmation to ${order.email} for order ${order.id}: ${emailRes.error}`
          );
        }
      } catch (custEmailErr: any) {
        logger.warn(
          `[OrderEmail] Customer confirmation error for order ${order.id}: ${custEmailErr?.message || custEmailErr}`
        );
      }
    }

    // Check if parent order already has child orders
    const childOrders = await orderRepository
      .createQueryBuilder("ord")
      .where("ord.metadata ->> 'parent' = :parentId", { parentId: input.id })
      .getMany();
    const childOrdersExist = childOrders && childOrders.length > 0;

    if (childOrdersExist) {
      return new StepResponse(
        `Parent order ${input.id} already has child orders. Skipping split.`
      );
    }

    // Group items by store id
    const groupedItems = {};

    for (const item of order.items) {
      const product: Product = await productService.retrieve(
        item.variant.product_id,
        {
          select: [
            "collection_id",
            "created_at",
            "deleted_at",
            "description",
            "discountable",
            "external_id",
            "handle",
            "height",
            "hs_code",
            "id",
            "is_giftcard",
            "length",
            "material",
            "metadata",
            "mid_code",
            "origin_country",
            "status",
            "store_id",
            "subtitle",
            "thumbnail",
            "title",
            "type_id",
            "updated_at",
            "weight",
            "width",
            "store_id",
          ],
          relations: [
            "collection",
            "images",
            "options",
            "profiles",
            "sales_channels",
            "store",
            "tags",
            "type",
            "variants",
            "variants.options",
            "variants.prices",
          ],
        }
      );

      // Extract the relevant properties
      const { store_id } = product;
      if (!store_id) {
        continue;
      }
      if (!groupedItems.hasOwnProperty(store_id)) {
        groupedItems[store_id] = [];
      }

      groupedItems[store_id].push(item);
    }


    // Pre-compute accurate per-vendor shipping leg breakdown so multi-vendor child orders do NOT duplicate full parent shipping cost
    const storeIdsList = Object.keys(groupedItems);
    const parentShippingTotalMinor = (order.shipping_methods || []).reduce(
      (sum, sm) => sum + Number(sm.price || 0),
      0
    );
    const perStoreShippingMinor: Record<string, number> = {};
    if (storeIdsList.length === 1) {
      perStoreShippingMinor[storeIdsList[0]] = parentShippingTotalMinor;
    } else if (storeIdsList.length > 1 && parentShippingTotalMinor > 0) {
      try {
        const fulSvc = new CustomManualFulfillmentService((container as any).cradle || container, {});
        const firstOptName = String((order.shipping_methods?.[0] as any)?.shipping_option?.name || "").toLowerCase();
        const speedKey = firstOptName.includes("overnight") || firstOptName.includes("priority")
          ? "overnight"
          : firstOptName.includes("express")
          ? "express"
          : "standard";
        const destCountry = (order.shipping_address?.country_code || "NG").toUpperCase();
        const destState = order.shipping_address?.province || "";
        const destCity = order.shipping_address?.city || "";

        const rawLegWeights: Record<string, number> = {};
        let totalRawLegNgn = 0;
        for (const sid of storeIdsList) {
          const legOrigin = (await fulSvc.getVendorGeo(sid)) || { country: "NG", province: "Lagos", city: "lagos" };
          const legWeightKg = (groupedItems[sid] as LineItem[]).reduce((acc, it: any) => {
            const w = Number(it.variant?.weight || 0);
            const kg = w >= 50 ? w / 1000 : w > 0 ? w : 1;
            return acc + kg * Math.max(1, Number(it.quantity || 1));
          }, 0);
          const est = await fulSvc.estimateShipping({
            origin_country: legOrigin.country,
            origin_state: legOrigin.province,
            origin_city: legOrigin.city,
            destination_country: destCountry,
            destination_state: destState,
            destination_city: destCity,
            weight_kg: legWeightKg,
            currency_code: order.currency_code || "ngn",
          });
          const legNgn = Number(est?.options?.[speedKey]?.amount_ngn || est?.options?.standard?.amount_ngn || 2500);
          rawLegWeights[sid] = Math.max(1, legNgn);
          totalRawLegNgn += rawLegWeights[sid];
        }

        let allocated = 0;
        storeIdsList.forEach((sid, idx) => {
          if (idx === storeIdsList.length - 1) {
            perStoreShippingMinor[sid] = Math.max(0, parentShippingTotalMinor - allocated);
          } else {
            const share = Math.round((parentShippingTotalMinor * rawLegWeights[sid]) / Math.max(1, totalRawLegNgn));
            perStoreShippingMinor[sid] = share;
            allocated += share;
          }
        });
      } catch (_) {
        const equalShare = Math.round(parentShippingTotalMinor / storeIdsList.length);
        let allocated = 0;
        storeIdsList.forEach((sid, idx) => {
          perStoreShippingMinor[sid] =
            idx === storeIdsList.length - 1 ? Math.max(0, parentShippingTotalMinor - allocated) : equalShare;
          allocated += perStoreShippingMinor[sid];
        });
      }
    }

    for (const store_id in groupedItems) {
      logger.info(`creating lineitems for ${store_id}`);
      // Create line items
      const items: LineItem[] = groupedItems[store_id].map(
        (li_itm: LineItem) => {
          return {
            ...li_itm,
            id: null,
            order_id: null,
            cart_id: null,
          };
        }
      );

      const storeShippingMinor = perStoreShippingMinor[store_id] ?? parentShippingTotalMinor;
      const shipping_methods = order.shipping_methods.map((sh_mth, idx) => {
        return {
          option_id: sh_mth.shipping_option_id,
          data: sh_mth.data,
          price: idx === 0 ? storeShippingMinor : 0,
        };
      });

      // Resolve smart auto-routed logistics hub for this vendor's state (Hybrid fulfillment queue)
      const storeForRouting = await getStore(store_id);
      const stMeta: any = storeForRouting?.metadata || {};
      const vendorState =
        (typeof stMeta?.state === "string" && stMeta.state) ||
        (typeof stMeta?.state?.name === "string" && stMeta.state.name) ||
        (typeof stMeta?.province === "string" && stMeta.province) ||
        null;
      let routedHub: any = null;
      try {
        routedHub = await LogisticsOrchestrator.resolveLogisticsOrgForState(
          manager,
          vendorState,
          order.region_id
        );
      } catch (_) {}

      var newDraftOrder = await draftOrderService.create({
        email: order.email,
        billing_address_id: order.billing_address_id,
        billing_address: order.billing_address,
        shipping_address_id: order.shipping_address_id,
        shipping_address: order.shipping_address,
        region_id: order.region_id,
        discounts: order.discounts,
        customer_id: order.customer_id,
        shipping_methods: shipping_methods,
        items: items,
        metadata: {
          type: "childOrder",
          parent: order.id,
          fulfillment_queue_status: "awaiting_pack",
          recommended_logistics_org_id: routedHub?.org ? String(routedHub.org.id) : null,
          recommended_logistics_org_name: routedHub?.org?.name || null,
          recommended_station_id: routedHub?.station ? String(routedHub.station.id) : null,
          recommended_route_strategy: routedHub?.routeStrategy || null,
        },
      });


      await cartService.setPaymentSessions(newDraftOrder.cart_id);

      await cartService.setPaymentSession(newDraftOrder.cart_id, "manual");

      const nw_cart = await cartService.retrieve(newDraftOrder.cart_id);

      await cartService.authorizePayment(newDraftOrder.cart_id, {
        parentOrder: order.id,
        payment_provider: "manual",
      });


      var new_order = await orderService.createFromCart(newDraftOrder.cart_id);


      await orderRepository.save({ ...new_order, store_id: store_id });

      await orderService.capturePayment(new_order.id);

      const storeUsers = await findUsersByStoreId(store_id);
      const user = storeUsers[0] || null;

      const store = await getStore(store_id);

      const childRelations = [
        "items",
        "shipping_methods",
        "shipping_methods.shipping_option",
        "shipping_address",
        "cart",
      ];
      try {
        new_order = (await (orderService as any).retrieveWithTotals(new_order.id, {
          relations: childRelations,
        })) as Order;
      } catch (_) {
        new_order = await orderService.retrieve(new_order.id, {
          select: ["total", "display_id", "currency_code", "created_at"],
          relations: childRelations,
        });
      }

      // Compute vendor item subtotal (excludes platform shipping fees to avoid over-crediting vendors)
      const childItemsSubtotalMinor = (new_order.items || []).reduce(
        (sum, it) => sum + Number(it.unit_price || 0) * Number(it.quantity || 1),
        0
      );
      const childShippingMinor = (new_order.shipping_methods || []).reduce(
        (sum, sm) => sum + Number(sm.price || 0),
        0
      );
      const orderCurrency = (new_order.currency_code || order.currency_code || "ngn").toLowerCase();
      const itemsSubtotalMajor = childItemsSubtotalMinor / 100;
      const shippingMajor = childShippingMinor / 100;

      let creditedAmount: number | undefined = undefined;
      let creditedCurrency: string | undefined = undefined;

      if (user && user.id && store) {
        try {
          // Multi-currency wallet: credit the vendor's wallet account in the exact currency the order was paid in
          const creditCurrency = (
            orderCurrency ||
            store.default_currency_code ||
            "ngn"
          ).toLowerCase();
          const creditAmount = Number(itemsSubtotalMajor.toFixed(2));

          const walletAccount = await createWalletAccount(
            user.id,
            creditCurrency
          );

          if (walletAccount && creditAmount > 0) {
            await recordAndCreditTransaction(
              user.id,
              walletAccount,
              creditAmount,
              creditCurrency,
              {
                order_id: new_order.id,
                parent_order_id: order.id,
                currency: creditCurrency,
                credited_currency: creditCurrency,
                credited_amount: creditAmount,
                order_currency: orderCurrency,
                items_subtotal_major: creditAmount,
                shipping_major: Number(shippingMajor.toFixed(2)),
              }
            );
            creditedAmount = creditAmount;
            creditedCurrency = creditCurrency;
          }
        } catch (walletErr) {
          logger.warn(
            `Wallet credit skipped/failed for child order ${new_order.id} (store ${store_id}): ${walletErr}`
          );
        }
      } else {
        logger.warn(
          `No linked user or store found for store_id ${store_id}; skipping wallet credit for child order ${new_order.id}`
        );
      }

      // Dispatch Vendor New Order Alert Email to store owner/admins (non-blocking)
      try {
        const recipientEmails = new Set<string>();
        for (const u of storeUsers) {
          if (u?.email && String(u.email).includes("@")) {
            recipientEmails.add(String(u.email).trim().toLowerCase());
          }
        }
        const metaEmail = (store?.metadata as any)?.email || (store?.metadata as any)?.contact_email;
        if (metaEmail && String(metaEmail).includes("@")) {
          recipientEmails.add(String(metaEmail).trim().toLowerCase());
        }

        const customerName =
          [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(" ").trim() ||
          [order.shipping_address?.first_name, order.shipping_address?.last_name].filter(Boolean).join(" ").trim() ||
          order.email;
        const shippingMethodName =
          (new_order.shipping_methods?.[0] as any)?.shipping_option?.name ||
          (order.shipping_methods?.[0] as any)?.shipping_option?.name ||
          undefined;

        for (const vendorEmail of Array.from(recipientEmails)) {
          const matchedUser = storeUsers.find(
            (u) => String(u?.email || "").trim().toLowerCase() === vendorEmail
          );
          const vendorName =
            [matchedUser?.first_name, matchedUser?.last_name].filter(Boolean).join(" ").trim() ||
            store?.name ||
            "Vendor";

          const vendorEmailRes = await emailService.sendVendorNewOrderEmail({
            to: vendorEmail,
            vendorName,
            storeName: store?.name || "Your Afriomarkets Store",
            orderId: new_order.id,
            displayId: new_order.display_id,
            parentDisplayId: order.display_id,
            createdAt: new_order.created_at || order.created_at,
            orderCurrencyCode: orderCurrency,
            items: (new_order.items || []).map((it) => ({
              title: it.title,
              description: it.description,
              quantity: it.quantity,
              unit_price: it.unit_price,
              thumbnail: it.thumbnail,
            })),
            itemsSubtotalMinor: childItemsSubtotalMinor,
            walletCreditAmount: creditedAmount,
            walletCurrencyCode: creditedCurrency,
            customerName,
            customerEmail: order.email,
            shippingMethodName,
            shippingAddress: new_order.shipping_address || order.shipping_address,
          });

          if (vendorEmailRes.success) {
            logger.info(
              `[OrderEmail] Vendor alert sent to ${vendorEmail} for child order #${new_order.display_id} (${new_order.id})`
            );
          } else {
            logger.warn(
              `[OrderEmail] Failed sending vendor alert to ${vendorEmail} for child order ${new_order.id}: ${vendorEmailRes.error}`
            );
          }
        }
      } catch (vendorEmailErr: any) {
        logger.warn(
          `[OrderEmail] Vendor notification error for child order ${new_order.id}: ${vendorEmailErr?.message || vendorEmailErr}`
        );
      }
    }

    return new StepResponse(
      `Child orders created successfully for order ${input.id}`
    );
  } catch (error) {
    logger.error(`Error finding and spliting order:`, error);
    throw error;
  }
});

const splitParentOrderWorkflow = createWorkflow<WorkflowInput, WorkflowOutput>(
  "split-parent-order-workflow",

  function (input) {
    const message = splitOrder(input);

    return {
      message,
    };
  }
);

export default splitParentOrderWorkflow;
