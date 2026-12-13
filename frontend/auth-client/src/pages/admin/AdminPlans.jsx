import { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../../context/auth-context";
import { savePlan, switchMyPlan } from "../../api/subscriptions";
import { subscriptionQueryKeys, useAdminPlans } from "../../queries/subscriptions";
import {
  MobileRecordCard,
  RecordDetailSheet,
  DetailSection,
  DetailField,
  DetailActions,
} from "../../components/admin/MobileRecordCard";

const SERIF = "font-['Playfair_Display',Georgia,'Times_New_Roman',serif]";

const planTypeColor = (name) =>
  name === "paid"
    ? "bg-[#fb7185]/10 text-[#fb7185] border-[#fb7185]/20"
    : "bg-[#7c6cff]/10 text-[#7c6cff] border-[#7c6cff]/20";

export default function AdminPlans() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const plansQuery = useAdminPlans(user?.id);
  const plans = plansQuery.data?.data || [];
  const switchablePlans = plans.filter((plan) => plan.isActive && plan.isPublic);
  const loading = plansQuery.isPending;
  const [saving, setSaving] = useState(null);
  const [switching, setSwitching] = useState(null);
  const [msg, setMsg] = useState(null);
  const [selectedPlan, setSelectedPlan] = useState(null);
  const [windowWidth, setWindowWidth] = useState(
    typeof window !== "undefined" ? window.innerWidth : 1440
  );

  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const isDesktop = () => windowWidth > 760;

  const togglePlan = async (plan) => {
    setSaving(plan._id);
    try {
      const res = await savePlan({
        _id: plan._id,
        name: plan.name,
        displayName: plan.displayName,
        description: plan.description,
        aiCalls: plan.aiCalls,
        durationDays: plan.durationDays,
        price: plan.price,
        currency: plan.currency,
        isActive: !plan.isActive,
        isPublic: plan.isPublic,
        sortOrder: plan.sortOrder,
      });
      if (res.data.success) {
        setMsg({
          type: "ok",
          text: `Plan ${!plan.isActive ? "activated" : "deactivated"}.`,
        });
        queryClient.setQueryData(
          subscriptionQueryKeys.adminPlans(user?.id),
          (current) => ({
            ...current,
            data: current.data.map((p) =>
              p._id === plan._id ? { ...p, isActive: !p.isActive } : p
            ),
          })
        );
        await queryClient.invalidateQueries({
          queryKey: subscriptionQueryKeys.plans,
        });
      } else {
        setMsg({ type: "err", text: res.data.message || "Failed to update plan." });
      }
    } catch (e) {
      setMsg({ type: "err", text: e?.response?.data?.message || "Failed to update plan." });
    } finally {
      setSaving(null);
    }
  };

  const switchPlan = async (plan) => {
    setSwitching(plan._id);
    setMsg(null);
    try {
      const res = await switchMyPlan(plan._id);
      if (res.data.success) {
        setMsg({
          type: "ok",
          text: `Your plan has been switched to "${res.data.data.planSnapshot.displayName}". Note: manually switched plans are not eligible for refunds.`,
        });
        await queryClient.invalidateQueries({
          queryKey: subscriptionQueryKeys.plans,
        });
        await queryClient.invalidateQueries({
          queryKey: subscriptionQueryKeys.entitlement(user?.id),
        });
      } else {
        setMsg({ type: "err", text: res.data.message || "Failed to switch plan." });
      }
    } catch (e) {
      setMsg({ type: "err", text: e?.response?.data?.message || "Failed to switch plan." });
    } finally {
      setSwitching(null);
    }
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
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <h1 className={`${SERIF} m-0 text-[34px] font-bold tracking[-0.01em] text-[#ededf2]`}>
              Plans
            </h1>
            <p className="mt-1 text-[#9a9aae]">
              Manage subscription plans. Activate or deactivate plans to control availability.
            </p>
          </div>
          <Link
            to="/admin/plans/create"
            className="cursor-pointer rounded-[12px] bg-[#7c6cff] px-5 py-3 text-sm font-semibold text-white shadow-[0_8px_22px_-8px_rgba(124,108,255,0.7)] transition-transform hover:-translate-y-px"
          >
            + Add New Plan
          </Link>
        </div>
      </div>

      {/* ── Super Admin: Switch My Plan ── */}
      {user?.role === "super_admin" && (
        <div className="rounded-[20px] border-[0.5px] border-[#fb7185]/20 bg-[#fb7185]/10 p-6 sm:p-8">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
            <div>
              <h2 className={`${SERIF} m-0 text-[24px] font-bold tracking[-0.01em] text-[#ededf2]`}>
                Switch My Plan
              </h2>
              <p className="mt-1 text-sm text-[#9a9aae]">
                Switch your plan instantly without payment. Manually switched plans are{" "}
                <span className="font-semibold text-[#fb7185]">not eligible for refunds</span>.
              </p>
            </div>
            <select
              value={selectedPlan?._id || ""}
              disabled={switching !== null}
              onChange={(e) => {
                const pid = e.target.value;
                setSelectedPlan(switchablePlans.find((p) => p._id === pid) || null);
              }}
              className="rounded-[10px] border-[0.5px] border-white/[0.07] bg-white/[0.02] px-3 py-2 text-[12px] text-[#ededf2] outline-none focus:border-[#7c6cff]/50"
            >
              <option value="">Select a plan…</option>
              {switchablePlans.map((p) => (
                <option key={p._id} value={p._id}>
                  {p.displayName} ({p.name === "free" ? "Free" : `$${p.price} ${p.currency}`})
                </option>
              ))}
            </select>
          </div>

          {selectedPlan && (
            <div className="flex items-center gap-4 sm:gap-6">
              <div className="flex-1">
                <div className="text-xs uppercase tracking-[0.1em] text-[#6a6a7c] mb-1">
                  New Plan
                </div>
                <div className="flex items-baseline gap-1">
                  <span className={`${SERIF} text-[20px] font-bold text-[#ededf2]`}>
                    {selectedPlan.displayName}
                  </span>
                  <span className="text-[11px] text-[#9a9aae]">
                    {selectedPlan.price === 0 ? "Free" : `$${selectedPlan.price} ${selectedPlan.currency}`}
                  </span>
                </div>
                <div className="mt-1 text-[11px] text-[#9a9aae]">
                  {selectedPlan.aiCalls === "unlimited" ? "Unlimited AI calls" : `${selectedPlan.aiCalls} AI calls/day`}
                </div>
                {selectedPlan.durationDays && (
                  <div className="mt-0.5 text-[11px] text-[#9a9aae]">
                    Valid for {selectedPlan.durationDays} days
                  </div>
                )}
              </div>
              <button
                onClick={() => switchPlan(selectedPlan)}
                disabled={switching !== null}
                className="cursor-pointer rounded-[12px] bg-[#7c6cff] px-6 py-3 text-sm font-semibold text-white shadow-[0_8px_22px_-8px_rgba(124,108,255,0.7)] transition-transform hover:-translate-y-px disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {switching !== null ? "Switching…" : "Switch Plan"}
              </button>
            </div>
          )}
        </div>
      )}
      {isDesktop() && (
        <div className="admin-table-wrap rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18]">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-white/[0.07] bg-[#0f0f18]/50">
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Plan</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Type</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">AI Calls</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Price</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Duration</th>
                <th className="whitespace-nowrap px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Status</th>
                <th className="whitespace-nowrap px-6 py-4 text-right text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {plans.map((p) => (
                <tr key={p._id} className="hover:bg-white/[0.02]">
                  <td className="px-6 py-4">
                    <div className="font-medium text-[#ededf2]">{p.displayName}</div>
                    <div className="text-[12px] text-[#9a9aae]">{p.description || "—"}</div>
                  </td>
                  <td className="px-6 py-4">
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border ${planTypeColor(p.name)}`}>
                      {p.name}
                    </span>
                  </td>
                  <td className="px-6 py-4 text-[#9a9aae]">
                    {p.aiCalls === "unlimited" ? "Unlimited" : `${p.aiCalls} / day`}
                  </td>
                  <td className="px-6 py-4 text-[#9a9aae]">
                    ${p.price === 0 ? "Free" : `$${p.price} ${p.currency}`}
                  </td>
                  <td className="px-6 py-4 text-[#9a9aae]">
                    {p.durationDays ? `${p.durationDays} days` : "No expiration"}
                  </td>
                  <td className="whitespace-nowrap px-6 py-4">
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border ${
                      p.isActive
                        ? "bg-[#5ee08a]/10 text-[#5ee08a] border-[#5ee08a]/20"
                        : "bg-[#9a9aae]/10 text-[#9a9aae] border-[#9a9aae]/20"
                    }`}>
                      {p.isActive ? "Active" : "Inactive"}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-6 py-4 text-right">
                    <button
                      onClick={() => togglePlan(p)}
                      disabled={saving === p._id}
                      className="inline-flex cursor-pointer rounded px-3 py-1.5 text-[11px] font-medium transition-colors border border-white/[0.07] bg-transparent text-[#9a9aae] hover:text-[#b6abff] hover:bg-white/[0.03] disabled:opacity-50"
                    >
                      {saving === p._id ? "…" : p.isActive ? "Deactivate" : "Activate"}
                    </button>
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
          {plans.map((p) => (
            <MobileRecordCard
              key={p._id}
              title={p.displayName}
              subtitle={p.description || "—"}
              onPress={() => setSelectedPlan(p)}
              badge={
                p.name === "paid"
                  ? <span className="bg-[#fb7185]/10 text-[#fb7185] border-[#fb7185]/20 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter">{p.name}</span>
                  : <span className="bg-[#7c6cff]/10 text-[#7c6cff] border-[#7c6cff]/20 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter">{p.name}</span>
              }
              topRight={
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePlan(p);
                  }}
                  disabled={saving === p._id}
                  className={`cursor-pointer rounded-[10px] border-[0.5px] ${
                    p.isActive
                      ? "border-[#fb7185]/20 bg-[#fb7185]/10 text-[#fb7185]"
                      : "border-white/[0.07] text-[#9a9aae]"
                  } px-3 py-1.5 text-[11px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${p.isActive ? "hover:bg-[#fb7185]/20" : "hover:text-[#b6abff] hover:bg-white/[0.03]"}`}
                >
                  {saving === p._id ? "…" : p.isActive ? "Deactivate" : "Activate"}
                </button>
              }
              meta={
                <>
                  <span className="font-medium text-[#ededf2]">
                    {p.aiCalls === "unlimited" ? "Unlimited AI calls" : `${p.aiCalls} AI calls / day`}
                  </span>
                  <span className="text-[11px] text-[#9a9aae]">
                    ${p.price === 0 ? "Free" : `$${p.price} ${p.currency}`}
                  </span>
                </>
              }
            />
          ))}
        </div>
      )}

      {!isDesktop() && plans.length === 0 && (
        <div className="rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-16 text-center">
          <p className="text-[#9a9aae]">No plans found.</p>
        </div>
      )}

      <RecordDetailSheet
        isOpen={!isDesktop() && selectedPlan !== null}
        onClose={() => setSelectedPlan(null)}
        title="Plan Details"
        tabletMode={!isDesktop() && windowWidth > 600 && windowWidth <= 1024}
      >
        {selectedPlan && (
          <>
            <DetailSection label="Plan Summary">
              <DetailField label="Plan Name" value={selectedPlan.displayName} />
              <DetailField label="Type" value={selectedPlan.name} />
              <DetailField label="Description" value={selectedPlan.description || "—"} />
              <DetailField label="AI Calls" value={selectedPlan.aiCalls === "unlimited" ? "Unlimited" : `${selectedPlan.aiCalls} / day`} />
              <DetailField label="Price" value={selectedPlan.price === 0 ? "Free" : `$${selectedPlan.price} ${selectedPlan.currency}`} />
              <DetailField label="Duration" value={selectedPlan.durationDays ? `${selectedPlan.durationDays} days` : "No expiration"} />
            </DetailSection>

            <DetailSection label="Status">
              <DetailField label="Active" value={selectedPlan.isActive ? "Yes" : "No"} />
              <DetailField label="Public" value={selectedPlan.isPublic ? "Yes" : "No"} />
              <DetailField label="Plan ID" value={selectedPlan._id} />
            </DetailSection>

            <DetailSection label="Administrative Actions">
              <DetailActions>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePlan(selectedPlan);
                    setSelectedPlan(null);
                  }}
                  disabled={saving === selectedPlan._id}
                  className={`cursor-pointer rounded-[12px] border-[0.5px] ${
                    selectedPlan.isActive
                      ? "border-[#fb7185]/20 bg-[#fb7185]/10 text-[#fb7185]"
                      : "border-[#7c6cff]/20 bg-[#7c6cff]/10 text-[#7c6cff]"
                  } px-4 py-3 text-[13px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  {saving === selectedPlan._id ? "…" : selectedPlan.isActive ? "Deactivate Plan" : "Activate Plan"}
                </button>
              </DetailActions>
            </DetailSection>
          </>
        )}
      </RecordDetailSheet>

      {isDesktop() && plans.length === 0 && (
        <div className="rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-16 text-center">
          <p className="text-[#9a9aae]">No plans found.</p>
        </div>
      )}

      {msg && (
        <div
          className={`mt-4 rounded-[10px] border-[0.5px] px-3.5 py-2.5 text-[13px] ${
            msg.type === "ok"
              ? "border-[rgba(94,224,138,0.3)] bg-[rgba(94,224,138,0.1)] text-[#5ee08a]"
              : "border-[rgba(255,123,123,0.25)] bg-[rgba(255,123,123,0.1)] text-[#ff7b7b]"
          }`}
        >
          {msg.text}
        </div>
      )}
    </div>
  );
}

