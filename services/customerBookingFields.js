// The columns of a booking its customer may see. A list of allowed fields, so a new internal
// column (keys, hashes, dispatch notes) is never sent out by accident.
const FIELDS = [
  "id", "user_id", "technician_id", "status", "payment_status", "payment_method", "cash_payment_intent",
  "service_type", "vehicle_type", "vehicle_model", "vehicle_brand", "vehicle_subtype", "tow_truck_type",
  "description", "request_details_json", "contact_name", "contact_email", "contact_phone",
  "address", "location_lat", "location_lng", "customer_location_lat", "customer_location_lng",
  "drop_address", "drop_latitude", "drop_longitude", "route_distance_km", "estimated_duration",
  "amount", "price", "service_charge", "estimated_price", "final_price", "pricing_snapshot", "pricing_breakdown_json", "technician_estimated_earning",
  "applied_coupon_code", "applied_discount_percent", "applied_discount_amount",
  "created_at", "updated_at", "accepted_time", "scheduled_time", "start_time", "started_at", "completed_at",
  "vehicle_loaded_time", "drop_arrival_time", "cancelled_at", "cancellation_reason", "sla_deadline",
  "dispatch_exhausted_at", "no_technician_at", "dispatch_restarted_at",
];

/** A paid towing job is "closed" for its technician and the admin. For the customer it is simply completed. */
export const customerStatus = (status) => (String(status || "").trim().toLowerCase() === "closed" ? "completed" : status);

export const customerBookingFields = (row = {}) => ({
  ...Object.fromEntries(FIELDS.filter((name) => row[name] !== undefined).map((name) => [name, row[name]])),
  ...(row.status !== undefined && { status: customerStatus(row.status) }),
});
