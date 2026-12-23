import { generateInvoicePDF } from "./invoiceService.js";

// The invoice's PDF is made after the payment is saved, so no payment waits for it (LOAD-022).
// If the server stops in between, the PDF is made when someone first opens the invoice.

const parsed = (value) => {
  if (!value) return {};
  if (typeof value === "object") return value;
  try { return JSON.parse(value) || {}; } catch { return {}; }
};
const numberOrNull = (value) => (value == null ? null : Number(value));

async function invoiceDataFromDatabase(pool, invoice) {
  const [[request]] = await pool.query(
    `SELECT sr.id, sr.address, sr.drop_address, sr.route_distance_km, sr.estimated_duration, sr.pricing_breakdown_json,
            sr.service_type, sr.vehicle_type, u.full_name AS customer_name, COALESCE(sr.contact_phone, u.phone) AS customer_phone,
            t.name AS technician_name
     FROM service_requests sr
     LEFT JOIN users u ON u.id = sr.user_id
     LEFT JOIN technicians t ON t.id = sr.technician_id
     WHERE sr.id = ? LIMIT 1`, [invoice.service_request_id]);
  const total = Number(invoice.total_amount || invoice.amount || 0);
  const platformFee = Number(invoice.platform_fee || 0);
  const paymentFee = Number(invoice.payment_fee || 0);
  const cash = String(invoice.order_id || "").startsWith("cash_");
  return {
    invoiceId: invoice.id, orderId: invoice.order_id, requestId: invoice.service_request_id,
    customerName: request?.customer_name || "Customer", customerPhone: request?.customer_phone || "N/A",
    customerAddress: request?.address || "N/A", pickupAddress: request?.address || "N/A", dropAddress: request?.drop_address || null,
    routeDistanceKm: numberOrNull(request?.route_distance_km), estimatedDuration: numberOrNull(request?.estimated_duration),
    pricingBreakdown: parsed(request?.pricing_breakdown_json),
    serviceType: request?.service_type || "Roadside Assistance", vehicleType: request?.vehicle_type || "Vehicle",
    technicianName: request?.technician_name || "Assigned Technician",
    amount: Math.round((total - platformFee - paymentFee) * 100) / 100, platformFee, paymentFee, gst: Number(invoice.gst || 0), totalAmount: total,
    paymentMethod: cash ? "cash" : "razorpay",
    transactionId: cash ? `CASH_${invoice.service_request_id}` : invoice.razorpay_payment_id || invoice.order_id,
  };
}

/** The PDF of this invoice: the saved one, or a new one that is then saved. Null when there is no such invoice. */
export async function invoicePdf(pool, invoiceId, { data = null, generate = generateInvoicePDF } = {}) {
  const [[invoice]] = await pool.query("SELECT * FROM invoices WHERE id = ? LIMIT 1", [invoiceId]);
  if (!invoice) return null;
  if (invoice.invoice_pdf) return invoice.invoice_pdf;
  const pdf = await generate({ ...(data || await invoiceDataFromDatabase(pool, invoice)), invoiceId: invoice.id, issuedAt: invoice.created_at });
  await pool.execute("UPDATE invoices SET invoice_pdf = ? WHERE id = ? AND invoice_pdf IS NULL", [pdf, invoice.id]);
  return pdf;
}
