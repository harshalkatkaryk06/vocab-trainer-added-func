import { lazy, Suspense, useContext } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { AuthContext } from "./context/auth-context";
import { AuthProvider } from "./context/AuthContext";
import Navbar from "./components/Navbar";
import ErrorBoundary from "./components/ErrorBoundary";
import { ThemeProvider } from "./context/ThemeContext";
import ThemeToggle from "./components/ThemeToggle";

const AuthPage = lazy(() => import("./pages/AuthPage"));
const Search = lazy(() => import("./pages/SearchPage"));
const Library = lazy(() => import("./pages/Library"));
const Quiz = lazy(() => import("./pages/Quiz"));
const Profile = lazy(() => import("./pages/Profile"));
const ForgotPassword = lazy(() => import("./pages/ForgotPassword"));
const ResetPassword = lazy(() => import("./pages/ResetPassword"));
const Terms = lazy(() => import("./pages/Terms"));
const Privacy = lazy(() => import("./pages/Privacy"));
const AdminWords = lazy(() => import("./pages/AdminWords"));
const LibraryWordDetails = lazy(() => import("./pages/LibraryWordDetails"));
const Plans = lazy(() => import("./pages/Plans"));
const QuizHistory = lazy(() => import("./pages/QuizHistory"));
const CancelSubscription = lazy(() => import("./pages/CancelSubscription"));
const AdminLayout = lazy(() => import("./components/AdminLayout"));
const AdminOverview = lazy(() => import("./pages/admin/AdminOverview"));
const UserManagement = lazy(() => import("./pages/admin/UserManagement"));
const AdminManagement = lazy(() => import("./pages/admin/AdminManagement"));
const AuditLogs = lazy(() => import("./pages/admin/AuditLogs"));
const SecurityEvents = lazy(() => import("./pages/admin/SecurityEvents"));
const AdminPayments = lazy(() => import("./pages/admin/Payments"));
const CancellationRequests = lazy(() => import("./pages/admin/CancellationRequests"));
const AlertSecurity = lazy(() => import("./pages/admin/AlertSecurity"));
const AlertSystem = lazy(() => import("./pages/admin/AlertSystem"));
const AlertAuthentication = lazy(() => import("./pages/admin/AlertAuthentication"));
const AlertAIUsage = lazy(() => import("./pages/admin/AlertAIUsage"));
const AlertHistory = lazy(() => import("./pages/admin/AlertHistory"));
const AdminPlans = lazy(() => import("./pages/admin/AdminPlans"));
const AdminCreatePlan = lazy(() => import("./pages/admin/AdminCreatePlan"));
const AdminSubscriptions = lazy(() => import("./pages/admin/AdminSubscriptions"));
const AdminSystemHealth = lazy(() => import("./pages/admin/AdminSystemHealth"));

function RouteLoading() {
  return (
    <div className="vt-boot-screen" role="status" aria-live="polite">
      <p>Loading page…</p>
    </div>
  );
}

function AppShell() {
  const { pathname } = useLocation();
  const isAdminRoute = pathname.startsWith("/admin") && pathname !== "/admin/words";

  return (
    <div className="vt-app-shell flex min-h-screen flex-col">
      {!isAdminRoute && <Navbar />}
      <Outlet />
    </div>
  );
}

function AdminShell() {
  const { user } = useContext(AuthContext);
  if (!user || (user.role !== "admin" && user.role !== "super_admin")) {
    return <Navigate to="/" replace />;
  }
  return <AdminLayout><Outlet /></AdminLayout>;
}

function Inner() {
  const { user, loading } = useContext(AuthContext);

  if (loading) return <RouteLoading />;

  return (
    <BrowserRouter>
      <Suspense fallback={<RouteLoading />}>
        <Routes>
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/terms" element={<Terms />} />
          <Route path="/privacy" element={<Privacy />} />

          {user ? (
            <Route element={<AppShell />}>
              <Route path="/" element={<Search />} />
              <Route path="/library" element={<Library />} />
              <Route path="/quiz" element={<Quiz />} />
              <Route path="/profile" element={<Profile />} />
              <Route path="/plans" element={<Plans />} />
              <Route path="/quiz-history" element={<QuizHistory />} />
              <Route path="/subscription/cancel" element={<CancelSubscription />} />
              <Route path="*" element={<Navigate to="/" replace />} />
              <Route
                path="/admin/words"
                element={user.role === "admin" || user.role === "super_admin"
                  ? <AdminWords />
                  : <Navigate to="/" replace />}
              />
              <Route element={<AdminShell />}>
                <Route path="/admin/overview" element={<AdminOverview />} />
                <Route path="/admin/users" element={<UserManagement />} />
                <Route path="/admin/admins" element={<AdminManagement />} />
                <Route path="/admin/audit-logs" element={<AuditLogs />} />
                <Route path="/admin/security-events" element={<SecurityEvents />} />
                <Route path="/admin/payments" element={<AdminPayments />} />
                <Route
                  path="/admin/cancellation-requests"
                  element={user.role === "super_admin"
                    ? <CancellationRequests />
                    : <Navigate to="/admin/overview" replace />}
                />
                <Route path="/admin/alerts/security" element={<AlertSecurity />} />
                <Route path="/admin/alerts/system" element={<AlertSystem />} />
                <Route path="/admin/alerts/authentication" element={<AlertAuthentication />} />
                <Route path="/admin/alerts/ai-usage" element={<AlertAIUsage />} />
                <Route path="/admin/alerts/history" element={<AlertHistory />} />
                <Route path="/admin/plans" element={<AdminPlans />} />
                <Route path="/admin/plans/create" element={<AdminCreatePlan />} />
                <Route path="/admin/subscriptions" element={<AdminSubscriptions />} />
                <Route path="/admin/system-health" element={<AdminSystemHealth />} />
                <Route path="/admin" element={<Navigate to="/admin/overview" replace />} />
              </Route>
              <Route path="/library/:id" element={<LibraryWordDetails />} />
            </Route>
          ) : (
            <Route path="*" element={<AuthPage />} />
          )}
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <ThemeToggle />
        <AuthProvider>
          <Inner />
        </AuthProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
