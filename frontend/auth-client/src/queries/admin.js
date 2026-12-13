import { useQuery } from "@tanstack/react-query";
import {
  getAdminUsers,
  getAdmins,
  getAuditLogs,
  getSecurityEvents,
} from "../api/admin";
import { getAllPayments, getCancellationRequests } from "../api/subscriptions";
import { fetchApiData } from "./apiData";

export const adminQueryKeys = {
  users: (userId, page) => page === undefined ? ["adminUsers", userId] : ["adminUsers", userId, page],
  admins: (userId, page) => page === undefined ? ["admins", userId] : ["admins", userId, page],
  auditLogs: (userId, params) =>
    params === undefined ? ["auditLogs", userId] : ["auditLogs", userId, params],
  securityEvents: (userId, params) =>
    params === undefined ? ["securityEvents", userId] : ["securityEvents", userId, params],
  payments: (userId, page) => page === undefined ? ["adminPayments", userId] : ["adminPayments", userId, page],
  cancellationRequests: (userId, transactionIds) => ["paymentCancellationRequests", userId, transactionIds],
};

export function useAdminUsers(userId, page = 1) {
  return useQuery({
    queryKey: adminQueryKeys.users(userId, page),
    queryFn: () => fetchApiData(() => getAdminUsers({ page, limit: 50 })),
    enabled: Boolean(userId),
    placeholderData: (previousData) => previousData,
  });
}

export function useAdmins(userId, page = 1) {
  return useQuery({
    queryKey: adminQueryKeys.admins(userId, page),
    queryFn: () => fetchApiData(() => getAdmins({ page, limit: 50 })),
    enabled: Boolean(userId),
    placeholderData: (previousData) => previousData,
  });
}

export function useAuditLogs(userId, params) {
  return useQuery({
    queryKey: adminQueryKeys.auditLogs(userId, params),
    queryFn: () => fetchApiData(() => getAuditLogs(params)),
    enabled: Boolean(userId),
  });
}

export function useSecurityEvents(userId, params) {
  return useQuery({
    queryKey: adminQueryKeys.securityEvents(userId, params),
    queryFn: () => fetchApiData(() => getSecurityEvents(params)),
    enabled: Boolean(userId),
  });
}

export function useAdminPayments(userId, page = 1) {
  return useQuery({
    queryKey: adminQueryKeys.payments(userId, page),
    queryFn: () => fetchApiData(() => getAllPayments({ page, limit: 50 })),
    enabled: Boolean(userId),
    placeholderData: (previousData) => previousData,
  });
}

export function usePaymentCancellationRequests(userId, enabled, transactionIds) {
  const idList = transactionIds?.join(",") || "";
  return useQuery({
    queryKey: adminQueryKeys.cancellationRequests(userId, idList),
    queryFn: () => fetchApiData(() => getCancellationRequests({ transactionIds: idList })),
    enabled: Boolean(userId) && enabled && Boolean(idList),
    staleTime: 15 * 1000,
  });
}
