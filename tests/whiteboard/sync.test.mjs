// Actual calculator API/sync/access handlers with database, JWT and transport doubles.
// No claim of cryptographic, PostgreSQL or WebSocket integration coverage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { SourceTextModule, SyntheticModule } from 'node:vm';
import { randomUUID } from 'node:crypto';
async function source(file, dependencies) {
  const module = new SourceTextModule(stripTypeScriptTypes(await readFile(new URL(`../../${file}`, import.meta.url), 'utf8'), { mode: 'transform' }));
  await module.link(name => { const values = dependencies[name]; assert.ok(values, name); return new SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key,value); }); });
  await module.evaluate(); return module.namespace;
}
const names = ['boards','boardEvents','calculators','sessions','users','yjsDocuments','guardians','pairs','threads','autoPayers'];
const tables = Object.fromEntries(names.map(name => [name, new Proxy({ name }, { get: (table, key) => key === 'name' ? table.name : `${table.name}.${String(key)}` })]));
const data = Object.fromEntries(names.map(name => [name, []]));
const column = (row,key) => typeof key === 'string' && Object.hasOwn(row,key) ? row[key] : key;
const sql = { asc: value => value, sql() {}, eq: (key,value) => row => column(row,key) === column(row,value), gt: (key,value) => row => column(row,key) > value, isNull: key => row => column(row,key) == null, and: (...terms) => row => terms.every(term => term(row)), or: (...terms) => row => terms.some(term => term(row)), inArray: (key,values) => row => values.includes(column(row,key)) };
const qualify = (table,row) => Object.fromEntries(Object.entries(row).map(([key,value]) => [`${table.name}.${key}`,value]));
const db = {
  select(fields) { return { from(table) {
    let rows = data[table.name].map(row => qualify(table,row));
    return { innerJoin(other,on) { rows = rows.flatMap(row => data[other.name].map(value => ({...row,...qualify(other,value)})).filter(on)); return this; }, async where(predicate) {
      return rows.filter(predicate).map(row => fields ? Object.fromEntries(Object.entries(fields).map(([key,value]) => [key,typeof value === 'object' ? Object.fromEntries(Object.entries(row).filter(([k]) => k.startsWith(`${value.name}.`)).map(([k,v]) => [k.split('.')[1],v])) : row[value]])) : Object.fromEntries(Object.entries(row).map(([key,value]) => [key.split('.')[1],value])));
    } };
  } }; },
  insert(table) { return { values(value) { return { async onConflictDoUpdate({set}) { const existing = data[table.name].find(row => row.pairId === value.pairId); if (existing) Object.assign(existing,set); else data[table.name].push({...value}); } }; } }; },
};
const fail = (statusCode,message) => { throw Object.assign(new Error(message),{statusCode}); };
const shared = { id: { parse(value) { assert.match(value,/^[a-f0-9-]{36}$/); return value; } } };
const { pairAccess } = await source('apps/api/src/access.ts', { 'drizzle-orm':sql, './db.js':{db}, './schema.js':tables });
const settings = { SESSION_SECRET:'test-double', APP_URL:'https://tests.invalid', TOKEN_TTL_SECONDS:60, SYNC_PORT:0, BOARD_SESSION_MIN:60 };
class SignJWT { constructor(payload) { this.payload={...payload}; } setSubject(value) { this.payload.sub=value; return this; } setProtectedHeader() { return this; } setIssuer() { return this; } setAudience() { return this; } setIssuedAt() { return this; } setExpirationTime() { return this; } async sign() { return JSON.stringify(this.payload); } }
const jwt = { SignJWT, jwtVerify: async token => ({payload:JSON.parse(token)}) };
const { boardRoutes } = await source('apps/api/src/boards.ts', { 'drizzle-orm':sql, jose:jwt, zod:{z:{}}, yjs:{}, '@lessonboard/shared':shared, './db.js':{db}, './schema.js':tables, './access.js':{fail,pairAccess}, './config.js':{settings}, './board-session.js':{boardSessionExpiry:async()=>Date.now()+3600000,startBoardSession:async()=>({})} });
const routes = new Map(), app = Object.fromEntries(['get','post','patch'].map(method => [method,(path,handler) => routes.set(`${method} ${path}`,handler)])); await boardRoutes(app);
let hooks, database;
await source('apps/sync/src/index.ts', {
  '@hocuspocus/server':{ Server: class { constructor(config) { hooks=config; } async listen() {} } },
  'node:crypto':{randomUUID}, '@hocuspocus/extension-database':{ Database:class { constructor(config) { database=config; } } },
  yjs:{ encodeStateAsUpdate:document => document.bytes }, jose:jwt, 'drizzle-orm':sql,
  '@lessonboard/api/db':{db,pool:{}}, '@lessonboard/api/schema':tables,
  '@lessonboard/api/connection-tests':{loadTestDocument(){},parseTestDocument(){},saveTestDocument(){},testAccess(){}},
  '@lessonboard/api/board-session':{activeBoardLesson:async()=>false}, '@lessonboard/api/access':{pairAccess}, '@lessonboard/api/auth':{safeUser:value=>value}, '@lessonboard/api/config':{settings},
  '@lessonboard/api/legal':{needsConsent:async()=>false}, '@lessonboard/api/logging':{log(){}}, '@lessonboard/shared':{roomMessageSchema:{}}, './room-state.js':{RoomPresence:class{}},
});
const pairId=randomUUID(), tutor={id:randomUUID(),role:'tutor',status:'active',name:'Tutor'}, student={id:randomUUID(),role:'student',status:'active',name:'Student'}, parent={id:randomUUID(),role:'parent',status:'active',name:'Parent'}, outsider={id:randomUUID(),role:'student',status:'active',name:'Other'};
data.users.push(tutor,student,parent,outsider); data.pairs.push({id:pairId,tutorId:tutor.id,studentId:student.id});
const guardian={parentId:parent.id,studentId:student.id,revokedAt:null}; data.guardians.push(guardian);
const issue = async user => { const sessionId=randomUUID(); data.sessions.push({id:sessionId,userId:user.id,expiresAt:new Date(Date.now()+60_000)}); return routes.get('post /api/pairs/:pairId/calculator-token')({params:{pairId},user,sessionId}); };
const authenticate = async result => { const connectionConfig={}; const context=await hooks.onAuthenticate({token:result.token,documentName:`calculator:${pairId}`,connectionConfig}); return {context,connectionConfig}; };

test('server grants tutor/student calculator edits and parent read-only access', async () => {
  for (const user of [tutor,student,parent]) { const result=await issue(user), authenticated=await authenticate(result); assert.equal(result.readOnly,user===parent); assert.equal(authenticated.connectionConfig.readOnly,user===parent); }
});
test('server denies outsiders and refuses a calculator token on another document', async () => {
  await assert.rejects(issue(outsider),error=>error.statusCode===403);
  const result=await issue(tutor); await assert.rejects(hooks.onAuthenticate({token:result.token,documentName:`calculator:${randomUUID()}`,connectionConfig:{}}),/Invalid board token/);
});
test('server rechecks parent permissions before writes and rejects a revoked guardian', async () => {
  const {context}=await authenticate(await issue(parent)), connection={readOnly:false};
  await hooks.beforeHandleMessage({context,documentName:`calculator:${pairId}`,connection}); assert.equal(connection.readOnly,true);
  guardian.revokedAt=new Date(); await assert.rejects(hooks.beforeHandleMessage({context,documentName:`calculator:${pairId}`,connection}),error=>error.statusCode===403); guardian.revokedAt=null;
});
test('server rejects messages after logout and account disablement', async () => {
  const {context}=await authenticate(await issue(student)); data.sessions=data.sessions.filter(session=>session.id!==context.sessionId);
  await assert.rejects(hooks.beforeHandleMessage({context,documentName:`calculator:${pairId}`,connection:{}}),/Session is no longer available/);
  const active=await authenticate(await issue(student)); student.status='disabled'; await assert.rejects(hooks.beforeHandleMessage({context:active.context,documentName:`calculator:${pairId}`,connection:{}}),/not active/); student.status='active';
});
test('calculator updates save and reload separately from drawing content/events', async () => {
  const document={bytes:Buffer.from('shared calculator state')}; await hooks.onChange({documentName:`calculator:${pairId}`,document});
  assert.deepEqual(await database.fetch({documentName:`calculator:${pairId}`}),document.bytes); assert.equal(data.yjsDocuments.length,0); assert.equal(data.boardEvents.length,0);
  document.bytes=Buffer.from('updated history'); await database.store({documentName:`calculator:${pairId}`,state:document.bytes}); assert.equal(data.calculators.length,1); assert.deepEqual(data.calculators[0].state,document.bytes);
});

test('server rejects an expired standalone workspace session on existing sync connections', async () => {
  const {context}=await authenticate(await issue(student));
  context.boardSessionExpiresAt=Date.now()-1;
  await assert.rejects(hooks.beforeHandleMessage({context,documentName:`calculator:${pairId}`,connection:{}}),/Board session finished/);
});
