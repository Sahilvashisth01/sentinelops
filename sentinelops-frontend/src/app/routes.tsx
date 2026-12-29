import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { AppShell, Logo } from '@/components/layout/AppShell';
import { AcceptInvitationPage, ForgotPasswordPage, LoginPage, OnboardingPage, RegisterPage, ResetPasswordPage, returnPath, VerifyEmailPage } from '@/pages/AuthPages';
import { OverviewPage } from '@/pages/OverviewPage';
import { MonitorsPage } from '@/pages/MonitorsPage';
import { MonitorCreatePage, MonitorEditPage } from '@/pages/MonitorFormPage';
import { MonitorDetailPage } from '@/pages/MonitorDetailPage';
import { IncidentDetailPage, IncidentsPage } from '@/pages/IncidentsPage';
import { RecoveryPage } from '@/pages/RecoveryPage';
import { AnalyticsPage } from '@/pages/AnalyticsPage';
import { AlertChannelsPage } from '@/pages/AlertChannelsPage';
import { PublicStatusPage, StatusPagesPage } from '@/pages/StatusPagesPage';
import { MaintenancePage } from '@/pages/MaintenancePage';
import { ActivityPage } from '@/pages/ActivityPage';
import { TeamPage } from '@/pages/TeamPage';
import { SettingsPage } from '@/pages/SettingsPage';
import { Button } from '@/components/ui/button';
import { Link } from 'react-router-dom';

function FullScreenLoader() {
  return (
    <div className="flex min-h-screen items-center justify-center" aria-busy="true">
      <div className="animate-pulse"><Logo /></div>
    </div>
  );
}

/** Requires a session; users without any organization are sent to onboarding. */
export function RequireAuth() {
  const { status, organizations } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <FullScreenLoader />;
  if (status === 'anonymous') return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  if (organizations.length === 0 && !['/onboarding', '/invite'].includes(location.pathname)) return <Navigate to="/onboarding" replace />;
  return <Outlet />;
}

function GuestOnly() {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <FullScreenLoader />;
  if (status === 'authenticated') return <Navigate to={returnPath(location.state)} replace />;
  return <Outlet />;
}

function NotFound() {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <p className="text-5xl font-semibold tabular text-muted-foreground">404</p>
      <p className="mt-2 text-sm text-muted-foreground">This page does not exist.</p>
      <Button asChild className="mt-6"><Link to="/">Back to overview</Link></Button>
    </div>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/status/:slug" element={<PublicStatusPage />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route element={<GuestOnly />}>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      </Route>
      <Route element={<RequireAuth />}>
        <Route path="/onboarding" element={<OnboardingPage />} />
        <Route path="/invite" element={<AcceptInvitationPage />} />
        <Route element={<AppShell />}>
          <Route index element={<OverviewPage />} />
          <Route path="monitors" element={<MonitorsPage />} />
          <Route path="monitors/new" element={<MonitorCreatePage />} />
          <Route path="monitors/:id" element={<MonitorDetailPage />} />
          <Route path="monitors/:id/edit" element={<MonitorEditPage />} />
          <Route path="incidents" element={<IncidentsPage />} />
          <Route path="incidents/:id" element={<IncidentDetailPage />} />
          <Route path="recovery" element={<RecoveryPage />} />
          <Route path="analytics" element={<AnalyticsPage />} />
          <Route path="alerts" element={<AlertChannelsPage />} />
          <Route path="status-pages" element={<StatusPagesPage />} />
          <Route path="maintenance" element={<MaintenancePage />} />
          <Route path="activity" element={<ActivityPage />} />
          <Route path="team" element={<TeamPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Route>
    </Routes>
  );
}
