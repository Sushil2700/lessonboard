// Executes the real client modules with transport, React, and media doubles.
// These checks exercise failure/race behavior; they do not replace browser/device acceptance.
// Run: node --experimental-vm-modules tests/ux/client.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { SourceTextModule, SyntheticModule } from 'node:vm';
const ts = createRequire(import.meta.url)('typescript');
globalThis.cancelAnimationFrame ??= () => {};
const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const schema = { parse: value => value, default() { return this; }, array() { return this; } };
const z = { object: () => schema, string: () => schema, boolean: () => schema };
const jsx = (type, props) => ({ type, props });
async function source(file, dependencies) {
  const text = await readFile(new URL(`../../${file}`, import.meta.url), 'utf8');
  const result = ts.transpileModule(text, { fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX }, reportDiagnostics: true });
  assert.equal(result.diagnostics.length, 0);
  const module = new SourceTextModule(result.outputText);
  await module.link(name => {
    const values = name.endsWith('.css') ? {} : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx, Fragment: 'fragment' } : dependencies[name];
    assert.ok(values, `Unexpected import: ${name}`);
    return new SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value); });
  });
  await module.evaluate(); return module.namespace;
}
// A small hook runner: retains state/refs and runs effect cleanup on dependency changes/unmount.
// It intentionally does not simulate React reconciliation or browser rendering.
function hooks() {
  const slots = []; let index = 0, effects = [];
  const react = {
    useState(initial) { const n = index++; slots[n] ??= { value: typeof initial === 'function' ? initial() : initial }; return [slots[n].value, value => { slots[n].value = typeof value === 'function' ? value(slots[n].value) : value; }]; },
    useRef(initial) { const n = index++; return slots[n] ??= { current: initial }; },
    useEffect(effect, deps) { const n = index++, old = slots[n]; if (!old || !deps || deps.some((value, i) => value !== old.deps?.[i])) { old?.cleanup?.(); slots[n] = { deps }; effects.push(() => { slots[n].cleanup = effect(); }); } },
  };
  return { react, render(component, props = {}) { index = 0; effects = []; const tree = component(props); effects.forEach(effect => effect()); return tree; }, unmount() { slots.forEach(slot => slot?.cleanup?.()); } };
}
function nodes(tree) { if (!tree || typeof tree !== 'object') return []; return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)]; }
const button = (tree, label) => nodes(tree).find(node => node.type === 'button' && node.props.children === label);
const queryDependencies = { useQuery() {}, useQueryClient() {} };

test('API handles offline, proxy, empty and malformed responses without exposing parser errors', async () => {
  const oldFetch = globalThis.fetch;
  try {
    const { api, ApiError } = await source('apps/web/src/api.ts', { zod: { z }, '@lessonboard/shared': { userSchema: schema } });
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    await assert.rejects(api('/bookings'), e => e instanceof ApiError && e.status === 0 && e.message.includes('internet connection'));
    globalThis.fetch = async () => new Response('<h1>Bad Gateway</h1>', { status: 502 });
    await assert.rejects(api('/bookings'), e => e instanceof ApiError && e.status === 502 && !e.message.includes('JSON'));
    globalThis.fetch = async () => new Response(null, { status: 204 });
    assert.equal(await api('/resource', undefined, 'DELETE'), undefined);
    globalThis.fetch = async () => new Response('not JSON', { status: 200 });
    await assert.rejects(api('/bookings'), e => e instanceof ApiError && e.message.includes('unreadable response'));
    globalThis.fetch = async () => new Response('{"error":"That time is no longer available"}', { status: 409 });
    await assert.rejects(api('/bookings'), e => e.message === 'That time is no longer available');
    globalThis.fetch = async () => new Response('null', { status: 429 });
    await assert.rejects(api('/bookings'), e => e.status === 429 && e.message.includes('wait'));
  } finally { globalThis.fetch = oldFetch; }
});

test('API still expires an invalid-body 401, but an old request cannot sign out a newer session', async () => {
  const oldFetch = globalThis.fetch, oldWindow = globalThis.window, events = [];
  globalThis.window = { dispatchEvent: event => events.push(event.type) };
  try {
    const { api } = await source('apps/web/src/api.ts', { zod: { z }, '@lessonboard/shared': { userSchema: schema } });
    globalThis.fetch = async () => new Response('expired', { status: 401 });
    await assert.rejects(api('/bookings')); assert.deepEqual(events, ['signed-out']); events.length = 0;
    const pending = deferred(); globalThis.fetch = () => pending.promise;
    const stale = api('/bookings');
    globalThis.fetch = async () => new Response('{"csrf":"new-session"}'); await api('/auth/login', {});
    pending.resolve(new Response('expired', { status: 401 })); await assert.rejects(stale);
    assert.deepEqual(events, []);
    globalThis.fetch = async () => new Response('terms changed', { status: 428 });
    await assert.rejects(api('/bookings')); assert.deepEqual(events, ['auth-changed']);
  } finally { globalThis.fetch = oldFetch; globalThis.window = oldWindow; }
});

test('actions reject repeated clicks before React rerenders and release the guard after failure', async () => {
  const runner = hooks();
  const { useAction } = await source('apps/web/src/hooks.ts', { react: runner.react, '@tanstack/react-query': queryDependencies, '@lessonboard/shared': { bookingSchema: schema, threadSchema: schema }, './api': { api() {} } });
  const action = runner.render(useAction), pending = deferred(); let calls = 0;
  const first = action.run(() => { calls++; return pending.promise; });
  await action.run(async () => { calls++; }); assert.equal(calls, 1);
  pending.reject(new Error('Try another time')); await first;
  assert.equal(runner.render(useAction).error, 'Try another time');
  await action.run(async () => { calls++; }); assert.equal(calls, 2); assert.equal(runner.render(useAction).busy, false);
});

test('turning both lobby devices off clears a pending permission prompt and permits joining', async () => {
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  const timers = new Map(); let nextTimer = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise(() => {}) } } });
  globalThis.setTimeout = fn => { const id = ++nextTimer; timers.set(id, fn); return id; };
  globalThis.clearTimeout = id => timers.delete(id);
  const runner = hooks();
  try {
    const { DeviceCheck } = await source('apps/web/src/DeviceCheck.tsx', { react: runner.react });
    const props = { onJoin() {} }; let tree = runner.render(DeviceCheck, props);
    const checkboxes = nodes(tree).filter(node => node.type === 'input' && node.props.type === 'checkbox');
    checkboxes.forEach(node => node.props.onChange({ target: { checked: false } }));
    tree = runner.render(DeviceCheck, props); await settle(); tree = runner.render(DeviceCheck, props);
    assert.equal(button(tree, 'Join lesson').props.disabled, false);
    assert.equal(timers.size, 0);
    assert.ok(!nodes(tree).some(node => typeof node.props?.children === 'string' && node.props.children.startsWith('Waiting for camera')));
  } finally { runner.unmount(); globalThis.setTimeout = oldSet; globalThis.clearTimeout = oldClear; if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator); else delete globalThis.navigator; }
});

test('a device enumeration from an old lobby attempt cannot enable Join for the next attempt', async () => {
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), enumeration = deferred(); let stopped = 0, requests = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: () => ++requests === 1 ? Promise.resolve({ getTracks: () => [{ stop() { stopped++; } }], getAudioTracks: () => [] }) : new Promise(() => {}), enumerateDevices: () => enumeration.promise } } });
  const runner = hooks();
  try {
    const { DeviceCheck } = await source('apps/web/src/DeviceCheck.tsx', { react: runner.react }); const props = { onJoin() {} };
    let tree = runner.render(DeviceCheck, props); await settle();
    nodes(tree).find(node => node.type === 'select').props.onChange({ target: { value: 'other-mic' } });
    runner.render(DeviceCheck, props); enumeration.resolve([]); await settle(); tree = runner.render(DeviceCheck, props);
    assert.equal(stopped, 1); assert.equal(button(tree, 'Join lesson').props.disabled, true);
  } finally { runner.unmount(); if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator); else delete globalThis.navigator; }
});

test('permission queries resolved after leaving the lobby do not install event listeners', async () => {
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), permission = deferred(); let listeners = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { permissions: { query: () => permission.promise }, mediaDevices: { getUserMedia: () => new Promise(() => {}) } } });
  const runner = hooks();
  try {
    const { DeviceCheck } = await source('apps/web/src/DeviceCheck.tsx', { react: runner.react });
    runner.render(DeviceCheck); runner.unmount(); permission.resolve({ state: 'prompt', addEventListener() { listeners++; } }); await settle(); assert.equal(listeners, 0);
  } finally { if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator); else delete globalThis.navigator; }
});

test('a failed initial call setup exposes Reconnect and a second attempt can connect', async () => {
  const runner = hooks(), rooms = [], oldDocument = globalThis.document;
  globalThis.document = { body: {} };
  let active = runner;
  const react = Object.fromEntries(Object.keys(runner.react).map(name => [name, (...args) => active.react[name](...args)]));
  class Room {
    state = 'disconnected'; remoteParticipants = new Map(); canPlaybackAudio = true; listeners = new Map();
    localParticipant = { identity: 'student:device', async setMicrophoneEnabled() {}, async setCameraEnabled() {} };
    constructor() { rooms.push(this); }
    on(event, fn) { this.listeners.set(event, fn); } off() {} async disconnect() {}
    async connect() { this.state = 'connected'; this.listeners.get('state')?.('connected'); }
    static async getLocalDevices() { return []; }
  }
  const sdk = { Room, ConnectionState: { Connected: 'connected', Disconnected: 'disconnected', Reconnecting: 'reconnecting' }, DisconnectReason: { ROOM_DELETED: 'deleted' }, RoomEvent: { ConnectionStateChanged: 'state', Disconnected: 'disconnected' }, Track: { Kind: { Video: 'video' } }, VideoPresets: { h720: { resolution: {} } } };
  let attempts = 0;
  const api = async () => { if (++attempts === 1) throw new Error('offline'); return { url: 'wss://media.invalid', token: 'test' }; };
  const { Video } = await source('apps/web/src/board/Video.tsx', { react, 'livekit-client': sdk, '../api': { api, socketUrl: path => path }, '../icons': { Icon() {} }, '../hooks': { useAction: () => ({ run: fn => fn(), busy: false, error: '' }) }, '../DeviceCheck': {} });
  const props = { bookingId: 'lesson', docked: true, preferences: { microphone: false, camera: false, audioId: '', videoId: '' } };
  let tree;
  const callElement = runner.render(Video, props), call = hooks();
  // Call is an actual child component returned by Video; mount it independently of its parent hooks.
  active = call;
  try {
    call.render(callElement.type, callElement.props); await settle(); tree = call.render(callElement.type, callElement.props);
    assert.ok(button(tree, 'Reconnect call'));
    await button(tree, 'Reconnect call').props.onClick(); tree = call.render(callElement.type, callElement.props); assert.equal(rooms[0].state, 'connected'); assert.equal(attempts, 2);
  } finally { call.unmount(); runner.unmount(); globalThis.document = oldDocument; }
});

async function messaging(runner, api, uploadFile) {
  const params = { id: 'a' }, threads = ['a', 'b'].map(id => ({ id, pairId: `pair-${id}`, name: id, kind: 'student_tutor', unread: 0 }));
  const history = { data: { pages: [{ messages: [] }] }, isPending: false };
  const { MessagesPage } = await source('apps/web/src/MessagesPage.tsx', {
    react: runner.react, 'react-router-dom': { Link: 'link', useNavigate: () => () => {}, useParams: () => params },
    '@tanstack/react-query': { useInfiniteQuery: () => history, useQueryClient: () => ({ async invalidateQueries() {} }) },
    '@lessonboard/shared': { messageSchema: schema, fileSchema: schema }, zod: { z },
    './App': { useApp: () => ({ user: { id: 'tutor', role: 'tutor' }, settings: {} }) }, './api': { api },
    './hooks': { useThreads: () => ({ data: threads }), useAction: () => ({ run: fn => fn(), busy: false, error: '' }) },
    './BookingPages': { formatDate() {}, formatTime() {} }, './uploads': { uploadFile }, './icons': { Icon() {} },
  });
  return { MessagesPage, params, history };
}
const composer = tree => nodes(tree).find(node => node.type === 'form');
const textarea = tree => nodes(tree).find(node => node.type === 'textarea');

test('an upload finishing after a conversation switch does not attach to the new thread', async () => {
  const runner = hooks(), pending = deferred();
  const { MessagesPage, params } = await messaging(runner, async () => {}, () => pending.promise);
  let tree = runner.render(MessagesPage);
  nodes(tree).find(node => node.type === 'input' && node.props.type === 'file').props.onChange({ target: { files: [{}], value: '' } });
  params.id = 'b'; runner.render(MessagesPage); pending.resolve({ id: 'file-a', name: 'a.pdf' }); await settle(); tree = runner.render(MessagesPage);
  assert.ok(!nodes(tree).some(node => node.props?.className === 'attachment-preview')); runner.unmount();
});

test('sending on one conversation does not erase a draft typed in another', async () => {
  const runner = hooks(), pending = deferred();
  const { MessagesPage, params } = await messaging(runner, () => pending.promise, async () => {});
  let tree = runner.render(MessagesPage); textarea(tree).props.onChange({ target: { value: 'For A' } }); tree = runner.render(MessagesPage);
  composer(tree).props.onSubmit({ preventDefault() {} }); params.id = 'b'; runner.render(MessagesPage);
  tree = runner.render(MessagesPage); textarea(tree).props.onChange({ target: { value: 'For B' } });
  pending.resolve({}); await settle(); tree = runner.render(MessagesPage); assert.equal(textarea(tree).props.value, 'For B'); runner.unmount();
});

test('sending a message preserves edits made to the composer while its request is pending', async () => {
  const runner = hooks(), pending = deferred();
  const { MessagesPage } = await messaging(runner, () => pending.promise, async () => {});
  let tree = runner.render(MessagesPage); textarea(tree).props.onChange({ target: { value: 'First' } }); tree = runner.render(MessagesPage);
  composer(tree).props.onSubmit({ preventDefault() {} }); textarea(tree).props.onChange({ target: { value: 'Next draft' } });
  pending.resolve({}); await settle(); tree = runner.render(MessagesPage); assert.equal(textarea(tree).props.value, 'Next draft'); runner.unmount();
});
