import { useEffect, useRef, useState } from 'react';
import { EditorView, keymap } from '@codemirror/view';
import { Compartment, EditorState } from '@codemirror/state';
import { basicSetup } from 'codemirror';
import { indentUnit } from '@codemirror/language';
import { indentWithTab } from '@codemirror/commands';
import { python } from '@codemirror/lang-python';
import { java } from '@codemirror/lang-java';
import { sql } from '@codemirror/lang-sql';
import { html } from '@codemirror/lang-html';
import { oneDark } from '@codemirror/theme-one-dark';
import { yCollab } from 'y-codemirror.next';
import { type Board, languageSchema, type Language, type RoomDevice, type Viewport } from '@lessonboard/shared';
import type { BoardConnections } from './connection';
import type { RoomPresence } from './presence';
import { drawViewOutlines } from './view-outlines';
const languages = { python, java, sql, html };
export function CodeBoard({ board, cache, readOnly, dark, setDark, presence, peers, following }: { board: Board; cache: BoardConnections; readOnly: boolean; dark: boolean; setDark: (dark: boolean) => void; presence: RoomPresence; peers: RoomDevice[]; following: Viewport | null }) {
  const host = useRef<HTMLDivElement>(null), [language, setLanguage] = useState<Language>('python'), [echoed, setEchoed] = useState<string | null>(null);
  const editor = useRef<EditorView | null>(null), theme = useRef(new Compartment());
  const followRef = useRef(following), peersRef = useRef(peers), outlines = useRef<HTMLDivElement>(null);
  followRef.current = following; peersRef.current = peers;
  const publish = () => {
    const scroll = editor.current?.scrollDOM; if (!scroll) return;
    if (followRef.current) { scroll.scrollLeft = followRef.current.x; scroll.scrollTop = followRef.current.y; }
    const view = { x: scroll.scrollLeft, y: scroll.scrollTop, width: scroll.clientWidth, height: scroll.clientHeight };
    if (!view.width || !view.height) return;
    host.current!.dataset.viewport = JSON.stringify(view); presence.setView(board.id, view);
    if (outlines.current) drawViewOutlines(outlines.current, view, peersRef.current);
  };
  useEffect(() => {
    const connection = cache.get(board.id), meta = connection.mirror.getMap('meta'), text = connection.doc.getText('code'), syntax = new Compartment();
    // In a connection test the typing surface stays local (input methods need it), but the language and the
    // "Received from server" pane come from the copy the sync server sends back.
    const received = connection.mirror.getText('code'), showReceived = () => setEchoed(connection.echo ? received.toString() : null);
    received.observe(showReceived); showReceived();
    const current = () => { const parsed = languageSchema.safeParse(meta.get('language')); return parsed.success ? parsed.data : 'python'; };
    const initial = current(); setLanguage(initial);
    const view = new EditorView({ parent: host.current!, state: EditorState.create({ doc: text.toString(), extensions: [basicSetup, keymap.of([indentWithTab]), indentUnit.of('    '), syntax.of(languages[initial]()), theme.current.of(dark ? oneDark : []), EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly), yCollab(text, connection.provider.awareness), EditorView.theme({ '&': { height: '100%' }, '.cm-scroller': { fontFamily: 'JetBrains Mono, monospace' } })] }) });
    editor.current = view;
    const scroll = view.scrollDOM, prevent = (event: Event) => { if (followRef.current) event.preventDefault(); };
    scroll.addEventListener('scroll', publish); scroll.addEventListener('wheel', prevent, { passive: false }); scroll.addEventListener('touchmove', prevent, { passive: false });
    const resize = new ResizeObserver(publish); resize.observe(scroll); publish();
    const changed = () => { const lang = current(); setLanguage(lang); view.dispatch({ effects: syntax.reconfigure(languages[lang]()) }); };
    meta.observe(changed);
    return () => { received.unobserve(showReceived); resize.disconnect(); scroll.removeEventListener('scroll', publish); scroll.removeEventListener('wheel', prevent); scroll.removeEventListener('touchmove', prevent); meta.unobserve(changed); view.destroy(); editor.current = null; };
  }, [board.id, cache, readOnly, presence]);
  useEffect(publish, [following, peers, board.id]);
  useEffect(() => { editor.current?.dispatch({ effects: theme.current.reconfigure(dark ? [EditorView.theme({ '&': { backgroundColor: '#161719' }, '.cm-gutters': { backgroundColor: '#161719' }, '.cm-activeLine': { backgroundColor: '#272938' }, '.cm-activeLineGutter': { backgroundColor: '#272938' } }), oneDark] : []) }); }, [dark, board.id]);
  const changeLanguage = (lang: Language) => { if (readOnly) return; const connection = cache.get(board.id); connection.doc.transact(() => connection.doc.getMap('meta').set('language', lang), connection.origin); };
  return <><div className="code-options"><label className="row">Language<select aria-label="Code language" value={language} disabled={readOnly} onChange={e => changeLanguage(e.target.value as Language)}>{Object.keys(languages).map(lang => <option key={lang} value={lang}>{lang === 'sql' || lang === 'html' ? lang.toUpperCase() : lang[0]!.toUpperCase() + lang.slice(1)}</option>)}</select></label><span className="muted grow">Changes sync for both of you. Code doesn’t run here.</span><button onClick={() => setDark(!dark)}>{dark ? 'Light' : 'Dark'}</button></div><div ref={host} className={`code-host ${echoed !== null ? 'with-echo' : ''}`} aria-label="Collaborative code editor" />{echoed !== null && <section className="code-echo" aria-label="Code received from server"><small>Received from server</small><pre>{echoed || ' '}</pre></section>}<div ref={outlines} className="viewport-outlines code-outlines" /></>;
}
