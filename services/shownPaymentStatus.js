// What the finance pages call a payment, as SQL over `p` (payments) and `sr` (its job).
// A payment is paid only when its own row says so. The pages used to call every payment of a finished job
// "completed", so an online payment that was started and never finished counted as money received.
// An unfinished payment of a job that is over can no longer be paid: it is shown as cancelled.
export const SHOWN_PAYMENT_STATUS = `CASE
             WHEN LOWER(COALESCE(p.status, '')) IN ('refunded', 'duplicate') THEN LOWER(p.status)
             WHEN LOWER(COALESCE(p.status, '')) IN ('completed', 'paid', 'partially_refunded') THEN 'completed'
             WHEN LOWER(COALESCE(sr.status, '')) IN ('cancelled', 'paid')
               OR (LOWER(COALESCE(sr.status, '')) IN ('completed', 'closed') AND LOWER(COALESCE(sr.payment_status, '')) IN ('completed', 'paid')) THEN 'cancelled'
             ELSE p.status
           END`;
