import { Router } from "express";
import { wrapHandler } from "@medusajs/utils";
import LogisticsOrchestrator from "../../../services/logistics-orchestrator";

function getRows(res: any): any[] {
  if (!res) return [];
  if (Array.isArray(res)) return res;
  if (Array.isArray(res.rows)) return res.rows;
  return [];
}

export default function attachStoreTrackingRoutes(storeRouter: Router) {
  // Public shareable tracking lookup: GET /store/tracking/:code
  storeRouter.get(
    "/tracking/:code",
    wrapHandler(async (req, res) => {
      const manager = req.scope.resolve("manager");
      const tracking = await LogisticsOrchestrator.getPublicTracking(manager, req.params.code);
      if (!tracking) {
        res.status(404).json({
          success: false,
          message: "No shipment found for that tracking number. Please check your tracking code and try again.",
        });
        return;
      }
      res.status(200).json({ success: true, tracking });
    })
  );

  // Customer order tracking lookup: GET /store/orders/:orderId/tracking
  // Includes the buyer's 6-digit Handover OTP ONLY when the requester is the authenticated customer or provides the matching order email.
  storeRouter.get(
    "/orders/:orderId/tracking",
    wrapHandler(async (req, res) => {
      const manager = req.scope.resolve("manager");
      const orderId = String(req.params.orderId || "").trim();
      if (!orderId) {
        res.status(400).json({ success: false, message: "orderId is required" });
        return;
      }

      const ordRows = getRows(
        await manager.query(
          `SELECT id, customer_id, email FROM public."order" WHERE id = $1 LIMIT 1`,
          [orderId]
        )
      );
      if (ordRows.length === 0) {
        res.status(404).json({ success: false, message: "Order not found" });
        return;
      }
      const ord = ordRows[0];

      const sessionCustomerId =
        (req as any).user?.customer_id ||
        (req as any).session?.customer_id ||
        null;
      const queryEmail = String(req.query?.email || "").trim().toLowerCase();
      const orderEmail = String(ord.email || "").trim().toLowerCase();

      const includeSensitiveOtp = Boolean(
        (sessionCustomerId && ord.customer_id && sessionCustomerId === ord.customer_id) ||
          (queryEmail && orderEmail && queryEmail === orderEmail)
      );

      const tracking = await LogisticsOrchestrator.getOrderTracking(manager, orderId, {
        includeSensitiveOtp,
      });

      res.status(200).json({ success: true, tracking });
    })
  );
}
