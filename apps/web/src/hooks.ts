import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { bookingSchema, threadSchema } from '@lessonboard/shared';
import { api } from './api';
export const useBookings = () => useQuery({ queryKey: ['bookings'], queryFn: async () => bookingSchema.array().parse(await api('/bookings')), refetchInterval: 30_000 });
export const useConfirmationPermission = (pairId?: string) => useQuery({ queryKey: ['confirmation-permission', pairId], queryFn: () => api<{ allowed: boolean; ownAllowed: boolean }>(`/pairs/${pairId}/confirmation-permission`), enabled: !!pairId, refetchInterval: 10000 });
export const useThreads = () => useQuery({ queryKey: ['threads'], queryFn: async () => threadSchema.array().parse(await api('/threads')), refetchInterval: 30_000 });
export function useNow() { const [now, setNow] = useState(() => new Date()); useEffect(() => { const id = setInterval(() => setNow(new Date()), 15_000); return () => clearInterval(id); }, []); return now; }
export function useAction() {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const run = async (action: () => Promise<unknown>) => { if (inFlight.current) return; inFlight.current = true; setBusy(true); setError(''); try { await action(); } catch (e) { setError(e instanceof Error ? e.message : 'Unable to complete this action. Please try again.'); } finally { inFlight.current = false; setBusy(false); } };
  return { run, error, busy, setError };
}
export function useEvents() {
  const query = useQueryClient();
  useEffect(() => {
    const events = new EventSource('/api/events');
    events.onmessage = () => { for (const key of ['bookings', 'booking', 'reschedules', 'threads', 'messages', 'pairs', 'invoices', 'invoice']) void query.invalidateQueries({ queryKey: [key] }); };
    return () => events.close();
  }, [query]);
}
export function useRefresh() { const query = useQueryClient(); return async () => { await Promise.all(['bookings', 'booking', 'reschedules', 'pairs', 'series'].map(key => query.invalidateQueries({ queryKey: [key] }))); }; }
