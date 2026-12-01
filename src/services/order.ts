import { Lifetime } from "awilix";
import {
  OrderService as MedusaOrderService,
  Order,
  User,
  FindConfig,
  Selector,
  Fulfillment,
  LineItem,
  TrackingLink,
} from "@medusajs/medusa";

import { MedusaError } from "@medusajs/utils";

class OrderService extends MedusaOrderService {
  static LIFE_TIME = Lifetime.SCOPED;
  protected readonly loggedInUser_: User | null;
  container: any;

  constructor(container, options) {
    // @ts-expect-error prefer-rest-params
    super(...arguments);

    try {
      this.loggedInUser_ = container.loggedInUser;
      this.container = container;
    } catch (e) {
      // avoid errors when the backend first runs
    }
  }

  getLoggedInUser(): User | null {
    let user: any = this.loggedInUser_;
    if (!user && this.container) {
      try {
        if (typeof this.container.hasRegistration === "function" && this.container.hasRegistration("loggedInUser")) {
          user = this.container.resolve("loggedInUser");
        }
      } catch (e) {}
    }
    return user || null;
  }

  async retrieve(orderId: string, config?: FindConfig<Order>): Promise<Order> {
    config = config || ({} as FindConfig<Order>);
    const user = this.getLoggedInUser();
    if (user) {
      if (config.relations && config.relations.includes("fulfillments")) {
        config.relations.push("store");
      } else {
        config.relations = [...(config.relations || []), "store", "region"];
        config.select = [...(config.select || []), "store_id", "region_id"];
      }
    }

    let order = await super.retrieve(orderId, config);

    // Only set store_id if it's not already present and order.store.id exists
    if (
      (order.store_id === null || order.store_id === undefined) &&
      user &&
      user.store_id &&
      order.store &&
      order.store.id
    ) {
      order.store_id = order.store.id;
    }

    if (
      user &&
      user.store_id &&
      (!order.store_id || order.store_id !== user.store_id)
    ) {
      // Superadmins can view all orders
      const userRole = (user.role || "").toLowerCase();
      if (userRole === "admin") {
        return order;
      }

      // Check if any of the order items belong to the user's store
      const hasStoreProduct = order.items?.some(
        (item) => item.variant?.product?.store_id === user.store_id
      );

      if (hasStoreProduct) {
        return order;
      }

      // Throw 404 if order does not exist for this store
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Order with id: ${orderId} was not found in your store.`
      );
    }

    return order;
  }

  private async scopeCustomerNonChildOrderIds(
    selector: Selector<Order>
  ): Promise<boolean> {
    const customerId = (selector as any)?.customer_id;
    const user = this.getLoggedInUser();
    if (!customerId || user || selector["store_id"]) {
      return true;
    }

    try {
      const rows = await this.activeManager_.query(
        `SELECT id FROM "order" WHERE customer_id = $1 AND COALESCE(metadata->>'type', '') != 'childOrder'`,
        [customerId]
      );
      const allowedIds: string[] = (rows || []).map((r: any) => r.id).filter(Boolean);
      if (allowedIds.length === 0) {
        return false;
      }

      if (selector["id"]) {
        const requestedIds = Array.isArray(selector["id"])
          ? selector["id"]
          : typeof selector["id"] === "string"
          ? [selector["id"]]
          : null;
        if (requestedIds) {
          const allowedSet = new Set(allowedIds);
          const intersected = requestedIds.filter((id) => allowedSet.has(id));
          if (intersected.length === 0) {
            return false;
          }
          selector["id"] = intersected.length === 1 ? intersected[0] : intersected;
        }
      } else {
        selector["id"] = allowedIds;
      }
    } catch (_) {
      // Fallback safely if direct query fails
    }

    return true;
  }

  async list(
    selector: Selector<Order>,
    config?: FindConfig<Order>
  ): Promise<Order[]> {
    config = config || ({} as FindConfig<Order>);
    const user = this.getLoggedInUser();

    if (selector["store_id"]) {
      // Explicitly scoped
    } else if (user && user.store_id) {
      const userRole = (user.role || "").toLowerCase();
      if (userRole !== "admin") {
        selector["store_id"] = user.store_id;
      }
    } else if (selector["customer_id"]) {
      const hasOrders = await this.scopeCustomerNonChildOrderIds(selector);
      if (!hasOrders) {
        return [];
      }
    }

    config.select = config.select ?? [];
    if (!config.select.includes("store_id" as any)) {
      config.select.push("store_id" as any);
    }

    config.relations = config.relations ?? [];
    for (const rel of ["children", "parent", "store"]) {
      if (!config.relations.includes(rel)) {
        config.relations.push(rel);
      }
    }

    return await super.list(selector, config);
  }

  async listAndCount(
    selector: Selector<Order>,
    config?: FindConfig<Order>
  ): Promise<[Order[], number]> {
    config = config || ({} as FindConfig<Order>);
    const user = this.getLoggedInUser();

    if (selector["store_id"]) {
      // Explicitly scoped
    } else if (user && user.store_id) {
      const userRole = (user.role || "").toLowerCase();
      if (userRole !== "admin") {
        selector["store_id"] = user.store_id;
      }
    } else if (selector["customer_id"]) {
      const hasOrders = await this.scopeCustomerNonChildOrderIds(selector);
      if (!hasOrders) {
        return [[], 0];
      }
    }

    config.select = config.select ?? [];
    if (!config.select.includes("store_id" as any)) {
      config.select.push("store_id" as any);
    }

    config.relations = config.relations ?? [];
    for (const rel of ["children", "parent", "store"]) {
      if (!config.relations.includes(rel)) {
        config.relations.push(rel);
      }
    }

    return await super.listAndCount(selector, config);
  }

  async createShipment(
    orderId: string,
    fulfillmentId: string,
    trackingLinks?: TrackingLink[],
    config: {
      metadata: Record<string, unknown>;
      no_notification: boolean;
    } = {
        metadata: {},
        no_notification: false,
      }
  ): Promise<Order> {


    // const order = await this.retrieve(orderId);
    // console.log("createShipment", orderId, fulfillmentId, trackingLinks, config);
    const result = await super.createShipment(
      orderId,
      fulfillmentId,
      trackingLinks ?? [],
      config
    );
    // console.log("result", result);

    const fulfillmentRepo = this.container.fulfillmentRepository;
    const orderRepo = this.container.orderRepository;

    const fulfillment = await fulfillmentRepo.findOne({
      where: { id: fulfillmentId },
      relations: ["items", "items.item"],
    });


    if (!fulfillment) return result;

    const order = await orderRepo.findOne({
      where: { id: orderId },
      relations: [
        "items",
        "fulfillments",
        "fulfillments.items",
        "fulfillments.items.item",
      ],
    });

    if (!order) return result;

    // Helper to check if a fulfillment is already shipped
    const isShipped = (f: Fulfillment) => !!f.shipped_at;

    const childItems: LineItem[] =
      (fulfillment.items || [])
        .map((fi) => fi.item)
        .filter(Boolean) as LineItem[];

    // If the order is a child order, attempt to find and update the parent fulfillment first
    if (order.metadata?.type === "childOrder" && order.metadata?.parent) {
      const parentOrderId = order.metadata.parent as string;
      const parentOrder = await orderRepo.findOne({
        where: { id: parentOrderId },
        relations: [
          "items",
          "fulfillments",
          "fulfillments.items",
          "fulfillments.items.item",
        ],
      });

      if (parentOrder) {
        // Try to locate the corresponding parent fulfillment using existing logic
        let parentFulfillment = this.findExistingFulfillment(
          parentOrder,
          order,
          fulfillment,
          childItems
        );

        // If not found via matching, try linked ID in metadata
        if (!parentFulfillment) {
          const linkedParentId = (fulfillment.metadata || {})
            .linked_parent_fulfillment_id as string;
          if (linkedParentId) {
            parentFulfillment = await fulfillmentRepo.findOne({
              where: { id: linkedParentId },
              relations: ["items", "items.item"],
            });
          }
        }

        if (parentFulfillment && !isShipped(parentFulfillment)) {
          // Ship parent fulfillment
          try {
            await this.createShipment(
              parentOrder.id,
              parentFulfillment.id,
              trackingLinks,
              config
            );
          } catch (e) {
            console.warn(
              `Failed to sync shipment to parent order ${parentOrder.id}:`,
              e
            );
          }
        }
      }
    } else {
      // If the order is not a child order (treat as parent or standalone),
      // check if this fulfillment links to any child and update the child as well.

      // 1. Check direct link in metadata
      const linkedChildId = (fulfillment.metadata || {})
        .linked_child_fulfillment_id as string;
      const linkedChildOrderId = (fulfillment.metadata || {})
        .linked_child_order_id as string;

      if (linkedChildId && linkedChildOrderId) {
        const childFulfillment = await fulfillmentRepo.findOne({
          where: { id: linkedChildId },
        });

        if (childFulfillment && !isShipped(childFulfillment)) {
          try {
            await this.createShipment(
              linkedChildOrderId,
              linkedChildId,
              trackingLinks,
              config
            );
          } catch (e) {
            console.warn(
              `Failed to sync shipment to child order ${linkedChildOrderId}:`,
              e
            );
          }
        }
      }
    }

    return result;
  }

  private findExistingFulfillment(
    parentOrder: Order,
    childOrder: Order,
    childFulfillment: Fulfillment,
    childItems: LineItem[]
  ): Fulfillment | undefined {
    return parentOrder.fulfillments.find((f) => {
      // Check metadata match
      const metaMatch =
        f.metadata?.linked_child_order_id === childOrder.id &&
        f.metadata?.linked_child_fulfillment_id === childFulfillment.id;

      // Check line items match (by variant_id and quantity)
      const parentItemSet = new Set(
        (f.items || []).map(
          (item) => `${item.item.variant_id}:${item.quantity}`
        )
      );
      const childItemSet = new Set(
        childItems.map((item) => `${item.variant_id}:${item.quantity}`)
      );

      const itemsMatch =
        parentItemSet.size === childItemSet.size &&
        [...parentItemSet].every((key) => childItemSet.has(key));

      return metaMatch || itemsMatch;
    });
  }
}

export default OrderService;
