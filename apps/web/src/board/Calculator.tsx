import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as Y from 'yjs';
import { Icon } from '../icons';
import { type BoardConnections, type Connection } from './connection';
import { FloatingPanel } from './FloatingPanel';
import { calculate, formatResult, HISTORY_LIMIT, MAX_EXPRESSION, type AngleMode } from './calculator';
import './calculator.css';

type Entry = { id: string; expression: string; value: number; mode: AngleMode; author: string };
const keys = ['sin(', 'cos(', 'tan(', '(', ')', 'asin(', 'acos(', 'atan(', '^', 'sqrt(', 'log(', 'ln(', 'abs(', '!', '%', '7', '8', '9', '÷', 'AC', '4', '5', '6', '×', '⌫', '1', '2', '3', '−', 'Ans', '0', '.', 'π', '+', '='];
/** One room-wide CRDT, independent of the selected board. Layout/minimising are per device. */
export function Calculator({ cache, workspace, test, readOnly, author }: { cache: BoardConnections; workspace: string; test: boolean; readOnly: boolean; author: string }) {
  const [connection, setConnection] = useState<Connection | null>(null), [container, setContainer] = useState<Element | null>(null), [open, setOpen] = useState(false);
  useEffect(() => { setContainer(document.querySelector('.lesson-room')); setConnection(cache.shared(test ? `test:${workspace}` : `calculator:${workspace}`)); }, [cache, workspace, test]);
  return <><button className="icon-button" aria-label="Shared calculator" title="Shared scientific calculator" aria-expanded={open} onClick={() => { setOpen(!open); if (!open && connection && !readOnly) connection.doc.getMap('calculator').set('present', crypto.randomUUID()); }}><Icon name="calculator" /></button>
    {connection && container && createPortal(<div className="room-widgets"><FloatingPanel title="Shared calculator" storageKey="calculator-layout" hidden={!open} close={() => setOpen(false)}><CalculatorContent connection={connection} readOnly={readOnly} author={author} present={() => setOpen(true)} /></FloatingPanel></div>, container)}
  </>;
}
function CalculatorContent({ connection, readOnly, author, present }: { connection: Connection; readOnly: boolean; author: string; present(): void }) {
  const [expression, setExpression] = useState(''), [mode, setMode] = useState<AngleMode>('deg'), [answer, setAnswer] = useState(0), [history, setHistory] = useState<Entry[]>([]), [last, setLast] = useState<Entry | null>(null), [error, setError] = useState(''), [status, setStatus] = useState('Connecting…');
  const input = useRef<HTMLInputElement>(null), composing = useRef(false), presentRef = useRef(present); presentRef.current = present;
  const text = connection.doc.getText('expression'), meta = connection.doc.getMap('calculator'), log = connection.doc.getArray<Entry>('history');
  useEffect(() => {
    const shownText = connection.mirror.getText('expression'), shownMeta = connection.mirror.getMap('calculator'), shownLog = connection.mirror.getArray<Entry>('history');
    let announcement: unknown, selection: { start: Y.RelativePosition; end: Y.RelativePosition } | undefined;
    // Relative cursor positions keep incoming edits from moving a user's caret to the end.
    const before = (transaction: Y.Transaction) => {
      const element = input.current;
      if (!transaction.local && element && document.activeElement === element && !composing.current) selection = { start: Y.createRelativePositionFromTypeIndex(text, element.selectionStart ?? 0), end: Y.createRelativePositionFromTypeIndex(text, element.selectionEnd ?? 0) };
    };
    const refresh = () => {
      if (!composing.current && input.current) {
        const value = text.toString(); if (input.current.value !== value) input.current.value = value;
        if (selection) { const start = Y.createAbsolutePositionFromRelativePosition(selection.start, connection.doc), end = Y.createAbsolutePositionFromRelativePosition(selection.end, connection.doc); if (start && end) input.current.setSelectionRange(start.index, end.index); selection = undefined; }
      }
      setExpression(shownText.toString()); const last = shownMeta.get('last') as Entry | undefined; setLast(last && typeof last.expression === 'string' && typeof last.value === 'number' && Number.isFinite(last.value) ? last : null); setMode(shownMeta.get('mode') === 'rad' ? 'rad' : 'deg');
      const currentAnswer = shownMeta.get('answer'); setAnswer(typeof currentAnswer === 'number' && Number.isFinite(currentAnswer) ? currentAnswer : 0);
      setHistory(shownLog.toArray().slice(-HISTORY_LIMIT).filter(entry => typeof entry?.id === 'string' && typeof entry.expression === 'string' && typeof entry.author === 'string' && (entry.mode === 'deg' || entry.mode === 'rad') && typeof entry.value === 'number' && Number.isFinite(entry.value)).reverse());
      const next = shownMeta.get('present'); if (next && next !== announcement) { announcement = next; if (connection.provider.isSynced) presentRef.current(); }
    };
    const syncStatus = () => setStatus(connection.provider.configuration.websocketProvider.status !== 'connected' ? 'Offline · edits will sync on reconnect' : !connection.provider.isSynced ? 'Connecting…' : connection.provider.hasUnsyncedChanges ? 'Syncing…' : 'Shared · up to date');
    const events = ['status', 'synced', 'unsyncedChanges'] as const;
    connection.doc.on('beforeTransaction', before); connection.doc.on('afterTransaction', refresh);
    if (connection.mirror !== connection.doc) connection.mirror.on('afterTransaction', refresh); events.forEach(event => connection.provider.on(event, syncStatus));
    refresh(); syncStatus();
    return () => { connection.doc.off('beforeTransaction', before); connection.doc.off('afterTransaction', refresh); if (connection.mirror !== connection.doc) connection.mirror.off('afterTransaction', refresh); events.forEach(event => connection.provider.off(event, syncStatus)); };
  }, [connection]);
  useEffect(() => { setError(''); }, [expression, mode, last]);
  const write = (value: string) => {
    if (readOnly || value.length > MAX_EXPRESSION) return;
    const old = text.toString(); let start = 0, end = 0;
    while (start < old.length && start < value.length && old[start] === value[start]) start++;
    while (end < old.length - start && end < value.length - start && old[old.length - end - 1] === value[value.length - end - 1]) end++;
    connection.doc.transact(() => { if (old.length - start - end) text.delete(start, old.length - start - end); const added = value.slice(start, value.length - end); if (added) text.insert(start, added); }, connection.origin);
    setError('');
  };
  const insert = (value: string) => {
    const element = input.current; if (!element || readOnly) return;
    const start = element.selectionStart ?? element.value.length, end = element.selectionEnd ?? start;
    const next = element.value.slice(0, start) + value + element.value.slice(end); if (next.length > MAX_EXPRESSION) return;
    write(next); element.value = next; element.focus(); element.setSelectionRange(start + value.length, start + value.length);
  };
  const evaluate = () => {
    if (readOnly) return;
    try {
      const expression = text.toString(), mode = meta.get('mode') === 'rad' ? 'rad' : 'deg', previous = meta.get('answer');
      const value = calculate(expression, mode, typeof previous === 'number' ? previous : 0);
      const entry: Entry = { id: crypto.randomUUID(), expression, value, mode, author };
      connection.doc.transact(() => { log.push([entry]); meta.set('last', entry); if (log.length > HISTORY_LIMIT) log.delete(0, log.length - HISTORY_LIMIT); meta.set('answer', value); }, connection.origin); setError('');
    } catch (error) { setError((error as Error).message); }
  };
  let preview = ''; try { if (expression.trim()) preview = formatResult(last?.expression === expression && last.mode === mode ? last.value : calculate(expression, mode, answer)); } catch { /* Incomplete expressions are normal while typing. */ }
  return <div className="calculator-content">
    <div className="calculator-status" role="status">{readOnly ? 'Read-only · ' : ''}{status}{connection.echo ? ' · Results shown from server' : ''}</div>
    <div className="calculator-mode" role="group" aria-label="Angle mode">{(['deg', 'rad'] as const).map(value => <button key={value} aria-pressed={mode === value} disabled={readOnly} onClick={() => meta.set('mode', value)}>{value.toUpperCase()}</button>)}<small>Ans = {formatResult(answer)}</small></div>
    <label className="screen-reader" htmlFor="calculator-expression">Shared expression</label>
    <input id="calculator-expression" ref={input} className="calculator-expression" autoComplete="off" spellCheck={false} maxLength={MAX_EXPRESSION} readOnly={readOnly} placeholder="e.g. sin(30) + 2^3" onCompositionStart={() => { composing.current = true; }} onCompositionEnd={e => { composing.current = false; write(e.currentTarget.value); }} onChange={e => { if (!composing.current) write(e.currentTarget.value); }} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); evaluate(); } else if (e.key === 'Escape') { e.preventDefault(); input.current?.blur(); } }} />
    <output className="calculator-result" aria-label="Calculator result">{error || preview || formatResult(answer)}</output>
    <div className="calculator-keys" role="group" aria-label="Scientific calculator keys">{keys.map(key => <button key={key} disabled={readOnly} className={key === '=' ? 'primary' : ''} aria-label={key === '⌫' ? 'Backspace' : key === 'AC' ? 'Clear expression' : key === '=' ? 'Calculate' : key} onPointerDown={e => e.preventDefault()} onClick={() => {
      if (key === '=') evaluate(); else if (key === 'AC') write(''); else if (key === '⌫') { const element = input.current; if (!element) return; const start = element.selectionStart ?? 0, end = element.selectionEnd ?? start; if (start === end) element.setSelectionRange(Math.max(0, start - 1), end); insert(''); } else insert(key === 'Ans' ? 'ans' : key);
    }}>{key === 'sqrt(' ? '√' : key.length > 1 && key.endsWith('(') ? key.slice(0, -1) : key}</button>)}</div>
    <details className="calculator-help"><summary>Functions &amp; shortcuts</summary><p>Use sin, cos, tan, asin, acos, atan, sqrt, cbrt, log (base 10), ln, exp, abs, π, e, Ans, ^, ! and %. Enter calculates. Percent divides by 100. Use × for multiplication.</p></details>
    <div className="calculator-history-heading"><strong>Shared history</strong><button disabled={readOnly || !history.length} onClick={() => log.delete(0, log.length)}>Clear history</button></div>
    <ol className="calculator-history" aria-label="Calculation history">{history.map(entry => <li key={entry.id}><button disabled={readOnly} title="Reuse expression" onClick={() => { write(entry.expression); input.current?.focus(); }}><span>{entry.expression} = <strong>{formatResult(entry.value)}</strong></span><small>{entry.author} · {entry.mode.toUpperCase()}</small></button><button disabled={readOnly} title="Insert result" aria-label={`Insert result ${formatResult(entry.value)}`} onClick={() => insert(`(${entry.value})`)}>↗</button></li>)}</ol>
    {!history.length && <p className="muted calculator-empty">Calculations appear here for everyone.</p>}
  </div>;
}
