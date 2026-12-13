import api from "./axios";

export const getAdminUsers = (params) => api.get("/admin/users", { params });

export const getAdmins = (params) => api.get("/admin/admins", { params });

export const createAdmin = (email) => api.post("/admin/admins", { email });

export const changeUserRole = (id, role) =>
  api.patch(`/admin/users/${id}/role`, { role });

export const revokeAdmin = (id) => api.delete(`/admin/admins/${id}`);

export const getAuditLogs = (params) =>
  api.get("/admin/audit-logs", { params });

export const getSecurityEvents = (params) =>
  api.get("/admin/security-events", { params });

export const getAIProvider = () => api.get("/admin/genai-provider");

export const updateAIProvider = (provider) =>
  api.put("/admin/genai-provider", { provider });
