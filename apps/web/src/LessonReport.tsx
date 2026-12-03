import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Booking } from '@lessonboard/shared';
import { useApp } from './App';
import { api } from './api';
import { useAction } from './hooks';
type Report = { summary: string; homework: string; nextSteps: string; updatedAt: string };
export function LessonReport({ booking }: { booking: Booking }) {
  const { user } = useApp(), report = useQuery({ queryKey: ['report', booking.id], queryFn: () => api<Report | null>(`/bookings/${booking.id}/report`) });
  const { run, error, busy } = useAction(), [editing, setEditing] = useState(false), [saved, setSaved] = useState(false);
  const ended = booking.status === 'completed' || booking.status === 'confirmed' && Date.now() >= new Date(booking.startAt).getTime() + booking.durationMin * 60_000;
  if (!ended && !report.data) return null;
  return <section className="lesson-report stack-sm"><h2>Lesson report</h2><p className="muted">Shared with the student and linked parents.</p>{report.isPending ? <p>Loading report…</p> : user.role === 'tutor' && (editing || !report.data) ? <form className="stack-sm" onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void run(async () => { await api(`/bookings/${booking.id}/report`, { summary: data.get('summary'), homework: data.get('homework'), nextSteps: data.get('nextSteps') }, 'PUT'); await report.refetch(); setEditing(false); setSaved(true); }); }}>
    <label>Lesson summary<textarea aria-label="Lesson summary" name="summary" required maxLength={6000} defaultValue={report.data?.summary ?? ''} /></label><label>Homework<textarea aria-label="Homework" name="homework" maxLength={6000} defaultValue={report.data?.homework ?? ''} /></label><label>Next steps<textarea aria-label="Next steps" name="nextSteps" maxLength={6000} defaultValue={report.data?.nextSteps ?? ''} /></label><div className="row"><button className="primary" disabled={busy}>Save lesson report</button>{report.data && <button type="button" onClick={() => setEditing(false)}>Cancel editing</button>}</div>
  </form> : report.data ? <><h3>Lesson summary</h3><p className="report-text">{report.data.summary}</p>{report.data.homework && <><h3>Homework</h3><p className="report-text">{report.data.homework}</p></>}{report.data.nextSteps && <><h3>Next steps</h3><p className="report-text">{report.data.nextSteps}</p></>}{user.role === 'tutor' && <button type="button" onClick={() => { setEditing(true); setSaved(false); }}>Edit lesson report</button>}</> : <p className="muted">Your tutor has not added a report yet.</p>}
    {saved && <p role="status">Lesson report saved.</p>}{(error || report.error) && <p className="error" role="alert">{error || report.error?.message}</p>}
  </section>;
}
