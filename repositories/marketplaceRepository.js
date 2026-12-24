import { recordId, isRecordId } from "../models/identifiers.js";
import { roundMoney } from "../utils/money.js";

const ACTIVE_WITHDRAWAL_REQUEST_STATUSES = ["pending", "processing"];

export async function withTransaction(pool, handler) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await handler(conn);
    await conn.commit();
    return result;
  } catch (error) {
    try {
      await conn.rollback();
    } catch {
      // no-op
    }
    throw error;
  } finally {
    conn.release();
  }
}

export async function getTechnicianWalletForUpdate(conn, technicianId) {
  const [rows] = await conn.query(
    `SELECT *
     FROM technician_wallets
     WHERE technician_id = ?
     LIMIT 1
     FOR UPDATE`,
    [technicianId]
  );
  return rows[0] || null;
}

async function getTechnicianForUpdate(conn, technicianId) {
  const normalizedTechnicianId = recordId(technicianId);
  if (!isRecordId(normalizedTechnicianId)) {
    return null;
  }

  const [rows] = await conn.query(
    `SELECT id
     FROM technicians
     WHERE id = ?
     LIMIT 1
     FOR UPDATE`,
    [normalizedTechnicianId]
  );
  return rows[0] || null;
}

export async function ensureTechnicianWallet(conn, technicianId, currency = "INR") {
  const normalizedTechnicianId = recordId(technicianId);
  if (!isRecordId(normalizedTechnicianId)) {
    return null;
  }

  const existing = await getTechnicianWalletForUpdate(conn, normalizedTechnicianId);
  if (existing) return existing;

  const technician = await getTechnicianForUpdate(conn, normalizedTechnicianId);
  if (!technician) {
    return null;
  }

  try {
    await conn.execute(
      `INSERT INTO technician_wallets (
        technician_id,
        currency,
        total_earned,
        withdrawable_balance,
        total_paid_out,
        on_hold_balance
      ) VALUES (?, ?, 0, 0, 0, 0)`,
      [normalizedTechnicianId, String(currency || "INR").toUpperCase()]
    );
  } catch (error) {
    const isDuplicateWallet =
      error?.code === "ER_DUP_ENTRY" ||
      error?.errno === 1062 ||
      String(error?.message || "").includes("Duplicate entry");

    if (!isDuplicateWallet) {
      throw error;
    }
  }

  return getTechnicianWalletForUpdate(conn, normalizedTechnicianId);
}

export async function updateTechnicianWalletSnapshot(
  conn,
  walletId,
  { totalEarned, withdrawableBalance, totalPaidOut, onHoldBalance = 0, lastTransactionAt = null }
) {
  await conn.execute(
    `UPDATE technician_wallets
     SET total_earned = ?,
         withdrawable_balance = ?,
         total_paid_out = ?,
         on_hold_balance = ?,
         last_transaction_at = ?,
         updated_at = NOW()
     WHERE id = ?`,
    [
      roundMoney(totalEarned),
      roundMoney(withdrawableBalance),
      roundMoney(totalPaidOut),
      roundMoney(onHoldBalance),
      lastTransactionAt,
      walletId,
    ]
  );
}

function maxDateValue(left, right) {
  if (!left) return right || null;
  if (!right) return left || null;
  return new Date(left).getTime() >= new Date(right).getTime() ? left : right;
}

export async function recalculateTechnicianWalletSnapshot(conn, technicianId, currency = "INR") {
  const wallet = await ensureTechnicianWallet(conn, technicianId, currency);
  if (!wallet) {
    return null;
  }

  const [ledgerRows] = await conn.query(
    `SELECT
       COALESCE(
         SUM(
           CASE
             WHEN entry_type IN ('payment_credit', 'adjustment_credit') THEN amount
             WHEN entry_type = 'adjustment_debit' THEN -amount
             ELSE 0
           END
         ),
         0
       ) AS total_earned,
       COALESCE(SUM(CASE WHEN entry_type = 'payout_debit' THEN amount ELSE 0 END), 0) AS total_paid_out,
       MAX(created_at) AS last_transaction_at
     FROM wallet_transactions
     WHERE technician_id = ?`,
    [technicianId]
  );

  const [withdrawalRows] = await conn.query(
    `SELECT
       COALESCE(SUM(amount), 0) AS pending_withdrawals,
       MAX(updated_at) AS last_request_at
     FROM withdrawal_requests
     WHERE technician_id = ?
       AND status IN ('pending', 'processing')`,
    [technicianId]
  );

  const totalEarned = roundMoney(ledgerRows?.[0]?.total_earned || 0);
  const totalPaidOut = roundMoney(ledgerRows?.[0]?.total_paid_out || 0);
  const onHoldBalance = roundMoney(withdrawalRows?.[0]?.pending_withdrawals || 0);
  const withdrawableBalance = Math.max(0, roundMoney(totalEarned - totalPaidOut - onHoldBalance));
  const lastTransactionAt = maxDateValue(
    ledgerRows?.[0]?.last_transaction_at || null,
    withdrawalRows?.[0]?.last_request_at || null
  );

  await updateTechnicianWalletSnapshot(conn, wallet.id, {
    totalEarned,
    withdrawableBalance,
    totalPaidOut,
    onHoldBalance,
    lastTransactionAt,
  });

  return {
    ...wallet,
    total_earned: totalEarned,
    withdrawable_balance: withdrawableBalance,
    total_paid_out: totalPaidOut,
    on_hold_balance: onHoldBalance,
    last_transaction_at: lastTransactionAt,
  };
}

export async function createWalletTransaction(conn, payload) {
  const [result] = await conn.execute(
    `INSERT INTO wallet_transactions (
      wallet_id,
      technician_id,
      service_request_id,
      payment_id,
      payout_id,
      entry_type,
      direction,
      amount,
      allocated_amount,
      balance_before,
      balance_after,
      description,
      reference_type,
      reference_id,
      idempotency_key,
      metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      payload.walletId,
      payload.technicianId,
      payload.serviceRequestId || null,
      payload.paymentId || null,
      payload.payoutId || null,
      payload.entryType,
      payload.direction,
      roundMoney(payload.amount),
      roundMoney(payload.allocatedAmount || 0),
      roundMoney(payload.balanceBefore),
      roundMoney(payload.balanceAfter),
      payload.description || null,
      payload.referenceType || null,
      payload.referenceId || null,
      payload.idempotencyKey || null,
      payload.metadata ? JSON.stringify(payload.metadata) : null,
    ]
  );
  return recordId(result.insertId);
}

export async function getWalletCreditByPaymentIdForUpdate(conn, paymentId) {
  const [rows] = await conn.query(
    `SELECT *
     FROM wallet_transactions
     WHERE payment_id = ?
       AND entry_type = 'payment_credit'
     ORDER BY created_at DESC, id DESC
     LIMIT 1
     FOR UPDATE`,
    [paymentId]
  );
  return rows[0] || null;
}

/** What refunds already took back from the technician's share. FOR UPDATE: a refund saved while we waited for the payment counts too. */
export async function getShareTakenBackForUpdate(conn, paymentId) {
  const [rows] = await conn.query(
    "SELECT technician_adjustment_amount FROM payment_refunds WHERE payment_id = ? AND status <> 'failed' FOR UPDATE",
    [paymentId]
  );
  return roundMoney(rows.reduce((sum, row) => sum + Number(row.technician_adjustment_amount || 0), 0));
}

/** The payouts that paid out (part of) the technician's share of a payment, newest first. */
export async function listPayoutsOfPayment(conn, paymentId) {
  const [rows] = await conn.query(
    `SELECT DISTINCT po.id, po.external_reference, po.processed_at, po.created_at
     FROM payout_allocations pa
     JOIN payouts po ON po.id = pa.payout_id
     WHERE pa.payment_id = ?
     ORDER BY po.created_at DESC`,
    [paymentId]
  );
  return rows;
}

export async function listOpenWalletCreditsForUpdate(conn, technicianId) {
  const [rows] = await conn.query(
    `SELECT *
     FROM wallet_transactions
     WHERE technician_id = ?
       AND entry_type = 'payment_credit'
       AND amount > COALESCE(allocated_amount, 0)
     ORDER BY created_at ASC, id ASC
     FOR UPDATE`,
    [technicianId]
  );
  return rows || [];
}

export async function updateWalletTransactionAllocation(conn, walletTransactionId, allocatedAmount) {
  await conn.execute(
    `UPDATE wallet_transactions
     SET allocated_amount = ?
     WHERE id = ?`,
    [roundMoney(allocatedAmount), walletTransactionId]
  );
}

export async function updatePaymentLedgerSnapshot(
  conn,
  paymentId,
  {
    status,
    amount,
    baseAmount,
    platformFee,
    paymentFee,
    paymentToTechnicianStatus,
    ledgerStatus,
    walletTransactionId = null,
    razorpayPaymentId = null,
    razorpaySignature = null,
    currency = null,
    pricingSnapshot = null,
    verifiedAt = null,
    capturedAt = null,
  }
) {
  await conn.execute(
    `UPDATE payments
     SET status = COALESCE(?, status),
         amount = COALESCE(?, amount),
         technician_amount = COALESCE(?, technician_amount),
         base_amount = COALESCE(?, base_amount),
         platform_fee = COALESCE(?, platform_fee),
         payment_fee = COALESCE(?, payment_fee),
         payment_to_technician_status = COALESCE(?, payment_to_technician_status),
         ledger_status = COALESCE(?, ledger_status),
         wallet_transaction_id = COALESCE(?, wallet_transaction_id),
         razorpay_payment_id = COALESCE(?, razorpay_payment_id),
         razorpay_signature = COALESCE(?, razorpay_signature),
         currency = COALESCE(?, currency),
         pricing_snapshot = COALESCE(?, pricing_snapshot),
         verified_at = COALESCE(?, verified_at),
         captured_at = COALESCE(?, captured_at)
     WHERE id = ?`,
    [
      status || null,
      amount != null ? roundMoney(amount) : null,
      baseAmount != null ? roundMoney(baseAmount) : null,
      baseAmount != null ? roundMoney(baseAmount) : null,
      platformFee != null ? roundMoney(platformFee) : null,
      paymentFee != null ? roundMoney(paymentFee) : null,
      paymentToTechnicianStatus || null,
      ledgerStatus || null,
      walletTransactionId,
      razorpayPaymentId,
      razorpaySignature,
      currency ? String(currency).toUpperCase() : null,
      pricingSnapshot ? JSON.stringify(pricingSnapshot) : null,
      verifiedAt,
      capturedAt,
      paymentId,
    ]
  );
}

export async function createPayoutRecord(conn, payload) {
  const [result] = await conn.execute(
    `INSERT INTO payouts (
      payout_reference,
      idempotency_key,
      withdrawal_request_id,
      technician_id,
      wallet_id,
      amount,
      currency,
      status,
      payout_method,
      destination_reference,
      destination_name,
      external_reference,
      notes,
      created_by,
      processed_by,
      processed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      payload.payoutReference,
      payload.idempotencyKey || null,
      payload.withdrawalRequestId || null,
      payload.technicianId,
      payload.walletId,
      roundMoney(payload.amount),
      String(payload.currency || "INR").toUpperCase(),
      payload.status,
      payload.payoutMethod || null,
      payload.destinationReference || null,
      payload.destinationName || null,
      payload.externalReference || null,
      payload.notes || null,
      payload.createdBy || null,
      payload.processedBy || null,
      payload.processedAt || null,
    ]
  );
  return recordId(result.insertId);
}

export async function findPayoutByIdempotencyKey(conn, idempotencyKey) {
  if (!idempotencyKey) return null;
  const [rows] = await conn.query(
    `SELECT *
     FROM payouts
     WHERE idempotency_key = ?
     LIMIT 1
     FOR UPDATE`,
    [idempotencyKey]
  );
  return rows[0] || null;
}

export async function findPayoutByWithdrawalRequestIdForUpdate(conn, withdrawalRequestId) {
  if (!withdrawalRequestId) return null;
  const [rows] = await conn.query(
    `SELECT *
     FROM payouts
     WHERE withdrawal_request_id = ?
     LIMIT 1
     FOR UPDATE`,
    [withdrawalRequestId]
  );
  return rows[0] || null;
}

export async function updatePayoutRecord(conn, payoutId, payload = {}) {
  await conn.execute(
    `UPDATE payouts
     SET withdrawal_request_id = COALESCE(?, withdrawal_request_id),
         status = COALESCE(?, status),
         payout_method = COALESCE(?, payout_method),
         destination_reference = COALESCE(?, destination_reference),
         destination_name = COALESCE(?, destination_name),
         external_reference = COALESCE(?, external_reference),
         notes = COALESCE(?, notes),
         processed_by = COALESCE(?, processed_by),
         processed_at = COALESCE(?, processed_at),
         updated_at = NOW()
     WHERE id = ?`,
    [
      payload.withdrawalRequestId || null,
      payload.status || null,
      payload.payoutMethod || null,
      payload.destinationReference || null,
      payload.destinationName || null,
      payload.externalReference || null,
      payload.notes || null,
      payload.processedBy || null,
      payload.processedAt || null,
      payoutId,
    ]
  );
}

export async function createPayoutAllocation(conn, payload) {
  const [result] = await conn.execute(
    `INSERT INTO payout_allocations (
      payout_id,
      wallet_transaction_id,
      payment_id,
      service_request_id,
      amount
    ) VALUES (?, ?, ?, ?, ?)`,
    [
      payload.payoutId,
      payload.walletTransactionId,
      payload.paymentId || null,
      payload.serviceRequestId || null,
      roundMoney(payload.amount),
    ]
  );
  return recordId(result.insertId);
}

export async function getTechnicianPayoutProfileForUpdate(conn, technicianId) {
  const [rows] = await conn.query(
    `SELECT
       id,
       name,
       email,
       proprietor_name,
       COALESCE(NULLIF(TRIM(upi_id), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(payment_details, '$.upi_id'))), '')) AS upi_id,
       COALESCE(
         NULLIF(TRIM(upi_name), ''),
         NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(payment_details, '$.upi_name'))), ''),
         NULLIF(TRIM(proprietor_name), ''),
         NULLIF(TRIM(name), '')
       ) AS upi_name
     FROM technicians
     WHERE id = ?
     LIMIT 1
     FOR UPDATE`,
    [technicianId]
  );
  return rows[0] || null;
}

export async function createWithdrawalRequestRecord(conn, payload) {
  const [result] = await conn.execute(
    `INSERT INTO withdrawal_requests (
      withdrawal_reference,
      idempotency_key,
      technician_id,
      wallet_id,
      amount,
      currency,
      status,
      upi_id,
      beneficiary_name,
      note,
      rejection_reason,
      external_reference,
      requested_by,
      reviewed_by,
      processed_by,
      processing_started_at,
      paid_at,
      rejected_at,
      cancelled_at,
      metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      payload.withdrawalReference,
      payload.idempotencyKey || null,
      payload.technicianId,
      payload.walletId,
      roundMoney(payload.amount),
      String(payload.currency || "INR").toUpperCase(),
      payload.status,
      payload.upiId || null,
      payload.beneficiaryName || null,
      payload.note || null,
      payload.rejectionReason || null,
      payload.externalReference || null,
      payload.requestedBy || null,
      payload.reviewedBy || null,
      payload.processedBy || null,
      payload.processingStartedAt || null,
      payload.paidAt || null,
      payload.rejectedAt || null,
      payload.cancelledAt || null,
      payload.metadata ? JSON.stringify(payload.metadata) : null,
    ]
  );
  return recordId(result.insertId);
}

export async function findWithdrawalRequestByIdempotencyKey(conn, idempotencyKey) {
  if (!idempotencyKey) return null;
  const [rows] = await conn.query(
    `SELECT *
     FROM withdrawal_requests
     WHERE idempotency_key = ?
     LIMIT 1
     FOR UPDATE`,
    [idempotencyKey]
  );
  return rows[0] || null;
}

export async function findRecentMatchingActiveWithdrawalRequest(
  conn,
  { technicianId, amount, lookbackMinutes = 5 }
) {
  const [rows] = await conn.query(
    `SELECT *
     FROM withdrawal_requests
     WHERE technician_id = ?
       AND status IN ('pending', 'processing')
       AND ABS(amount - ?) < 0.01
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
     ORDER BY created_at DESC, id DESC
     LIMIT 1
     FOR UPDATE`,
    [technicianId, roundMoney(amount), lookbackMinutes]
  );
  return rows[0] || null;
}

export async function getWithdrawalRequestByIdForUpdate(conn, withdrawalRequestId) {
  const [rows] = await conn.query(
    `SELECT *
     FROM withdrawal_requests
     WHERE id = ?
     LIMIT 1
     FOR UPDATE`,
    [withdrawalRequestId]
  );
  return rows[0] || null;
}

export async function updateWithdrawalRequestRecord(conn, withdrawalRequestId, payload = {}) {
  await conn.execute(
    `UPDATE withdrawal_requests
     SET status = COALESCE(?, status),
         upi_id = COALESCE(?, upi_id),
         beneficiary_name = COALESCE(?, beneficiary_name),
         note = COALESCE(?, note),
         rejection_reason = COALESCE(?, rejection_reason),
         external_reference = COALESCE(?, external_reference),
         reviewed_by = COALESCE(?, reviewed_by),
         processed_by = COALESCE(?, processed_by),
         processing_started_at = COALESCE(?, processing_started_at),
         paid_at = COALESCE(?, paid_at),
         rejected_at = COALESCE(?, rejected_at),
         cancelled_at = COALESCE(?, cancelled_at),
         metadata = COALESCE(?, metadata),
         updated_at = NOW()
     WHERE id = ?`,
    [
      payload.status || null,
      payload.upiId || null,
      payload.beneficiaryName || null,
      payload.note || null,
      payload.rejectionReason || null,
      payload.externalReference || null,
      payload.reviewedBy || null,
      payload.processedBy || null,
      payload.processingStartedAt || null,
      payload.paidAt || null,
      payload.rejectedAt || null,
      payload.cancelledAt || null,
      payload.metadata ? JSON.stringify(payload.metadata) : null,
      withdrawalRequestId,
    ]
  );
}

export async function listTechnicianWithdrawalRequests(pool, technicianId, { limit = 20, offset = 0 } = {}) {
  const [rows] = await pool.query(
    `SELECT
       wr.*,
       po.id AS payout_id,
       po.payout_reference,
       po.status AS payout_status,
       po.payout_method,
       po.destination_reference,
       po.destination_name,
       po.external_reference AS payout_external_reference,
       po.processed_at AS payout_processed_at
     FROM withdrawal_requests wr
     LEFT JOIN payouts po ON po.withdrawal_request_id = wr.id
     WHERE wr.technician_id = ?
     ORDER BY wr.created_at DESC, wr.id DESC
     LIMIT ? OFFSET ?`,
    [technicianId, limit, offset]
  );
  return rows || [];
}

export async function countTechnicianWithdrawalRequests(pool, technicianId) {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM withdrawal_requests
     WHERE technician_id = ?`,
    [technicianId]
  );
  return Number(rows?.[0]?.total || 0);
}

export async function getTechnicianWalletSnapshot(pool, technicianId) {
  const [rows] = await pool.query(
    `SELECT *
     FROM technician_wallets
     WHERE technician_id = ?
     LIMIT 1`,
    [technicianId]
  );
  return rows[0] || null;
}

export async function listTechnicianWalletTransactions(pool, technicianId, limit = 20) {
  const [rows] = await pool.query(
    `SELECT
       wt.*,
       sr.service_type,
       sr.vehicle_type,
       sr.vehicle_model,
       sr.address,
       p.status AS payment_status,
       po.status AS payout_status,
       po.payout_reference,
       po.external_reference
     FROM wallet_transactions wt
     LEFT JOIN service_requests sr ON sr.id = wt.service_request_id
     LEFT JOIN payments p ON p.id = wt.payment_id
     LEFT JOIN payouts po ON po.id = wt.payout_id
     WHERE wt.technician_id = ?
     ORDER BY wt.created_at DESC, wt.id DESC
     LIMIT ?`,
    [technicianId, limit]
  );
  return rows || [];
}

export async function listEligibleWallets(pool, { minBalance = 0.01, limit = 500 } = {}) {
  const [rows] = await pool.query(
    `SELECT
       tw.id AS wallet_id,
       tw.technician_id,
       tw.currency,
       tw.total_earned,
       tw.withdrawable_balance,
       tw.total_paid_out,
       tw.last_transaction_at,
       t.name AS technician_name,
       t.email AS technician_email,
       COALESCE(NULLIF(TRIM(t.upi_id), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(t.payment_details, '$.upi_id'))), '')) AS upi_id,
       COALESCE(
         NULLIF(TRIM(t.upi_name), ''),
         NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(t.payment_details, '$.upi_name'))), ''),
         NULLIF(TRIM(t.proprietor_name), ''),
         NULLIF(TRIM(t.name), '')
       ) AS upi_name
     FROM technician_wallets tw
     JOIN technicians t ON t.id = tw.technician_id
     WHERE tw.withdrawable_balance >= ?
     ORDER BY tw.withdrawable_balance DESC, tw.updated_at ASC
     LIMIT ?`,
    [roundMoney(minBalance), limit]
  );
  return rows || [];
}

function buildWalletSearchSql(search) {
  if (!search) {
    return { clause: "", values: [] };
  }
  const like = `%${String(search).trim().toLowerCase()}%`;
  return {
    clause: `AND (
      LOWER(COALESCE(t.name, '')) LIKE ?
      OR LOWER(COALESCE(t.email, '')) LIKE ?
      OR LOWER(COALESCE(NULLIF(TRIM(t.upi_id), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(t.payment_details, '$.upi_id'))), ''))) LIKE ?
      OR LOWER(COALESCE(NULLIF(TRIM(t.upi_name), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(t.payment_details, '$.upi_name'))), ''), NULLIF(TRIM(t.proprietor_name), ''), NULLIF(TRIM(t.name), ''))) LIKE ?
      OR CAST(t.id AS CHAR) LIKE ?
    )`,
    values: [like, like, like, like, like],
  };
}

export async function listTechnicianWalletBalances(
  pool,
  { search = "", onlyPositiveBalance = false, limit = 20, offset = 0 } = {}
) {
  const { clause, values } = buildWalletSearchSql(search);
  const balanceClause = onlyPositiveBalance ? "AND COALESCE(tw.withdrawable_balance, 0) > 0" : "";
  const [rows] = await pool.query(
    `SELECT
       t.id AS technician_id,
       t.name AS technician_name,
       t.email AS technician_email,
       COALESCE(NULLIF(TRIM(t.upi_id), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(t.payment_details, '$.upi_id'))), '')) AS upi_id,
       COALESCE(
         NULLIF(TRIM(t.upi_name), ''),
         NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(t.payment_details, '$.upi_name'))), ''),
         NULLIF(TRIM(t.proprietor_name), ''),
         NULLIF(TRIM(t.name), '')
       ) AS upi_name,
       COALESCE(tw.id, 0) AS wallet_id,
       COALESCE(tw.currency, 'INR') AS currency,
       COALESCE(tw.total_earned, 0) AS total_earned,
       COALESCE(tw.withdrawable_balance, 0) AS withdrawable_balance,
       COALESCE(tw.total_paid_out, 0) AS total_paid_out,
       COALESCE(tw.on_hold_balance, 0) AS on_hold_balance,
       tw.last_transaction_at,
       tw.updated_at AS wallet_updated_at
     FROM technicians t
     LEFT JOIN technician_wallets tw ON tw.technician_id = t.id
     WHERE 1 = 1
       ${balanceClause}
       ${clause}
     ORDER BY COALESCE(tw.withdrawable_balance, 0) DESC, COALESCE(tw.updated_at, t.created_at) DESC, t.id DESC
     LIMIT ? OFFSET ?`,
    [...values, limit, offset]
  );
  return rows || [];
}

export async function countTechnicianWalletBalances(pool, { search = "", onlyPositiveBalance = false } = {}) {
  const { clause, values } = buildWalletSearchSql(search);
  const balanceClause = onlyPositiveBalance ? "AND COALESCE(tw.withdrawable_balance, 0) > 0" : "";
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM technicians t
     LEFT JOIN technician_wallets tw ON tw.technician_id = t.id
     WHERE 1 = 1
       ${balanceClause}
       ${clause}`,
    values
  );
  return Number(rows?.[0]?.total || 0);
}

function buildWithdrawalSearchSql(search) {
  if (!search) {
    return { clause: "", values: [] };
  }

  const like = `%${String(search).trim().toLowerCase()}%`;
  return {
    clause: `AND (
      LOWER(COALESCE(t.name, '')) LIKE ?
      OR LOWER(COALESCE(t.email, '')) LIKE ?
      OR LOWER(COALESCE(wr.upi_id, '')) LIKE ?
      OR LOWER(COALESCE(wr.beneficiary_name, '')) LIKE ?
      OR LOWER(COALESCE(wr.withdrawal_reference, '')) LIKE ?
      OR CAST(wr.technician_id AS CHAR) LIKE ?
    )`,
    values: [like, like, like, like, like, like],
  };
}

export async function listAdminWithdrawalRequests(
  pool,
  { status = "", search = "", limit = 20, offset = 0 } = {}
) {
  const { clause, values } = buildWithdrawalSearchSql(search);
  const normalizedStatus = String(status || "").trim().toLowerCase();
  const statusClause = normalizedStatus && normalizedStatus !== "all" ? "AND LOWER(wr.status) = ?" : "";
  const params = normalizedStatus && normalizedStatus !== "all" ? [...values, normalizedStatus] : values;

  const [rows] = await pool.query(
    `SELECT
       wr.*,
       t.name AS technician_name,
       t.email AS technician_email,
       po.id AS payout_id,
       po.payout_reference,
       po.status AS payout_status,
       po.payout_method,
       po.destination_reference,
       po.destination_name,
       po.external_reference AS payout_external_reference,
       po.processed_at AS payout_processed_at,
       po.created_at AS payout_created_at
     FROM withdrawal_requests wr
     JOIN technicians t ON t.id = wr.technician_id
     LEFT JOIN payouts po ON po.withdrawal_request_id = wr.id
     WHERE 1 = 1
       ${statusClause}
       ${clause}
     ORDER BY
       CASE
         WHEN LOWER(wr.status) = 'processing' THEN 0
         WHEN LOWER(wr.status) = 'pending' THEN 1
         ELSE 2
       END,
       wr.created_at DESC,
       wr.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return rows || [];
}

export async function countAdminWithdrawalRequests(pool, { status = "", search = "" } = {}) {
  const { clause, values } = buildWithdrawalSearchSql(search);
  const normalizedStatus = String(status || "").trim().toLowerCase();
  const statusClause = normalizedStatus && normalizedStatus !== "all" ? "AND LOWER(wr.status) = ?" : "";
  const params = normalizedStatus && normalizedStatus !== "all" ? [...values, normalizedStatus] : values;

  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM withdrawal_requests wr
     JOIN technicians t ON t.id = wr.technician_id
     WHERE 1 = 1
       ${statusClause}
       ${clause}`,
    params
  );

  return Number(rows?.[0]?.total || 0);
}
