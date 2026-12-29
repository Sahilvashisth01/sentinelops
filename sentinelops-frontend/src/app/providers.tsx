import * as React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { ApiError } from '@/api/client';
import { AuthProvider } from '@/contexts/AuthContext';
import { RealtimeProvider } from '@/contexts/RealtimeContext';
import { ThemeProvider, useTheme } from '@/contexts/ThemeContext';

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        refetchOnWindowFocus: true,
        // Never retry client errors (401/403/404/422); retry transient failures twice.
        retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
      },
    },
  });
}

function ThemedToaster() {
  const { theme } = useTheme();
  return <Toaster theme={theme === 'light' ? 'light' : 'dark'} position="bottom-right" richColors closeButton />;
}

export function AppProviders({ children, client }: { children: React.ReactNode; client?: QueryClient }) {
  const [qc] = React.useState(() => client ?? createQueryClient());
  return (
    <QueryClientProvider client={qc}>
      <ThemeProvider>
        <TooltipPrimitive.Provider delayDuration={200}>
          <AuthProvider>
            <RealtimeProvider>
              {children}
              <ThemedToaster />
            </RealtimeProvider>
          </AuthProvider>
        </TooltipPrimitive.Provider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
