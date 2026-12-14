import { type SubscriberConfig, type SubscriberArgs } from "@medusajs/medusa";
import LogisticsOrchestrator from "../services/logistics-orchestrator";

function getRows(res: any): any[] {
  if (!res) return [];
  if (Array.isArray(res)) return res;
  if (Array.isArray(res.rows)) return res.rows;
  return [];
}

/**
 * Keeps child <-> parent order fulfillments, tracking numbers, shipments, and aggregate parent
 * fulfillment_status synchronized regardless of whether fulfillment events originated from
 * LogisticsOrchestrator, native Medusa Admin APIs, mobile apps, or custom workflows.
 */
export default async function fulfillmentParentSyncHandler({
  data,
  eventName,
  container,
}: SubscriberArgs<Record<string, any>>) {
  const logger: any = (() => {
    try {
      return container.resolve("logger");
    } catch {
      return console;
    }
  })();

  try {
    const manager: any = container.resolve("manager");
    const orderId = String(data?.id || data?.order_id || "").trim();
    const fulfillmentId = String(data?.fulfillment_id || "").trim();
    if (!orderId || !fulfillmentId) return;

    const ordRows = getRows(
      await manager.query(
        `SELECT id, metadata FROM public."order" WHERE id = $1 LIMIT 1`,
        [orderId]
      )
    );
    const ord = ordRows[0];
    if (!ord || ord.metadata?.type !== "childOrder" || !ord.metadata?.parent) {
      return;
    }

    if (eventName === "order.fulfillment_created") {
      await LogisticsOrchestrator.ensureLinkedParentFulfillment(
        manager,
        orderId,
        fulfillmentId
      );
      logger.info?.(
        `[fulfillmentParentSync] Linked child fulfillment ${fulfillmentId} (${orderId}) to parent ${ord.metadata.parent}`
      );
    } else if (eventName === "order.shipment_created") {
      const fulRows = getRows(
        await manager.query(
          `SELECT id, tracking_numbers, metadata FROM public.fulfillment WHERE id = $1 LIMIT 1`,
          [fulfillmentId]
        )
      );
      const ful = fulRows[0];
      const tracking =
        (Array.isArray(ful?.tracking_numbers) && ful.tracking_numbers[0]) ||
        ful?.metadata?.tracking_number ||
        null;

      await LogisticsOrchestrator.ensureLinkedParentFulfillment(
        manager,
        orderId,
        fulfillmentId
      );
      await LogisticsOrchestrator.syncOrderAndParentShipment(
        container,
        manager,
        [orderId],
        {
          trackingNumber: tracking,
          markShipped: true,
          milestone: ful?.metadata?.delivery_status || "in_transit",
        }
      );
      logger.info?.(
        `[fulfillmentParentSync] Synced shipment ${fulfillmentId} (${orderId}) to parent ${ord.metadata.parent}`
      );
    } else if (eventName === "order.fulfillment_canceled") {
      const parentOrderId = String(ord.metadata.parent);
      const nowIso = new Date().toISOString();
      const fulRows = getRows(
        await manager.query(
          `SELECT metadata FROM public.fulfillment WHERE id = $1 LIMIT 1`,
          [fulfillmentId]
        )
      );
      const linkedParentFulId = fulRows[0]?.metadata?.linked_parent_fulfillment_id;
      if (linkedParentFulId) {
        await manager.query(
          `UPDATE public.fulfillment
           SET canceled_at = COALESCE(canceled_at, $1::timestamptz), updated_at = $1::timestamptz
           WHERE id = $2 AND canceled_at IS NULL`,
          [nowIso, linkedParentFulId]
        );
      }

      // Recompute parent fulfillment_status after cancellation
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
    }
  } catch (err: any) {
    logger.warn?.(
      `[fulfillmentParentSync] Non-fatal sync notice for ${eventName}: ${err?.message || err}`
    );
  }
}

export const config: SubscriberConfig = {
  event: [
    "order.fulfillment_created",
    "order.shipment_created",
    "order.fulfillment_canceled",
  ],
  context: {
    subscriberId: "fulfillment-parent-sync-handler",
  },
};
