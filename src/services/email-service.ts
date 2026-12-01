import { TransactionBaseService } from "@medusajs/medusa";
import { Logger } from "winston";
import { Service } from "typedi";
import nodemailer, { Transporter } from "nodemailer";

export interface SendEmailOptions {
  to: string;
  subject: string;
  text?: string;
  html?: string;
}

export interface OrderEmailLineItem {
  title: string;
  description?: string | null;
  quantity: number;
  unit_price: number; // minor units (e.g., kobo/pesewas/cents)
  thumbnail?: string | null;
}

export interface OrderEmailAddress {
  first_name?: string | null;
  last_name?: string | null;
  address_1?: string | null;
  address_2?: string | null;
  city?: string | null;
  province?: string | null;
  country_code?: string | null;
  phone?: string | null;
}

export interface OrderConfirmationEmailData {
  to: string;
  customerName?: string;
  orderId: string;
  displayId: number | string;
  createdAt?: Date | string;
  currencyCode: string;
  items: OrderEmailLineItem[];
  subtotalMinor: number;
  shippingMinor: number;
  taxMinor?: number;
  discountMinor?: number;
  totalMinor: number;
  shippingMethodName?: string;
  shippingAddress?: OrderEmailAddress | null;
}

export interface VendorNewOrderEmailData {
  to: string;
  vendorName?: string;
  storeName: string;
  orderId: string;
  displayId: number | string;
  parentDisplayId?: number | string;
  createdAt?: Date | string;
  orderCurrencyCode: string;
  items: OrderEmailLineItem[];
  itemsSubtotalMinor: number;
  walletCreditAmount?: number;
  walletCurrencyCode?: string;
  customerName?: string;
  customerEmail?: string;
  shippingMethodName?: string;
  shippingAddress?: OrderEmailAddress | null;
}

function escapeHtml(str: string): string {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMoneyMajor(majorAmount: number, currencyCode: string): string {
  const code = (currencyCode || "NGN").toUpperCase();
  const symbols: Record<string, string> = {
    NGN: "₦",
    GHS: "GH₵",
    USD: "$",
    GBP: "£",
    EUR: "€",
    KES: "KSh ",
    ZAR: "R ",
    CAD: "CA$",
  };
  const sym = symbols[code] ?? `${code} `;
  const formatted = Number(majorAmount || 0).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sym}${formatted}`;
}

function formatMoneyMinor(minorAmount: number, currencyCode: string): string {
  return formatMoneyMajor(Number(minorAmount || 0) / 100, currencyCode);
}

function formatAddressHtml(addr?: OrderEmailAddress | null): string {
  if (!addr) return "<span style='color:#6b7280;'>Not specified</span>";
  const name = [addr.first_name, addr.last_name].filter(Boolean).join(" ").trim();
  const lines = [
    name,
    [addr.address_1, addr.address_2].filter(Boolean).join(", ").trim(),
    [addr.city, addr.province, addr.country_code?.toUpperCase()].filter(Boolean).join(", ").trim(),
    addr.phone ? `Phone: ${addr.phone}` : "",
  ].filter(Boolean);
  return lines.length > 0
    ? lines.map((l) => escapeHtml(l)).join("<br/>")
    : "<span style='color:#6b7280;'>Not specified</span>";
}

@Service()
export class EmailService extends TransactionBaseService {
  protected readonly logger_: Logger | Console;
  protected transporter_: Transporter | null = null;

  constructor(container: any) {
    let deps: any = {};
    if (container) {
      let isAwilixContainer = false;
      try {
        isAwilixContainer =
          typeof container.resolve === "function" && Boolean(container.cradle);
      } catch (_) {
        isAwilixContainer = false;
      }
      deps = isAwilixContainer ? container.cradle : container;
    }
    super(deps);
    let resolvedLogger: Logger | Console = console;
    try {
      if (deps && deps.logger) {
        resolvedLogger = deps.logger;
      }
    } catch (_) {}
    this.logger_ = resolvedLogger;
    this.initTransporter();
  }

  private initTransporter(): void {
    const host = process.env.SMTP_HOST;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    const port = parseInt(process.env.SMTP_PORT || "587", 10);

    if (host && user && pass) {
      try {
        this.transporter_ = nodemailer.createTransport({
          host,
          port,
          secure: port === 465,
          auth: { user, pass },
        });
      } catch (err: any) {
        this.logger_.warn(`[EmailService] Failed to initialize SMTP transporter: ${err.message}`);
      }
    }
  }

  /**
   * Sends a general email via configured SMTP.
   */
  async sendEmail(options: SendEmailOptions): Promise<{ success: boolean; messageId?: string; error?: string }> {
    if (!this.transporter_) {
      this.initTransporter();
    }
    if (!this.transporter_) {
      this.logger_.warn("[EmailService] SMTP credentials not configured (SMTP_HOST / SMTP_USER / SMTP_PASS).");
      return { success: false, error: "SMTP credentials not configured" };
    }

    try {
      const fromAddress = process.env.SMTP_USER || "no-reply@afriomarkets.com";
      const info = await this.transporter_.sendMail({
        from: `"Afriomarket Stores" <${fromAddress}>`,
        to: options.to,
        subject: options.subject,
        text: options.text,
        html: options.html,
      });

      this.logger_.info(`[EmailService] Email successfully sent to ${options.to}: ${info.messageId}`);
      return { success: true, messageId: info.messageId };
    } catch (error: any) {
      this.logger_.error(`[EmailService] Error sending email to ${options.to}: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  /**
   * Sends an OTP verification email.
   */
  async sendOtpEmail(to: string, code: string): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const subject = "Afriomarkets Security Verification Code";
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 500px; margin: auto; padding: 24px; border: 1px solid #eaeaea; border-radius: 8px;">
        <h2 style="color: #344F16; margin-top: 0;">Afriomarkets Verification</h2>
        <p style="font-size: 15px; color: #555;">Use the verification code below to complete your authentication:</p>
        <div style="background-color: #f4f7f2; padding: 16px; border-radius: 6px; text-align: center; margin: 20px 0;">
          <span style="font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #344F16;">${code}</span>
        </div>
        <p style="font-size: 13px; color: #888;">This code is valid for 10 minutes. If you did not request this code, you can safely ignore this email.</p>
        <p style="font-size: 13px; color: #888; margin-bottom: 0;">Warm regards,<br/>The Afriomarkets Team</p>
      </div>
    `;
    return this.sendEmail({
      to,
      subject,
      text: `Your Afriomarkets verification code is: ${code}. It expires in 10 minutes.`,
      html,
    });
  }

  /**
   * Sends a rich Order Confirmation email to the customer.
   */
  async sendOrderConfirmationEmail(
    data: OrderConfirmationEmailData
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const storefrontUrl = (
      process.env.STOREFRONT_URL || "https://www.afriomarkets.com"
    ).replace(/\/+$/, "");
    const orderUrl = `${storefrontUrl}/order/details/${encodeURIComponent(data.orderId)}`;
    const ordersListUrl = `${storefrontUrl}/account/orders`;
    const customerName = data.customerName?.trim() || "Valued Customer";
    const orderDate = data.createdAt
      ? new Date(data.createdAt).toLocaleDateString("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
        })
      : new Date().toLocaleDateString("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
        });

    const itemRowsHtml = (data.items || [])
      .map((item) => {
        const qty = Number(item.quantity || 1);
        const unit = Number(item.unit_price || 0);
        const lineTotal = unit * qty;
        return `
          <tr>
            <td style="padding:12px 8px;border-bottom:1px solid #EAE4D9;font-size:14px;color:#152418;">
              <strong>${escapeHtml(item.title)}</strong>
              ${item.description ? `<div style="font-size:12px;color:#5F6E62;margin-top:2px;">${escapeHtml(item.description)}</div>` : ""}
            </td>
            <td style="padding:12px 8px;border-bottom:1px solid #EAE4D9;font-size:14px;color:#152418;text-align:center;">${qty}</td>
            <td style="padding:12px 8px;border-bottom:1px solid #EAE4D9;font-size:14px;color:#152418;text-align:right;font-weight:600;">${escapeHtml(formatMoneyMinor(lineTotal, data.currencyCode))}</td>
          </tr>`;
      })
      .join("");

    const itemLinesText = (data.items || [])
      .map(
        (item) =>
          `- ${item.title}${item.description ? ` (${item.description})` : ""} x${item.quantity}: ${formatMoneyMinor(
            Number(item.unit_price || 0) * Number(item.quantity || 1),
            data.currencyCode
          )}`
      )
      .join("\n");

    const subject = `Order #${data.displayId} Confirmed — Afriomarkets`;
    const html = `
      <div style="background-color:#FAF8F5;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#152418;">
        <div style="max-width:620px;margin:0 auto;background:#FFFFFF;border:1px solid #EAE4D9;border-radius:16px;overflow:hidden;">
          <div style="background:linear-gradient(135deg,#0D1B10 0%,#1A2F14 60%,#284214 100%);padding:28px 28px 24px;color:#FFFFFF;">
            <div style="font-size:11px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:#F8B55B;">Order Confirmed • Escrow Protected</div>
            <h1 style="margin:8px 0 6px;font-size:24px;line-height:1.25;color:#FFFFFF;">Thank you for your order, ${escapeHtml(customerName)}!</h1>
            <p style="margin:0;font-size:14px;color:#DCE4DC;">Order <strong>#${escapeHtml(String(data.displayId))}</strong> placed on ${escapeHtml(orderDate)} has been received and paid.</p>
          </div>

          <div style="padding:24px 28px;">
            <div style="background:#FAF8F5;border:1px solid #EAE4D9;border-radius:12px;padding:14px 16px;margin-bottom:20px;font-size:13px;color:#3E4C41;">
              <strong style="color:#152418;">Payment Status:</strong> Confirmed &amp; Protected by Afriomarkets Escrow<br/>
              ${data.shippingMethodName ? `<strong style="color:#152418;">Delivery Method:</strong> ${escapeHtml(data.shippingMethodName)}` : ""}
            </div>

            <h3 style="margin:0 0 10px;font-size:15px;color:#152418;">Order Summary</h3>
            <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
              <thead>
                <tr style="background:#FAF8F5;">
                  <th style="padding:10px 8px;text-align:left;font-size:12px;color:#5F6E62;text-transform:uppercase;border-bottom:1px solid #EAE4D9;">Item</th>
                  <th style="padding:10px 8px;text-align:center;font-size:12px;color:#5F6E62;text-transform:uppercase;border-bottom:1px solid #EAE4D9;">Qty</th>
                  <th style="padding:10px 8px;text-align:right;font-size:12px;color:#5F6E62;text-transform:uppercase;border-bottom:1px solid #EAE4D9;">Amount</th>
                </tr>
              </thead>
              <tbody>
                ${itemRowsHtml}
              </tbody>
            </table>

            <table style="width:100%;border-collapse:collapse;margin-bottom:22px;font-size:14px;">
              <tr>
                <td style="padding:5px 8px;color:#5F6E62;">Subtotal</td>
                <td style="padding:5px 8px;text-align:right;color:#152418;font-weight:600;">${escapeHtml(formatMoneyMinor(data.subtotalMinor, data.currencyCode))}</td>
              </tr>
              <tr>
                <td style="padding:5px 8px;color:#5F6E62;">Shipping</td>
                <td style="padding:5px 8px;text-align:right;color:#152418;font-weight:600;">${escapeHtml(formatMoneyMinor(data.shippingMinor, data.currencyCode))}</td>
              </tr>
              ${
                data.discountMinor && data.discountMinor > 0
                  ? `<tr><td style="padding:5px 8px;color:#5F6E62;">Discount</td><td style="padding:5px 8px;text-align:right;color:#166534;font-weight:600;">-${escapeHtml(formatMoneyMinor(data.discountMinor, data.currencyCode))}</td></tr>`
                  : ""
              }
              ${
                data.taxMinor && data.taxMinor > 0
                  ? `<tr><td style="padding:5px 8px;color:#5F6E62;">Tax</td><td style="padding:5px 8px;text-align:right;color:#152418;font-weight:600;">${escapeHtml(formatMoneyMinor(data.taxMinor, data.currencyCode))}</td></tr>`
                  : ""
              }
              <tr>
                <td style="padding:10px 8px 4px;border-top:2px solid #EAE4D9;font-size:16px;font-weight:bold;color:#152418;">Total Paid</td>
                <td style="padding:10px 8px 4px;border-top:2px solid #EAE4D9;text-align:right;font-size:16px;font-weight:bold;color:#344F16;">${escapeHtml(formatMoneyMinor(data.totalMinor, data.currencyCode))}</td>
              </tr>
            </table>

            <div style="background:#FAF8F5;border:1px solid #EAE4D9;border-radius:12px;padding:14px 16px;margin-bottom:24px;">
              <div style="font-size:12px;font-weight:bold;text-transform:uppercase;color:#5F6E62;margin-bottom:6px;">Delivery Address</div>
              <div style="font-size:14px;line-height:1.5;color:#152418;">${formatAddressHtml(data.shippingAddress)}</div>
            </div>

            <div style="text-align:center;margin:24px 0 8px;">
              <a href="${orderUrl}" style="display:inline-block;background:#344F16;color:#FFFFFF;text-decoration:none;font-weight:bold;font-size:14px;padding:13px 26px;border-radius:10px;">View Order Details</a>
              <div style="margin-top:10px;">
                <a href="${ordersListUrl}" style="font-size:13px;color:#344F16;text-decoration:underline;">View all your orders in your dashboard</a>
              </div>
            </div>
          </div>

          <div style="background:#FAF8F5;border-top:1px solid #EAE4D9;padding:16px 28px;font-size:12px;color:#5F6E62;text-align:center;">
            Need help? Visit <a href="${storefrontUrl}/support" style="color:#344F16;">Afriomarkets Support</a>.<br/>
            &copy; ${new Date().getFullYear()} Afriomarkets. All rights reserved.
          </div>
        </div>
      </div>
    `;

    const text = [
      `Order #${data.displayId} Confirmed — Afriomarkets`,
      ``,
      `Hi ${customerName},`,
      `Thank you for shopping with Afriomarkets! Your payment has been received and your order is confirmed.`,
      ``,
      `Items:`,
      itemLinesText,
      ``,
      `Subtotal: ${formatMoneyMinor(data.subtotalMinor, data.currencyCode)}`,
      `Shipping: ${formatMoneyMinor(data.shippingMinor, data.currencyCode)}`,
      `Total Paid: ${formatMoneyMinor(data.totalMinor, data.currencyCode)}`,
      ``,
      `Track your order: ${orderUrl}`,
      `Customer dashboard: ${ordersListUrl}`,
    ].join("\n");

    return this.sendEmail({ to: data.to, subject, text, html });
  }

  /**
   * Sends a New Order Alert email to the vendor store owner/staff.
   */
  async sendVendorNewOrderEmail(
    data: VendorNewOrderEmailData
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const vendorPortalUrl = (
      process.env.VENDOR_PORTAL_URL || "https://vendor.afriomarkets.com"
    ).replace(/\/+$/, "");
    const orderUrl = `${vendorPortalUrl}/orders/${encodeURIComponent(data.orderId)}`;
    const vendorName = data.vendorName?.trim() || data.storeName;
    const orderDate = data.createdAt
      ? new Date(data.createdAt).toLocaleDateString("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
        })
      : new Date().toLocaleDateString("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
        });

    const itemRowsHtml = (data.items || [])
      .map((item) => {
        const qty = Number(item.quantity || 1);
        const unit = Number(item.unit_price || 0);
        const lineTotal = unit * qty;
        return `
          <tr>
            <td style="padding:12px 8px;border-bottom:1px solid #EAE4D9;font-size:14px;color:#152418;">
              <strong>${escapeHtml(item.title)}</strong>
              ${item.description ? `<div style="font-size:12px;color:#5F6E62;margin-top:2px;">${escapeHtml(item.description)}</div>` : ""}
            </td>
            <td style="padding:12px 8px;border-bottom:1px solid #EAE4D9;font-size:14px;color:#152418;text-align:center;">${qty}</td>
            <td style="padding:12px 8px;border-bottom:1px solid #EAE4D9;font-size:14px;color:#152418;text-align:right;font-weight:600;">${escapeHtml(formatMoneyMinor(lineTotal, data.orderCurrencyCode))}</td>
          </tr>`;
      })
      .join("");

    const walletCreditLine =
      data.walletCreditAmount !== undefined && data.walletCurrencyCode
        ? `<div style="margin-top:6px;font-size:13px;color:#166534;"><strong>Pending Vendor Wallet Credit:</strong> ${escapeHtml(
            formatMoneyMajor(data.walletCreditAmount, data.walletCurrencyCode)
          )} (settled upon fulfillment)</div>`
        : "";

    const subject = `New Paid Order #${data.displayId} for ${data.storeName} — Afriomarkets`;
    const html = `
      <div style="background-color:#FAF8F5;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#152418;">
        <div style="max-width:620px;margin:0 auto;background:#FFFFFF;border:1px solid #EAE4D9;border-radius:16px;overflow:hidden;">
          <div style="background:linear-gradient(135deg,#0D1B10 0%,#1A2F14 60%,#284214 100%);padding:28px 28px 24px;color:#FFFFFF;">
            <div style="font-size:11px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:#F8B55B;">New Vendor Order • Action Required</div>
            <h1 style="margin:8px 0 6px;font-size:23px;line-height:1.25;color:#FFFFFF;">You received a new order!</h1>
            <p style="margin:0;font-size:14px;color:#DCE4DC;">Store: <strong>${escapeHtml(data.storeName)}</strong> • Order <strong>#${escapeHtml(String(data.displayId))}</strong>${data.parentDisplayId ? ` (Checkout #${escapeHtml(String(data.parentDisplayId))})` : ""} • ${escapeHtml(orderDate)}</p>
          </div>

          <div style="padding:24px 28px;">
            <p style="margin:0 0 16px;font-size:14px;color:#3E4C41;">Hello ${escapeHtml(vendorName)}, a customer has completed payment for items from your stall. Please review and prepare this order for fulfillment.</p>

            <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
              <thead>
                <tr style="background:#FAF8F5;">
                  <th style="padding:10px 8px;text-align:left;font-size:12px;color:#5F6E62;text-transform:uppercase;border-bottom:1px solid #EAE4D9;">Item</th>
                  <th style="padding:10px 8px;text-align:center;font-size:12px;color:#5F6E62;text-transform:uppercase;border-bottom:1px solid #EAE4D9;">Qty</th>
                  <th style="padding:10px 8px;text-align:right;font-size:12px;color:#5F6E62;text-transform:uppercase;border-bottom:1px solid #EAE4D9;">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                ${itemRowsHtml}
              </tbody>
            </table>

            <div style="background:#F4F7F2;border:1px solid #DCE4D5;border-radius:12px;padding:14px 16px;margin-bottom:20px;">
              <div style="font-size:15px;font-weight:bold;color:#152418;">Items Subtotal: <span style="color:#344F16;">${escapeHtml(formatMoneyMinor(data.itemsSubtotalMinor, data.orderCurrencyCode))}</span></div>
              ${walletCreditLine}
            </div>

            <div style="background:#FAF8F5;border:1px solid #EAE4D9;border-radius:12px;padding:14px 16px;margin-bottom:24px;">
              <div style="font-size:12px;font-weight:bold;text-transform:uppercase;color:#5F6E62;margin-bottom:6px;">Customer &amp; Delivery Destination</div>
              <div style="font-size:14px;line-height:1.5;color:#152418;">
                ${data.customerName ? `<strong>${escapeHtml(data.customerName)}</strong><br/>` : ""}
                ${formatAddressHtml(data.shippingAddress)}
                ${data.shippingMethodName ? `<div style="margin-top:6px;font-size:12px;color:#5F6E62;">Shipping Method: ${escapeHtml(data.shippingMethodName)}</div>` : ""}
              </div>
            </div>

            <div style="text-align:center;margin:24px 0 8px;">
              <a href="${orderUrl}" style="display:inline-block;background:#E48629;color:#FFFFFF;text-decoration:none;font-weight:bold;font-size:14px;padding:13px 26px;border-radius:10px;">Manage Order in Vendor Portal</a>
            </div>
          </div>

          <div style="background:#FAF8F5;border-top:1px solid #EAE4D9;padding:16px 28px;font-size:12px;color:#5F6E62;text-align:center;">
            Afriomarkets Vendor Operations • <a href="${vendorPortalUrl}" style="color:#344F16;">${escapeHtml(vendorPortalUrl)}</a>
          </div>
        </div>
      </div>
    `;

    const itemLinesText = (data.items || [])
      .map(
        (item) =>
          `- ${item.title}${item.description ? ` (${item.description})` : ""} x${item.quantity}: ${formatMoneyMinor(
            Number(item.unit_price || 0) * Number(item.quantity || 1),
            data.orderCurrencyCode
          )}`
      )
      .join("\n");

    const text = [
      `New Paid Order #${data.displayId} for ${data.storeName}`,
      ``,
      `Items:`,
      itemLinesText,
      ``,
      `Items Subtotal: ${formatMoneyMinor(data.itemsSubtotalMinor, data.orderCurrencyCode)}`,
      data.walletCreditAmount !== undefined && data.walletCurrencyCode
        ? `Pending Vendor Wallet Credit: ${formatMoneyMajor(data.walletCreditAmount, data.walletCurrencyCode)}`
        : "",
      ``,
      `Open in Vendor Portal: ${orderUrl}`,
    ]
      .filter(Boolean)
      .join("\n");

    return this.sendEmail({ to: data.to, subject, text, html });
  }

  /**
   * Sends templated emails for order confirmation, invitations, customer signup, and newsletter.
   */
  async sendTemplatedEmail(type: string, data: any): Promise<any> {
    const companyName = process.env.COMPANY_NAME || "Afriomarket Stores";

    switch (type) {
      case "customer_signup": {
        const { first_name, last_name, email, phone } = data;
        const subject = `Welcome to ${companyName}!`;
        const html = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px; background-color: #fff; border-radius: 8px;">
            <h1 style="color: #333;">Welcome, ${escapeHtml(first_name || "")} ${escapeHtml(last_name || "")}!</h1>
            <p style="color: #555;">Thank you for signing up with ${escapeHtml(companyName)}. We're thrilled to have you on board.</p>
            <div style="margin-top: 20px; padding: 15px; background-color: #f1f1f1; border-radius: 6px;">
              <p><strong>Email:</strong> ${escapeHtml(email || "")}</p>
              <p><strong>Phone:</strong> ${escapeHtml(phone || "")}</p>
            </div>
            <p style="color: #555; margin-top: 20px;">You can now access your dashboard and explore the features of our platform.</p>
            <p style="color: #888;">Warm regards,<br/>The ${escapeHtml(companyName)} Team</p>
          </div>
        `;
        return this.sendEmail({ to: email, subject, html });
      }

      case "invite": {
        const { email } = data;
        const subject = `You are Invited to ${companyName}!`;
        const html = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px;">
            <h2>You've been invited to join ${escapeHtml(companyName)}</h2>
            <p>You have been invited to register and manage operations on our platform.</p>
            <p>Please click the invitation link received or use your invite code during registration.</p>
          </div>
        `;
        return this.sendEmail({ to: email, subject, html });
      }

      case "order": {
        if (data?.items && Array.isArray(data.items)) {
          return this.sendOrderConfirmationEmail({
            to: data.email || data.to,
            customerName: data.customerName,
            orderId: data.orderId || data.id,
            displayId: data.displayId || data.display_id || data.id,
            createdAt: data.createdAt || data.created_at,
            currencyCode: data.currencyCode || data.currency_code || "ngn",
            items: data.items,
            subtotalMinor: Number(data.subtotalMinor ?? data.subtotal ?? 0),
            shippingMinor: Number(data.shippingMinor ?? data.shipping_total ?? 0),
            taxMinor: Number(data.taxMinor ?? data.tax_total ?? 0),
            discountMinor: Number(data.discountMinor ?? data.discount_total ?? 0),
            totalMinor: Number(data.totalMinor ?? data.total ?? 0),
            shippingMethodName: data.shippingMethodName,
            shippingAddress: data.shippingAddress || data.shipping_address,
          });
        }
        const { email, id, total, currency_code } = data;
        const subject = `Order Confirmation - ${id}`;
        const formattedTotal = total
          ? formatMoneyMinor(parseFloat(total), currency_code || "ngn")
          : "";
        const html = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px;">
            <h2>Order Confirmation</h2>
            <p>Thank you for your order <strong>${escapeHtml(String(id))}</strong>.</p>
            <p>Order Total: <strong>${escapeHtml(formattedTotal)}</strong></p>
          </div>
        `;
        return this.sendEmail({ to: email, subject, html });
      }

      case "vendor_order": {
        return this.sendVendorNewOrderEmail(data as VendorNewOrderEmailData);
      }

      case "newsletter": {
        const { email, title, body } = data;
        return this.sendEmail({
          to: email,
          subject: title || `Update from ${companyName}`,
          html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px;">${body}</div>`,
        });
      }

      default:
        throw new Error(`Unsupported email template type: ${type}`);
    }
  }
}

export default EmailService;
