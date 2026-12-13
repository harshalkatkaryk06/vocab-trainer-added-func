import { useState } from "react";
import { useAuth } from "../../context/auth-context";
import { useAdminPayments, usePaymentCancellationRequests } from "../../queries/admin";
import { formatDateTime as fmtDate } from "../../utils/formatDateTime";
import {
  MobileRecordCard,
  RecordDetailSheet,
  DetailSection,
  DetailField,
} from "../../components/admin/MobileRecordCard";
import PaginationControls from "../../components/PaginationControls";

const SERIF = "font-['Playfair_Display',Georgia,'Times_New_Roman',serif]";

const statusColor = (s) => {
  switch (s) {
    case "paid":
      return "text-[#5ee08a] bg-[#5ee08a]/10 border-[#5ee08a]/20";
    case "refunded":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "created":
      return "text-[#7c6cff] bg-[#7c6cff]/10 border-[#7c6cff]/20";
    case "failed":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "cancelled":
      return "text-[#9a9aae] bg-[#9a9aae]/10 border-[#9a9aae]/20";
    default:
      return "text-[#9a9aae] bg-[#9a9aae]/10 border-[#9a9aae]/20";
  }
};

const refundStatusColor = (s) => {
  switch (s) {
    case "processed":
      return "text-[#5ee08a] bg-[#5ee08a]/10 border-[#5ee08a]/20";
    case "failed":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "pending":
      return "text-[#7c6cff] bg-[#7c6cff]/10 border-[#7c6cff]/20";
    default:
      return "text-[#9a9aae] bg-[#9a9aae]/10 border-[#9a9aae]/20";
  }
};

const cancellationRequestStatusColor = (s) => {
  switch (s) {
    case "pending_review":
      return "text-[#f5b942] bg-[#f5b942]/10 border-[#f5b942]/20";
    case "approved":
      return "text-[#7c6cff] bg-[#7c6cff]/10 border-[#7c6cff]/20";
    case "rejected":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "completed":
      return "text-[#5ee08a] bg-[#5ee08a]/10 border-[#5ee08a]/20";
    case "refund_initiated":
      return "text-[#7c6cff] bg-[#7c6cff]/10 border-[#7c6cff]/20";
    case "refund_processed":
      return "text-[#5ee08a] bg-[#5ee08a]/10 border-[#5ee08a]/20";
    case "refund_failed":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "completed_no_refund":
      return "text-[#9a9aae] bg-[#9a9aae]/10 border-[#9a9aae]/20";
    case "rolled_back":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "requested":
      return "text-[#f5b942] bg-[#f5b942]/10 border-[#f5b942]/20";
    default:
      return "text-[#9a9aae] bg-[#9a9aae]/10 border-[#9a9aae]/20";
  }
};

const fmtMoney = (paise, currency = "INR") => {
  const amount = paise / 100;
  return `${currency} ${amount.toFixed(2)}`;
};

export default function AdminPayments() {
  const { user } = useAuth();
  const [page, setPage] = useState(1);
  const paymentsQuery = useAdminPayments(user?.id, page);
  const payments = paymentsQuery.data?.data || [];
  const transactionIds = payments.map((payment) => payment._id);
  const cancellationRequestsQuery = usePaymentCancellationRequests(
    user?.id,
    user?.role === "super_admin" && !paymentsQuery.isFetching,
    transactionIds
  );
  const totalPages = Math.max(1, Math.ceil((paymentsQuery.data?.count || 0) / 50));
  const cancellationRequests = cancellationRequestsQuery.data?.data || [];
  const loading = paymentsQuery.isFetching ||
    (user?.role === "super_admin" && cancellationRequestsQuery.isPending);
  const [selectedPayment, setSelectedPayment] = useState(null);

  const cancellationMap = new Map();
  cancellationRequests.forEach((cr) => {
    const transactionId = cr.transactionId.toString();
    if (!cancellationMap.has(transactionId)) cancellationMap.set(transactionId, cr);
  });

  const isDesktop = () => {
    if (typeof window === "undefined") return true;
    return window.innerWidth > 760;
  };

  if (loading) {
    return (
      <div className="flex min-h-[400px] items-center justify-center">
        <div className="inline-block animate-spin text-3xl text-[#b6abff]">⟳</div>
      </div>
    );
  }

  let paymentUser, paymentUserId, cr;
  if (selectedPayment) {
    paymentUser = selectedPayment.userId;
    paymentUserId =
      paymentUser?._id?.toString() || paymentUser?.toString?.() || "—";
    cr = cancellationMap.get(selectedPayment._id.toString());
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className={`${SERIF} m-0 text-[34px] font-bold tracking[-0.01em] text-[#ededf2]`}>
          Payments
        </h1>
        <p className="mt-1 text-[#9a9aae]">
          View payment history, status, and transaction references.
        </p>
      </div>

      {/* ── Desktop table (preserved exactly) ── */}
      {isDesktop() && (
        <div className="admin-table-wrap rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18]">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-white/[0.07] bg-[#0f0f18]/50">
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Date</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">User</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Plan</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Amount</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Refund Amount</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Refund Status</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Status</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Transaction ID</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Refund ID</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Cancellation Request</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {payments.map((p) => {
                const cr = cancellationMap.get(p._id.toString());
                const paymentUser = p.userId;
                const userId =
                  paymentUser?._id?.toString() || paymentUser?.toString?.() || "—";
                return (
                  <tr key={p._id} className="hover:bg-white/[0.02]">
                    <td className="px-6 py-4 text-[#9a9aae] text-[12px]">{fmtDate(p.createdAt)}</td>
                    <td className="px-6 py-4">
                      <div className="break-all font-mono text-xs text-[#b6abff]">{userId}</div>
                      {paymentUser?.email && (
                        <div className="mt-1 break-all text-[11px] text-[#9a9aae]">
                          {paymentUser.email}
                        </div>
                      )}
                    </td>
                    <td className="px-6 py-4 text-[#9a9aae]">{p.planSnapshot?.displayName || "—"}</td>
                    <td className="px-6 py-4 text-[#9a9aae]">${(p.amount / 100).toFixed(2)} {p.currency}</td>
                    <td className="px-6 py-4 text-[#9a9aae]">
                      {p.refundAmount ? `${(p.refundAmount / 100).toFixed(2)}` : "—"}
                    </td>
                    <td className="px-6 py-4">
                      {p.refundStatus ? (
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border ${refundStatusColor(p.refundStatus)}`}>
                          {p.refundStatus}
                        </span>
                      ) : (
                        <span className="text-[10px] text-[#9a9aae]">—</span>
                      )}
                    </td>
                    <td className="px-6 py-4">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border ${statusColor(p.status)}`}>
                        {p.status}
                      </span>
                    </td>
                    <td className="px-6 py-4 text-xs font-mono text-[#b6abff]">
                      {p.razorpayPaymentId || p.razorpayOrderId || "—"}
                    </td>
                    <td className="px-6 py-4 text-xs font-mono text-[#b6abff]">
                      {p.refundId || "—"}
                    </td>
                    <td className="px-6 py-4">
                      {cr ? (
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border ${cancellationRequestStatusColor(cr.status)}`}>
                          {cr.status}
                        </span>
                      ) : (
                        <span className="text-[10px] text-[#9a9aae]">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Mobile card view ── */}
      {!isDesktop() && (
        <div className="space-y-3">
          {payments.map((p) => {
            return (
              <MobileRecordCard
                key={p._id}
                title={paymentUser?.email || "Unknown User"}
                subtitle={fmtMoney(p.amount, p.currency)}
                onPress={() => setSelectedPayment(p)}
                badge={
                  p.status === "paid"
                    ? <span className="bg-[#5ee08a]/10 text-[#5ee08a] border-[#5ee08a]/20 rounded px-2 py-0.5 text-[10px] font-bold">{p.status}</span>
                    : p.status === "refunded"
                      ? <span className="bg-[#fb7185]/10 text-[#fb7185] border-[#fb7185]/20 rounded px-2 py-0.5 text-[10px] font-bold">{p.status}</span>
                      : p.status === "created"
                        ? <span className="bg-[#7c6cff]/10 text-[#7c6cff] border-[#7c6cff]/20 rounded px-2 py-0.5 text-[10px] font-bold">{p.status}</span>
                        : p.status === "failed"
                          ? <span className="bg-[#fb7185]/10 text-[#fb7185] border-[#fb7185]/20 rounded px-2 py-0.5 text-[10px] font-bold">{p.status}</span>
                          : <span className="bg-[#9a9aae]/10 text-[#9a9aae] border-[#9a9aae]/20 rounded px-2 py-0.5 text-[10px] font-bold">{p.status}</span>
                }
                meta={
                  <>
                    <span className="font-medium text-[#ededf2]">{p.planSnapshot?.displayName || "—"}</span>
                    <span className="text-[11px] text-[#6a6a7c]">{fmtDate(p.createdAt)}</span>
                  </>
                }
              />
            );
          })}
        </div>
      )}

      {!isDesktop() && payments.length === 0 && (
        <div className="rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-16 text-center">
          <p className="text-[#9a9aae]">No payments found.</p>
        </div>
      )}

      <PaginationControls
        page={page}
        totalPages={totalPages}
        onPageChange={(nextPage) => { setSelectedPayment(null); setPage(nextPage); }}
        disabled={paymentsQuery.isFetching}
        label="Payment pages"
      />

      <RecordDetailSheet
        isOpen={!isDesktop() && selectedPayment !== null}
        onClose={() => setSelectedPayment(null)}
        title="Payment Details"
        tabletMode={!isDesktop() && window.innerWidth > 600 && window.innerWidth <= 1024}
      >
        {selectedPayment && (
          <>
            <DetailSection label="Payment Summary">
              <DetailField label="Status" value={selectedPayment.status} />
              <DetailField label="Amount" value={fmtMoney(selectedPayment.amount, selectedPayment.currency)} />
              <DetailField label="Plan" value={selectedPayment.planSnapshot?.displayName || "—"} />
              <DetailField label="Date" value={fmtDate(selectedPayment.createdAt)} />
            </DetailSection>

            <DetailSection label="Transaction Information">
              <DetailField label="Transaction ID" value={selectedPayment.razorpayPaymentId || selectedPayment.razorpayOrderId || "—"} />
              <DetailField label="Order ID" value={selectedPayment.razorpayOrderId || "—"} />
            </DetailSection>

            <DetailSection label="Refund Information">
              <DetailField label="Refund Status" value={selectedPayment.refundStatus || "—"} />
              <DetailField label="Refund Amount" value={selectedPayment.refundAmount ? `${(selectedPayment.refundAmount / 100).toFixed(2)}` : "—"} />
              <DetailField label="Refund ID" value={selectedPayment.refundId || "—"} />
            </DetailSection>

            <DetailSection label="Cancellation Request">
              <DetailField label="Status" value={cr ? cr.status : "—"} />
            </DetailSection>

            <DetailSection label="User Information">
              <DetailField label="User ID" value={paymentUserId} />
              <DetailField label="Email" value={paymentUser?.email || "—"} />
            </DetailSection>
          </>
        )}
      </RecordDetailSheet>

      {isDesktop() && payments.length === 0 && (
        <div className="rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-16 text-center">
          <p className="text-[#9a9aae]">No payments found.</p>
        </div>
      )}
    </div>
  );
}
