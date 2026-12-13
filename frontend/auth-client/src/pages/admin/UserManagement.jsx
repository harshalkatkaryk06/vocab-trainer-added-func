import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { changeUserRole } from "../../api/admin";
import { useAuth } from "../../context/auth-context";
import { adminQueryKeys, useAdminUsers } from "../../queries/admin";
import { subscriptionQueryKeys } from "../../queries/subscriptions";
import { formatDateTime as fmtDate } from "../../utils/formatDateTime";
import {
  MobileRecordCard,
  RecordDetailSheet,
  DetailSection,
  DetailField,
  DetailActions,
} from "../../components/admin/MobileRecordCard";
import PaginationControls from "../../components/PaginationControls";

const SERIF = "font-['Playfair_Display',Georgia,'Times_New_Roman',serif]";

const roleBadge = (role) => {
  switch (role) {
    case "super_admin":
      return "bg-[#fb7185]/10 text-[#fb7185] border-[#fb7185]/20";
    case "admin":
      return "bg-[#f59e0b]/10 text-[#f59e0b] border-[#f59e0b]/20";
    default:
      return "bg-[#7c6cff]/10 text-[#7c6cff] border-[#7c6cff]/20";
  }
};

export default function UserManagement() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const usersQuery = useAdminUsers(user?.id, page);
  const users = usersQuery.data?.data || [];
  const totalPages = Math.max(1, Math.ceil((usersQuery.data?.count || 0) / 50));
  const loading = usersQuery.isPending;
  const [saving, setSaving] = useState(null);
  const [selectedUser, setSelectedUser] = useState(null);

  const changeRole = async (id, currentRole) => {
    const newRole = currentRole === "admin" ? "user" : "admin";
    setSaving(id);
    try {
      await changeUserRole(id, newRole);
      queryClient.setQueryData(adminQueryKeys.users(user?.id, page), (current) => ({
        ...current,
        data: current.data.map((u) => (u._id === id ? { ...u, role: newRole } : u)),
      }));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.admins(user?.id) }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.auditLogs(user?.id) }),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.securityEvents(user?.id) }),
        queryClient.invalidateQueries({ queryKey: subscriptionQueryKeys.systemHealth(user?.id) }),
      ]);
    } catch (e) {
      console.error(e);
      alert(e?.response?.data?.message || "Failed to change role");
    } finally {
      setSaving(null);
    }
  };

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
          User Management
        </h1>
        <p className="mt-1 text-[#9a9aae]">
          View and manage all user accounts. Admins can be promoted or demoted here.
        </p>
      </div>

      {/* ── Desktop table (preserved exactly) ── */}
      {isDesktop() && (
        <div className="admin-table-wrap rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18]">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-white/[0.07] bg-[#0f0f18]/50">
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Username</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Email</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Role</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Provider</th>
                <th className="px-6 py-4 text-xs uppercase tracking-[0.1em] text-[#6a6a7c]">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {users.map((u) => (
                <tr key={u._id} className="hover:bg-white/[0.02]">
                  <td className="px-6 py-4">{u.username}</td>
                  <td className="px-6 py-4 text-[#9a9aae]">{u.email}</td>
                  <td className="px-6 py-4">
                    <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded text-[10px] font-semibold border ${roleBadge(u.role)}`}>
                      {u.role.replace("_", " ")}
                    </span>
                  </td>
                  <td className="px-6 py-4 text-[#9a9aae]">{u.provider}</td>
                  <td className="px-6 py-4">
                    {u.role === "super_admin" ? (
                      <span className="text-[11px] text-[#6a6a7c]">Protected</span>
                    ) : (
                      <button
                        onClick={() => changeRole(u._id, u.role)}
                        disabled={saving === u._id}
                        className="cursor-pointer rounded px-3 py-1.5 text-[11px] font-medium transition-colors border border-white/[0.07] bg-transparent text-[#9a9aae] hover:text-[#b6abff] hover:bg-white/[0.03] disabled:opacity-50"
                      >
                        {saving === u._id ? "Saving…" : u.role === "admin" ? "Demote" : "Promote"}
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
          {users.map((u) => (
            <MobileRecordCard
              key={u._id}
              title={u.username}
              subtitle={u.email}
              onPress={() => setSelectedUser(u)}
              badge={
                u.role === "super_admin"
                  ? <span className="bg-[#fb7185]/10 text-[#fb7185] border-[#fb7185]/20 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter">{u.role.replace("_", " ")}</span>
                  : u.role === "admin"
                    ? <span className="bg-[#f59e0b]/10 text-[#f59e0b] border-[#f59e0b]/20 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter">{u.role.replace("_", " ")}</span>
                    : <span className="bg-[#7c6cff]/10 text-[#7c6cff] border-[#7c6cff]/20 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter">{u.role.replace("_", " ")}</span>
              }
              meta={
                <>
                  <span className="font-medium text-[#ededf2]">{u.provider}</span>
                  <span className="text-[11px] text-[#6a6a7c]">{fmtDate(u.createdAt)}</span>
                </>
              }
            />
          ))}
        </div>
      )}

      {!isDesktop() && users.length === 0 && (
        <div className="rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-16 text-center">
          <p className="text-[#9a9aae]">No users found.</p>
        </div>
      )}

      <PaginationControls page={page} totalPages={totalPages} onPageChange={setPage} label="User pages" />

      <RecordDetailSheet
        isOpen={!isDesktop() && selectedUser !== null}
        onClose={() => setSelectedUser(null)}
        title="User Details"
        tabletMode={!isDesktop() && window.innerWidth > 600 && window.innerWidth <= 1024}
      >
        {selectedUser && (
          <>
            <DetailSection label="Account Information">
              <DetailField label="Username" value={selectedUser.username} />
              <DetailField label="Email" value={selectedUser.email} />
              <DetailField label="Authentication Provider" value={selectedUser.provider} />
              <DetailField label="Account Role" value={selectedUser.role.replace("_", " ")} />
              <DetailField label="User ID" value={selectedUser._id} />
            </DetailSection>

            <DetailSection label="Registration">
              <DetailField label="Registered On" value={fmtDate(selectedUser.createdAt)} />
            </DetailSection>

            <DetailSection label="Administrative Actions">
              <DetailActions>
                {selectedUser.role !== "super_admin" && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      changeRole(selectedUser._id, selectedUser.role);
                      setSelectedUser(null);
                    }}
                    disabled={saving === selectedUser._id}
                    className="cursor-pointer rounded-[12px] border-[0.5px] border-white/[0.07] bg-transparent px-4 py-3 text-[13px] font-medium text-[#b6abff] hover:text-[#ededf2] hover:bg-white/[0.03] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {saving === selectedUser._id ? "Saving…" : selectedUser.role === "admin" ? "Demote to User" : "Promote to Admin"}
                  </button>
                )}
                {selectedUser.role === "super_admin" && (
                  <button
                    disabled
                    className="cursor-pointer rounded-[12px] border-[0.5px] border-white/[0.07] bg-transparent px-4 py-3 text-[13px] font-medium text-[#6a6a7c] disabled:opacity-60"
                  >
                    Protected Role
                  </button>
                )}
              </DetailActions>
            </DetailSection>
          </>
        )}
      </RecordDetailSheet>

      {isDesktop() && users.length === 0 && (
        <div className="rounded-[20px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-16 text-center">
          <p className="text-[#9a9aae]">No users found.</p>
        </div>
      )}
    </div>
  );
}
