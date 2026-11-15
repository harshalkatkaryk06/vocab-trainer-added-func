import { useState } from "react";
import { useAuth } from "../../context/AuthContext";
import { useAlerts, useResolveAlert } from "../../queries/alerts";
import {
  MobileRecordCard,
  RecordDetailSheet,
  DetailSection,
  DetailField,
  DetailActions,
} from "../../components/admin/MobileRecordCard";

const SERIF = "font-['Playfair_Display',Georgia,'Times_New_Roman',serif]";

const severityColor = (s) => {
  switch (s) {
    case "CRITICAL":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "WARNING":
      return "text-[#f59e0b] bg-[#f59e0b]/10 border-[#f59e0b]/20";
    default:
      return "text-[#7c6cff] bg-[#7c6cff]/10 border-[#7c6cff]/20";
  }
};

const categoryColor = (c) => {
  switch (c) {
    case "authentication":
      return "text-[#7c6cff] bg-[#7c6cff]/10 border-[#7c6cff]/20";
    case "application":
      return "text-[#60a5fa] bg-[#60a5fa]/10 border-[#60a5fa]/20";
    case "security":
      return "text-[#fb7185] bg-[#fb7185]/10 border-[#fb7185]/20";
    case "payment":
      return "text-[#f59e0b] bg-[#f59e0b]/10 border-[#f59e0b]/20";
    case "system":
      return "text-[#10b981] bg-[#10b981]/10 border-[#10b981]/20";
    default:
      return "text-[#9a9aae] bg-[#9a9aae]/10 border-[#9a9aae]/20";
  }
};

const fmtDate = (d) =>
  new Date(d).toLocaleString(undefined, {
    day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });

export default function AlertHistory() {
  const { user } = useAuth();
  const alertsQuery = useAlerts(user?.id, { limit: 100 });
  const resolveAlertMutation = useResolveAlert(user?.id);
  const alerts = alertsQuery.data?.data || [];
  const loading = alertsQuery.isPending;
  const [filterCategory, setFilterCategory] = useState("all");
  const [filterSeverity, setFilterSeverity] = useState("all");
  const [selectedAlert, setSelectedAlert] = useState(null);

  const filtered = alerts.filter((a) => {
    if (filterCategory !== "all" && a.category !== filterCategory) return false;
    if (filterSeverity !== "all" && a.severity !== filterSeverity) return false;
    return true;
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

  return (
    <div className="space-y-6">
      <div>
        <h1 className={`${SERIF} m-0 text-[34px] font-bold tracking[-0.01em] text-[#ededf2]`}>
          Alert History
        </h1>
        <p className="mt-1 text-[#9a9aae]">
          Complete history of all monitoring alerts with filtering and resolution tracking.
        </p>
      </div>

      {/* Filters: stacked vertically on mobile, horizontal on desktop */}
      <div
        className={`
          flex gap-4
          ${isDesktop() ? "flex-wrap" : "flex-col"}
          ${!isDesktop() ? "items-start" : "items-center"}
        `}
      >
        <div className="flex items-center gap-2 min-w-[150px]">
          <span className="text-[11px] uppercase tracking-[0.1em] text-[#6a6a7c]">Category</span>
          <select
            value={filterCategory}
            onChange={(e) => setFilterCategory(e.target.value)}
            className={`rounded-[10px] border-[0.5px] border-white/[0.07] bg-white/[0.02] px-3 py-2 text-[12px] text-[#ededf2] outline-none focus:border-[#7c6cff]/50 ${
              !isDesktop() ? "w-full" : ""
            }`}
          >
            <option value="all">All Categories</option>
            <option value="authentication">Authentication</option>
            <option value="application">Application</option>
            <option value="security">Security</option>
            <option value="payment">Payment</option>
            <option value="system">System</option>
          </select>
        </div>
        <div className="flex items-center gap-2 min-w-[150px]">
          <span className="text-[11px] uppercase tracking-[0.1em] text-[#6a6a7c]">Severity</span>
          <select
            value={filterSeverity}
            onChange={(e) => setFilterSeverity(e.target.value)}
            className={`rounded-[10px] border-[0.5px] border-white/[0.07] bg-white/[0.02] px-3 py-2 text-[12px] text-[#ededf2] outline-none focus:border-[#7c6cff]/50 ${
              !isDesktop() ? "w-full" : ""
            }`}
          >
            <option value="all">All Severities</option>
            <option value="INFO">Info</option>
            <option value="WARNING">Warning</option>
            <option value="CRITICAL">Critical</option>
          </select>
        </div>
      </div>

      {/* ── Desktop table (preserved exactly) ── */}
      {isDesktop() && (
        <div className="admin-table-wrap rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18]">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-white/[0.07] bg-[#0f0f18]/50">
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Time</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Type</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Category</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Severity</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">User</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {filtered.map((a) => (
                <tr key={a._id} className="hover:bg-white/[0.02]">
                  <td className="px-6 py-4 text-[#9a9aae] text-[12px]">{fmtDate(a.createdAt)}</td>
                  <td className="px-6 py-4 text-xs font-mono text-[#b6abff]">{a.type}</td>
                  <td className="px-6 py-4">
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border ${categoryColor(a.category)}`}>
                      {a.category}
                    </span>
                  </td>
                  <td className="px-6 py-4">
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border ${severityColor(a.severity)}`}>
                      {a.severity}
                    </span>
                  </td>
                  <td className="px-6 py-4">{a.userEmail || "—"}</td>
                  <td className="px-6 py-4">
                    {a.resolved ? (
                      <span className="text-[11px] text-[#5ee08a]">Resolved</span>
                    ) : (
                      <button
                        onClick={() => resolveAlertMutation.mutateAsync(a._id)}
                        className="cursor-pointer rounded px-3 py-1 text-[11px] font-medium transition-colors border border-[#7c6cff]/20 bg-[#7c6cff]/10 text-[#7c6cff] hover:bg-[#7c6cff]/20"
                      >
                        Resolve
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Mobile card view ── */}
      {!isDesktop() && (
        <div className="space-y-3">
          {filtered.map((a) => (
            <MobileRecordCard
              key={a._id}
              title={a.type}
              subtitle={a.userEmail || "—"}
              onPress={() => setSelectedAlert(a)}
              badge={
                a.severity === "CRITICAL"
                  ? <span className="bg-[#fb7185]/10 text-[#fb7185] border-[#fb7185]/20 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter">{a.severity}</span>
                  : a.severity === "WARNING"
                    ? <span className="bg-[#f59e0b]/10 text-[#f59e0b] border-[#f59e0b]/20 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter">{a.severity}</span>
                    : <span className="bg-[#7c6cff]/10 text-[#7c6cff] border-[#7c6cff]/20 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter">{a.severity}</span>
              }
              meta={
                <>
                  <span className="font-medium text-[#ededf2]">{a.category}</span>
                  <span className="text-[11px] text-[#9a9aae]">{fmtDate(a.createdAt)}</span>
                </>
              }
              actions={
                !a.resolved ? (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      resolveAlertMutation.mutateAsync(a._id);
                      setSelectedAlert(null);
                    }}
                    className="cursor-pointer rounded-[10px] border-[0.5px] border-[#7c6cff]/20 bg-[#7c6cff]/10 px-3 py-1.5 text-[11px] font-medium text-[#7c6cff] hover:bg-[#7c6cff]/20"
                  >
                    Resolve
                  </button>
                ) : (
                  <span className="text-[11px] text-[#5ee08a]">Resolved</span>
                )
              }
            />
          ))}
        </div>
      )}

      {!isDesktop() && filtered.length === 0 && (
        <div className="rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-16 text-center">
          <p className="text-[#9a9aae]">No alerts found.</p>
        </div>
      )}

      <RecordDetailSheet
        isOpen={!isDesktop() && selectedAlert !== null}
        onClose={() => setSelectedAlert(null)}
        title="Alert Details"
        tabletMode={!isDesktop() && window.innerWidth > 600 && window.innerWidth <= 1024}
      >
        {selectedAlert && (
          <>
            <DetailSection label="Alert Summary">
              <DetailField label="Alert Type" value={selectedAlert.type} />
              <DetailField label="Category" value={selectedAlert.category} />
              <DetailField label="Severity" value={selectedAlert.severity} />
              <DetailField label="Status" value={selectedAlert.resolved ? "Resolved" : "Open"} />
              <DetailField label="Time" value={fmtDate(selectedAlert.createdAt)} />
              <DetailField label="Alert ID" value={selectedAlert._id} />
            </DetailSection>

            <DetailSection label="User Information">
              <DetailField label="User Email" value={selectedAlert.userEmail || "—"} />
            </DetailSection>

            {selectedAlert.metadata && (
              <DetailSection label="Alert Details">
                {Object.entries(selectedAlert.metadata).map(([key, value]) => (
                  <DetailField
                    key={key}
                    label={key.charAt(0).toUpperCase() + key.slice(1)}
                    value={
                      typeof value === "object"
                        ? JSON.stringify(value)
                        : String(value)
                    }
                  />
                ))}
              </DetailSection>
            )}

            <DetailSection label="Administrative Actions">
              <DetailActions>
                {!selectedAlert.resolved && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      resolveAlertMutation.mutateAsync(selectedAlert._id);
                      setSelectedAlert(null);
                    }}
                    className="cursor-pointer rounded-[12px] border-[0.5px] border-[#7c6cff]/20 bg-[#7c6cff]/10 px-4 py-3 text-[13px] font-medium text-[#7c6cff] hover:bg-[#7c6cff]/20"
                  >
                    Resolve Alert
                  </button>
                )}
                {selectedAlert.resolved && (
                  <button
                    disabled
                    className="cursor-pointer rounded-[12px] border-[0.5px] border-white/[0.07] bg-transparent px-4 py-3 text-[13px] font-medium text-[#6a6a7c] disabled:opacity-60"
                  >
                    Already Resolved
                  </button>
                )}
              </DetailActions>
            </DetailSection>
          </>
        )}
      </RecordDetailSheet>

      {isDesktop() && filtered.length === 0 && (
        <div className="rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-16 text-center">
          <p className="text-[#9a9aae]">No alerts found.</p>
        </div>
      )}
    </div>
  );
}
