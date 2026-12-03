import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { invoiceDetailSchema, invoiceNumber, invoiceSchema, money, type invoiceStatusSchema, currencySymbol } from '@lessonboard/shared';
import type { z } from 'zod';
import { LegalLinks, useApp, usePairs } from './App';
import { api, ApiError } from './api';
import { useAction } from './hooks';
import { formatDate, Page } from './BookingPages';

type Invoice = z.infer<typeof invoiceSchema>;
export const useInvoices = () => useQuery({ queryKey: ['invoices'], queryFn: async () => invoiceSchema.array().parse(await api('/invoices')), refetchInterval: 60_000 });
const statusLabel = { open: ['Unpaid', 'awaiting_payment'], paid: ['Paid', 'confirmed'], void: ['Cancelled', 'cancelled'] } as const;
export function InvoiceStatus({ status }: { status: z.infer<typeof invoiceStatusSchema> }) { const [label, tone] = statusLabel[status]; return <span className={`status ${tone}`}>{label}</span>; }
const day = (value: string, timezone: string) => formatDate(value.length === 10 ? `${value}T12:00:00Z` : value, value.length === 10 ? 'UTC' : timezone, { year: 'numeric' });

export function InvoiceRows({ invoices, names = false }: { invoices: Invoice[]; names?: boolean }) {
  const { user, settings } = useApp(), timezone = user.timezone || settings.timezone;
  if (!invoices.length) return <p className="muted empty-line">No invoices.</p>;
  return <div>{invoices.map(invoice => <Link className="list-row invoice-row" key={invoice.id} to={`/invoices/${invoice.id}`}>
    <span className="invoice-main"><strong>{invoiceNumber(invoice.number)} · {money(invoice.totalMinor)}</strong><small>{names && `${invoice.studentName} · `}Issued {day(invoice.createdAt, timezone)}{invoice.status === 'open' && invoice.dueDate && ` · Due ${day(invoice.dueDate, timezone)}`}</small></span>
    <InvoiceStatus status={invoice.status} /></Link>)}</div>;
}

/** Unpaid invoices at the top of a student's or parent's home page. */
export function InvoicesToPay() {
  const invoices = useInvoices(), open = invoices.data?.filter(i => i.status === 'open') ?? [];
  if (!open.length) return null;
  return <section className="stack-sm"><h2>Invoices to pay</h2>{open.map(invoice => <Link className="card action-card invoice-card" key={invoice.id} to={`/invoices/${invoice.id}`}><span className="grow"><strong className="block">{invoiceNumber(invoice.number)} · {money(invoice.totalMinor)}</strong><small>From {invoice.tutorName} · for {invoice.studentName}</small></span><span className="button primary">Pay</span></Link>)}</section>;
}
export function InvoicesPage() {
  const { user } = useApp(), invoices = useInvoices(), tutor = user.role === 'tutor';
  const open = invoices.data?.filter(i => i.status === 'open') ?? [], closed = invoices.data?.filter(i => i.status !== 'open') ?? [];
  return <Page title="Invoices" action={tutor && <Link className="button primary" to="/invoices/new">New invoice</Link>}><div className="stack">
    {tutor && <p className="muted">Invoice charges that aren’t a booked lesson, such as lessons held elsewhere, marking or materials. Families pay by card through the app.</p>}
    {invoices.isPending ? <p className="muted" role="status">Loading invoices…</p> : invoices.error ? <div className="error" role="alert">{invoices.error.message} <button className="text-button" onClick={() => void invoices.refetch()}>Try again</button></div> : <>
      <section><h2>{tutor ? 'Unpaid' : 'To pay'}</h2><InvoiceRows invoices={open} names={tutor} /></section>
      <section><h2>Paid and cancelled</h2><InvoiceRows invoices={closed} names={tutor} /></section>
    </>}
  </div></Page>;
}

type Line = { key: number; chargeType: string; description: string; serviceDate: string; quantity: string; price: string };
const pence = (price: string) => { const value = Number(price); return Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0; };
export function InvoiceForm() {
  const { settings } = useApp(), pairs = usePairs(), [search] = useSearchParams(), navigate = useNavigate(), query = useQueryClient(), { run, error, busy, setError } = useAction();
  const types = settings.invoiceChargeTypes, blank = (key: number): Line => ({ key, chargeType: types[0]!, description: '', serviceDate: '', quantity: '1', price: '' });
  const [pairId, setPairId] = useState(search.get('pair') ?? ''), [lines, setLines] = useState<Line[]>([blank(0)]), [note, setNote] = useState(''), [dueDate, setDueDate] = useState('');
  const update = (key: number, change: Partial<Line>) => setLines(current => current.map(line => line.key === key ? { ...line, ...change } : line));
  const total = lines.reduce((sum, line) => sum + pence(line.price) * (Number(line.quantity) || 0), 0);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!pairId) return setError('Choose who the invoice is for.');
    if (lines.some(line => !pence(line.price))) return setError('Enter a price above zero for every line.');
    void run(async () => {
      const items = lines.map(line => ({ chargeType: line.chargeType, description: line.description, quantity: Number(line.quantity), unitMinor: pence(line.price), ...(line.serviceDate ? { serviceDate: line.serviceDate } : {}) }));
      const invoice = invoiceSchema.parse(await api('/invoices', { pairId, items, note, ...(dueDate ? { dueDate } : {}) }));
      await query.invalidateQueries({ queryKey: ['invoices'] }); navigate(`/invoices/${invoice.id}`, { replace: true });
    });
  };
  return <Page title="New invoice" back={pairId ? `/students/${pairId}` : '/invoices'}><form className="stack invoice-form" onSubmit={submit}>
    <label>Student<select value={pairId} onChange={e => setPairId(e.target.value)} required><option value="">Choose a student</option>{pairs.data?.map(pair => <option key={pair.id} value={pair.id}>{pair.studentName}</option>)}</select></label>
    <section className="stack-sm"><h2>Charges</h2>
      {lines.map((line, index) => <fieldset className="card invoice-line" key={line.key}><legend className="sr-only">Charge {index + 1}</legend>
        <label>Type of charge<select value={line.chargeType} onChange={e => update(line.key, { chargeType: e.target.value })}>{types.map(type => <option key={type}>{type}</option>)}</select></label>
        <label className="invoice-description"><span>Description <small>optional</small></span><input value={line.description} maxLength={200} placeholder="For example, GCSE algebra revision" onChange={e => update(line.key, { description: e.target.value })} /></label>
        <label><span>Date <small>optional</small></span><input type="date" value={line.serviceDate} onChange={e => update(line.key, { serviceDate: e.target.value })} /></label>
        <label>Quantity<input type="number" inputMode="numeric" min={1} max={100} step={1} required value={line.quantity} onChange={e => update(line.key, { quantity: e.target.value })} /></label>
        <label>Price each ({currencySymbol()})<input type="number" inputMode="decimal" min="0.01" max="100000" step="0.01" required value={line.price} onChange={e => update(line.key, { price: e.target.value })} /></label>
        <div className="invoice-line-total"><strong>{money(pence(line.price) * (Number(line.quantity) || 0))}</strong>{lines.length > 1 && <button type="button" className="text-button danger" onClick={() => setLines(current => current.filter(l => l.key !== line.key))}>Remove</button>}</div>
      </fieldset>)}
      <button type="button" className="invoice-add" onClick={() => setLines(current => [...current, blank(Math.max(...current.map(l => l.key)) + 1)])} disabled={lines.length >= 50}>Add another charge</button>
    </section>
    <label><span>Pay by <small>optional</small></span><input type="date" value={dueDate} onChange={e => setDueDate(e.target.value)} /></label>
    <label><span>Note to the family <small>optional</small></span><textarea value={note} maxLength={2000} onChange={e => setNote(e.target.value)} placeholder="For example, lessons held by video call between 29 October and 3 November" /></label>
    <div className="row between invoice-total"><h2>Total{settings.vatRegistered && ` inc. ${settings.taxLabel}`}</h2><h2>{money(total)}</h2></div>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="primary full" disabled={busy}>{busy ? 'Sending invoice…' : 'Send invoice'}</button>
    <small>The student and any linked parents get an email with a link to pay by card.</small>
  </form></Page>;
}

export function InvoiceDetail() {
  const { id } = useParams(), [search] = useSearchParams(), { user, settings } = useApp(), query = useQueryClient(), { run, error, busy } = useAction();
  const result = search.get('payment'), timezone = user.timezone || settings.timezone;
  const [accepted, setAccepted] = useState(false), [confirm, setConfirm] = useState<'' | 'void' | 'paid' | 'refund'>(''), [method, setMethod] = useState('Bank transfer');
  const detail = useQuery({ queryKey: ['invoice', id], queryFn: async () => invoiceDetailSchema.parse(await api(`/invoices/${id}`)), enabled: !!id,
    refetchInterval: q => result === 'success' && q.state.data?.invoice.status === 'open' ? 3000 : 15_000 });
  if (!detail.data) return <Page title="Invoice" back="/invoices">{detail.error ? <div className="error" role="alert">{detail.error.message} {!(detail.error instanceof ApiError && [403, 404].includes(detail.error.status)) && <button className="text-button" onClick={() => void detail.refetch()}>Try again</button>}</div> : <p role="status">Loading invoice…</p>}</Page>;
  const { invoice, items, payments } = detail.data, tutor = user.role === 'tutor', open = invoice.status === 'open';
  const act = (path: string, body: object = {}) => run(async () => { await api(`/invoices/${invoice.id}/${path}`, body); setConfirm(''); await Promise.all(['invoice', 'invoices'].map(key => query.invalidateQueries({ queryKey: [key] }))); });
  const refundable = payments.some(p => p.refunds.reduce((sum, r) => sum + (r.status === 'failed' ? 0 : r.amountMinor), 0) < p.amountMinor);
  return <Page title={invoiceNumber(invoice.number)} back="/invoices"><div className="stack payment-wrap invoice-detail">
    {result === 'success' && open && <p className="notice" role="status">Confirming your payment with Stripe. This page updates automatically.</p>}
    {result === 'cancelled' && open && <p className="notice" role="status">Your payment wasn’t completed. You can try again below.</p>}
    <div className="row between"><InvoiceStatus status={invoice.status} /><small>Issued {day(invoice.createdAt, timezone)}</small></div>
    <dl className="booking-summary">
      <div><dt>For</dt><dd>{invoice.studentName}</dd></div><div><dt>From</dt><dd>{invoice.tutorName}</dd></div>
      {invoice.dueDate && open && <div><dt>Pay by</dt><dd>{day(invoice.dueDate, timezone)}</dd></div>}
      {invoice.paidAt && <div><dt>Paid</dt><dd>{day(invoice.paidAt, timezone)}{invoice.settledOutside && ` · ${invoice.settledOutside}`}</dd></div>}
      {invoice.voidedAt && <div><dt>Cancelled</dt><dd>{day(invoice.voidedAt, timezone)}</dd></div>}
      {invoice.note && <div className="note"><dt>Note</dt><dd>{invoice.note}</dd></div>}
    </dl>
    <div className="card stack-sm"><h2>Charges</h2>
      {items.map(item => <div className="row between invoice-item" key={item.id}><div><strong>{item.chargeType}</strong>{(item.description || item.serviceDate) && <small className="block">{[item.description, item.serviceDate && day(item.serviceDate, timezone)].filter(Boolean).join(' · ')}</small>}{item.quantity > 1 && <small className="block">{item.quantity} × {money(item.unitMinor)}</small>}</div><strong>{money(item.quantity * item.unitMinor)}</strong></div>)}
      <div className="payment-total"><div className="row between"><h2>Total{settings.vatRegistered && ` inc. ${settings.taxLabel}`}</h2><h2>{money(invoice.totalMinor)}</h2></div>{invoice.vatMinor > 0 && <small>Includes {settings.taxLabel} {money(invoice.vatMinor)}</small>}</div>
    </div>
    {payments.length > 0 && <section><h2>Card payments</h2>{payments.map(payment => <div className="list-row" key={payment.id}><div><strong>{money(payment.amountMinor)}</strong><small className="block">{payment.simulated ? 'Test payment (no charge)' : 'Paid'} {day(payment.paidAt, timezone)}</small>{payment.refunds.map(refund => <small className="block" key={refund.id}>Refund {money(refund.amountMinor)} · {refund.status}</small>)}</div>{payment.receiptUrl && <a href={payment.receiptUrl} target="_blank" rel="noreferrer">Receipt</a>}</div>)}</section>}
    {!tutor && open && <div className="stack-sm payment-action">
      <p className="muted payment-security">You’ll pay on Stripe’s secure page, then come back here. We never see your card details.</p>
      <label className="checkbox"><input type="checkbox" checked={accepted} onChange={e => setAccepted(e.target.checked)} /><span>I accept the <Link to="/legal/terms" target="_blank">Terms of Service</Link>.</span></label>
      <button className="primary full" disabled={busy || !accepted} onClick={() => run(async () => { const { url } = await api<{ url: string }>(`/invoices/${invoice.id}/checkout`, { acceptTerms: accepted }); location.assign(url); })}>{busy ? 'Opening checkout…' : `Pay ${money(invoice.totalMinor)}`}</button>
    </div>}
    {tutor && <div className="stack-sm">
      {confirm === 'paid' ? <form className="card stack-sm" onSubmit={e => { e.preventDefault(); void act('mark-paid', { method }); }}><label>How was it paid?<input value={method} maxLength={200} required onChange={e => setMethod(e.target.value)} /></label><small>The family is told there’s nothing more to pay. No card payment is taken.</small><div className="row wrap"><button className="primary" disabled={busy}>Mark as paid</button><button type="button" onClick={() => setConfirm('')}>Back</button></div></form>
        : confirm === 'void' ? <div className="card stack-sm"><p>Cancel {invoiceNumber(invoice.number)}? The family is told they don’t need to pay it.</p><div className="row wrap"><button className="danger" disabled={busy} onClick={() => void act('void')}>Cancel invoice</button><button onClick={() => setConfirm('')}>Keep invoice</button></div></div>
        : confirm === 'refund' ? <div className="card stack-sm"><p>Refund the card payments for this invoice in full? Refunds usually take 5–10 working days to arrive.</p><div className="row wrap"><button className="danger" disabled={busy} onClick={() => void act('refund')}>Refund in full</button><button onClick={() => setConfirm('')}>Back</button></div></div>
        : <div className="row wrap">{open && <><button onClick={() => setConfirm('paid')}>Mark as paid</button><button className="danger" onClick={() => setConfirm('void')}>Cancel invoice</button></>}{refundable && <button className="danger" onClick={() => setConfirm('refund')}>Refund</button>}</div>}
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
    <LegalLinks />
  </div></Page>;
}
