// Self-check de la autorización server-side (auditoría de seguridad 15/12/2026): los handlers REALES de
// api/tickets.ts, api/users.ts, api/roles.ts y api/push-subscribe.ts, empaquetados con esbuild y con los
// bordes (jwt, Supabase, Graph, caches de rol/usuario) reemplazados por stubs.
// Correr:  npx tsx scripts/check-api-permisos.mts
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const tmp = mkdtempSync(join(tmpdir(), 'api-permisos-check-'));
const g = globalThis as any;
process.env.SHAREPOINT_SITE_ID = 'site';

writeFileSync(join(tmp, 'jwt-stub.mjs'), 'export const requireAuth = (h) => h;');
// __rol: 'ok' (rol con __perms) | 'sin_rol' (Perfil_U no matchea) | 'fallo_usuario' | 'fallo_roles'
writeFileSync(join(tmp, 'role-cache-stub.mjs'), `
export async function getRoleByName() {
  return globalThis.__rol === 'ok' ? { name: 'Rol', permissions: globalThis.__perms ?? [], modules: globalThis.__mods ?? [], filterByFloors: !!globalThis.__filtra } : null;
}
export async function getRolesCached() { return globalThis.__rol === 'fallo_roles' ? [] : [{ name: 'Rol' }]; }
export function invalidateRoleCache() {}
`);
writeFileSync(join(tmp, 'user-cache-stub.mjs'), `
export async function getUserAreasById(id) {
  globalThis.__lookups.push(id);
  return globalThis.__rol === 'fallo_usuario' ? null : { id, perfil: 'Rol Real', assignedAreas: globalThis.__areas ?? [] };
}
export function invalidateUserCache() {}
`);
writeFileSync(join(tmp, 'push-utils-stub.mjs'), 'export const effectiveAreaNames = (o, d) => ({ origin: o, dest: d });');
writeFileSync(join(tmp, 'graph-stub.mjs'), `
const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
export async function graphFetch(url, init) {
  globalThis.__ops.push({ op: 'graph', url, method: init?.method ?? 'GET', body: init?.body });
  if (!init?.method) return url.includes('?$expand=fields&$top') ? ok({ value: [] }) : ok({ fields: { Aplicacion_U: globalThis.__app ?? 'Traslados' } });
  return ok({ id: '99' });
}
export const graphFetchRetry = graphFetch;
export const conTecho = (p) => p;
`);
writeFileSync(join(tmp, 'supabase-admin-stub.mjs'), `
export function isSupabaseAdminConfigured() { return true; }
export function getSupabaseAdmin() {
  return {
    from(table) {
      const st = { table, op: null, payload: null, filters: [] };
      const f = (k) => (...a) => { st.filters.push([k, ...a]); return api; };
      const done = () => {
        if (st.op && st.op !== 'select') globalThis.__ops.push({ table, op: st.op, payload: st.payload, filters: st.filters });
        const rows = st.op === 'update' ? Array.from({ length: globalThis.__updRows ?? 1 }, () => ({ id_univoco: 'x', endpoint: 'e', id: 'r1' }))
          : st.op === 'select' ? (globalThis.__sel?.[table] ?? []) : [];
        return { data: rows, error: null };
      };
      const api = {
        select() { st.op ??= 'select'; return api; },
        eq: f('eq'), neq: f('neq'), not: f('not'), in: f('in'), or: f('or'), is: f('is'),
        limit() { return api; }, order() { return api; }, range() { return api; },
        update(p) { st.op = 'update'; st.payload = p; return api; },
        delete() { st.op = 'delete'; return api; },
        insert(p) { st.op = 'insert'; st.payload = p; return api; },
        upsert(p) { st.op = 'upsert'; st.payload = p; return api; },
        single() { done(); return Promise.resolve({ data: { id: 'r1' }, error: null }); },
        maybeSingle() { return Promise.resolve({ data: globalThis.__cur ?? null, error: null }); },
        then(res, rej) { return Promise.resolve(done()).then(res, rej); },
      };
      return api;
    },
  };
}
`);

writeFileSync(join(tmp, 'gamma-stub.mjs'), `
export const GAMMA_BASE = 'http://gamma';
export async function getToken() { return 't'; }
export async function fetchWithTimeout() {
  globalThis.__gammaCalls = (globalThis.__gammaCalls ?? 0) + 1;
  if (!globalThis.__gamma) throw new Error('gamma caído');
  return { ok: true, status: 200, text: async () => JSON.stringify(globalThis.__gamma) };
}
export async function fetchPatientDetails() { return null; }
export async function fetchEventDetails() { return globalThis.__evento ?? null; }
export async function getEventCached() { return null; }
export function setEventCache() {}
export function simpleHash(x) { return String(x).length.toString(36); }
export function calcAge() { return undefined; }
`);
writeFileSync(join(tmp, 'enrich-store-stub.mjs'), 'export const enrichReadsFromSupabase = () => false; export async function readEnrichPayloadSupabase() { return null; }');

async function cargar(entry: string, exportName = 'default') {
  const out = join(tmp, `${entry}.bundle.mjs`);
  await build({
    entryPoints: [resolve(`api/${entry}.ts`)],
    bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
    plugins: [{
      name: 'stub-edges',
      setup(b) {
        const to = (re: RegExp, file: string) => b.onResolve({ filter: re }, () => ({ path: join(tmp, file) }));
        to(/(^|\/)jwt(\.js)?$/, 'jwt-stub.mjs');
        to(/(^|\/)role-cache(\.js)?$/, 'role-cache-stub.mjs');
        to(/(^|\/)user-cache(\.js)?$/, 'user-cache-stub.mjs');
        to(/(^|\/)supabase-admin(\.js)?$/, 'supabase-admin-stub.mjs');
        to(/(^|\/)push-utils(\.js)?$/, 'push-utils-stub.mjs');
        to(/(^|\/)graph(\.js)?$/, 'graph-stub.mjs');
        to(/(^|\/)gamma-client(\.js)?$/, 'gamma-stub.mjs');
        to(/(^|\/)enrich-store(\.js)?$/, 'enrich-store-stub.mjs');
      },
    }],
  });
  return (await import(pathToFileURL(out).href))[exportName] as (req: any, res: any) => Promise<void>;
}

type Opts = { perms?: string[]; mods?: string[]; rol?: string; cur?: any; areas?: string[]; filtra?: boolean; updRows?: number; app?: string; sel?: Record<string, any[]>; query?: any; url?: string };
function correr(handler: (req: any, res: any) => Promise<void>) {
  return async (method: string, body: any, o: Opts = {}) => {
    g.__ops = []; g.__lookups = []; g.__perms = o.perms ?? []; g.__rol = o.rol ?? 'ok'; g.__cur = o.cur ?? null;
    g.__areas = o.areas ?? []; g.__filtra = !!o.filtra; g.__updRows = o.updRows ?? 1; g.__app = o.app; g.__mods = o.mods ?? []; g.__sel = o.sel ?? {};
    const res: any = { code: 200, body: null, setHeader() {}, status(c: number) { this.code = c; return this; }, json(b: any) { this.body = b; return this; }, end() { return this; } };
    await handler({ method, body, headers: {}, query: o.query ?? {}, url: o.url, user: { id: '7', name: 'Cuenta Real', sede: 'HPR' } }, res);
    const escrituras = (g.__ops as any[]).filter(x => x.op !== 'graph' || x.method !== 'GET');
    return { code: res.code as number, body: res.body, ops: g.__ops as any[], escrituras };
  };
}
const silencio = console.warn; console.warn = () => {}; // los avisos de "se deja pasar" son esperados acá
const log = console.log; console.log = () => {};

// ═══ TRASLADOS ═══════════════════════════════════════════════════════════════
const tickets = correr(await cargar('tickets'));
const alta = { id: 'T1', patientName: 'X', origin: 'A', destination: 'B', status: 'Esperando Habitacion', workflow: 'INTERNAL',
  createdBy: 'Otra Persona', createdById: 999, createdAt: '2020-01-01T00:00:00Z', completedAt: '2020-01-02T00:00:00Z', intervenedByHostess: 'SI' };

let r = await tickets('POST', alta, { perms: ['confirmar_limpieza'] });
assert(r.code === 403 && r.escrituras.length === 0, 'crear sin crear_ticket → 403, no escribe');
r = await tickets('POST', alta, { perms: ['crear_ticket'] });
assert.equal(r.code, 201, 'crear con crear_ticket → 201');
const fila = r.escrituras[0].payload;
assert.equal(fila.created_by, 'Cuenta Real', 'autor = el del token, no el del body');
assert.equal(fila.created_by_id, 7);
assert(!('created_at' in fila) && !('completed_at' in fila), 'las fechas las pone la base');
assert.equal(fila.intervino_azafata, 'NO');
for (const status of ['Por Consolidar', 'Consolidado', 'Cancelado', 'En Traslado']) {
  r = await tickets('POST', { ...alta, status }, { perms: ['crear_ticket'] });
  assert(r.code === 400 && r.escrituras.length === 0, `un traslado no puede nacer "${status}"`);
}
r = await tickets('POST', alta, { rol: 'sin_rol' });
assert.equal(r.code, 403, 'usuario sin rol activo → 403');
r = await tickets('POST', alta, { rol: 'fallo_usuario' });
assert.equal(r.code, 201, 'SharePoint caído → no frena la operatoria');
r = await tickets('POST', alta, { rol: 'fallo_roles' });
assert.equal(r.code, 201, 'roles ilegibles → no frena la operatoria');

// Cada transición pide SU permiso, desde SU estado anterior.
const fila0 = (status: string, extra: any = {}) => ({ status, urgencia: false, intervino_azafata: 'NO', cama_destino: 'B', ...extra });
const pasos: [string, string, string][] = [
  ['Esperando Habitacion', 'Habitacion Lista', 'confirmar_limpieza'],
  ['Habitacion Lista', 'En Traslado', 'iniciar_traslado'],
  ['En Traslado', 'Por Consolidar', 'confirmar_recepcion'],
  ['Habitacion Lista', 'Por Consolidar', 'confirmar_recepcion'],
  ['Por Consolidar', 'Consolidado', 'consolidar'],
  ['Esperando Habitacion', 'Cancelado', 'cancelar_ticket'],
  ['Presolicitud', 'Cancelado', 'cancelar_pre_ticket'],
];
const TODOS = ['crear_ticket', 'editar_ticket', 'cancelar_ticket', 'confirmar_limpieza', 'iniciar_traslado', 'confirmar_recepcion',
  'consolidar', 'crear_pre_ticket', 'completar_pre_ticket', 'cancelar_pre_ticket'];
for (const [de, a, permiso] of pasos) {
  r = await tickets('PATCH', { id: 'T1', status: a }, { perms: TODOS.filter(p => p !== permiso), cur: fila0(de) });
  assert(r.code === 403 && r.escrituras.length === 0, `${de} → ${a} sin ${permiso} → 403`);
  r = await tickets('PATCH', { id: 'T1', status: a }, { perms: [permiso], cur: fila0(de) });
  assert.equal(r.code, 200, `${de} → ${a} con ${permiso} → 200`);
  const u = r.escrituras[0];
  assert(u.filters.some((x: any[]) => x[0] === 'eq' && x[1] === 'status' && x[2] === de), `${de} → ${a}: CAS por el estado leído`);
}
// Saltos que no existen en el circuito.
for (const [de, a] of [['Esperando Habitacion', 'En Traslado'], ['Esperando Habitacion', 'Consolidado'], ['Habitacion Lista', 'Consolidado'],
  ['Esperando Habitacion', 'Por Consolidar'], ['Consolidado', 'Esperando Habitacion'], ['Cancelado', 'Habitacion Lista'],
  ['Habitacion Lista', 'Presolicitud'], ['Habitacion Lista', 'Esperando Habitacion']]) {
  r = await tickets('PATCH', { id: 'T1', status: a }, { perms: TODOS, cur: fila0(de) });
  assert([400, 409].includes(r.code) && r.escrituras.length === 0, `${de} → ${a} no es una transición válida (dio ${r.code})`);
}
// Reintentos de algo que ya quedó: no son errores ni escriben.
r = await tickets('PATCH', { id: 'T1', status: 'Consolidado' }, { perms: [], cur: fila0('Consolidado') });
assert(r.code === 200 && r.body.unchanged && r.escrituras.length === 0, 'reintento de un cierre ya hecho → noop');
r = await tickets('PATCH', { id: 'T1', status: 'Habitacion Lista', intervenedByHostess: 'SI' }, { perms: [], cur: fila0('Habitacion Lista') });
assert(r.code === 200 && r.body.unchanged, 'doble toque de "Habitación lista" → noop');

// Una urgencia también la cancela quien la cargó.
r = await tickets('PATCH', { id: 'T1', status: 'Cancelado' }, { perms: ['cancelar_pre_ticket'], cur: fila0('Por Consolidar', { urgencia: true }) });
assert.equal(r.code, 200, 'urgencia + cancelar_pre_ticket → 200');
r = await tickets('PATCH', { id: 'T1', status: 'Cancelado' }, { perms: ['cancelar_pre_ticket'], cur: fila0('Esperando Habitacion') });
assert.equal(r.code, 403, 'traslado común + cancelar_pre_ticket → 403');

// Los "bypass" del chequeo viejo, que dependía de flags del body.
r = await tickets('PATCH', { id: 'T1', status: 'Esperando Habitacion', destination: 'C', intervenedByHostess: 'SI' }, { perms: ['confirmar_limpieza'], cur: fila0('Presolicitud', { cama_destino: null }) });
assert(r.code === 403 && r.escrituras.length === 0, 'configurar un pre-ticket con el flag de azafata ya no saltea completar_pre_ticket');
r = await tickets('PATCH', { id: 'T1', status: 'Cancelado', destination: 'x' }, { perms: ['editar_ticket'], cur: fila0('Presolicitud', { cama_destino: null }) });
assert(r.code === 403 && r.escrituras.length === 0, 'cancelar un pre-ticket mandando destino ya no saltea cancelar_pre_ticket');
r = await tickets('PATCH', { id: 'T1', status: 'Esperando Habitacion', destination: 'C', observations: 'o' }, { perms: ['completar_pre_ticket'], cur: fila0('Presolicitud', { cama_destino: null }) });
assert.equal(r.code, 200, 'configurar destino con completar_pre_ticket → 200');
assert.equal(r.escrituras[0].payload.cama_destino, 'C');

// Edición: permiso + reglas que antes solo estaban en pantalla.
r = await tickets('PATCH', { id: 'T1', observations: 'o' }, { perms: ['consolidar'], cur: fila0('Esperando Habitacion') });
assert.equal(r.code, 403, 'editar sin editar_ticket → 403');
r = await tickets('PATCH', { id: 'T1', observations: 'o' }, { perms: ['editar_ticket'], cur: fila0('Habitacion Lista', { intervino_azafata: 'SI' }) });
assert.equal(r.code, 409, 'editar después de que intervino la azafata → 409');
r = await tickets('PATCH', { id: 'T1', destination: 'C', status: 'Habitacion Lista', destinationArea: 'Piso C' }, { perms: ['editar_ticket'], cur: fila0('Esperando Habitacion', { cama_destino_area: 'Piso B' }) });
assert.equal(r.code, 200, 'editar el destino → 200');
assert.equal(r.escrituras[0].payload.cama_destino_area, 'Piso C', 'al cambiar el destino se actualiza su sector');
assert.notEqual(r.escrituras[0].payload.intervino_azafata, 'SI', 'una edición no cuenta como intervención de la azafata');

// Columnas: cada acción escribe solo las suyas.
r = await tickets('PATCH', { id: 'T1', status: 'Habitacion Lista', patientName: 'OTRO', patientCode: '1', origin: 'Z', destination: 'B',
  workflow: 'X', createdBy: 'Otro', createdAt: '2020-01-01', completedAt: '2020-01-01', rejectionReason: 'r', observations: 'o' },
  { perms: ['confirmar_limpieza'], cur: fila0('Esperando Habitacion') });
assert.equal(r.code, 200);
assert.deepEqual(Object.keys(r.escrituras[0].payload).sort(), ['intervino_azafata', 'last_actor_id', 'status', 'version'], 'la azafata solo cambia el estado');
r = await tickets('PATCH', { id: 'T1', status: 'Consolidado', completedAt: '2020-01-01T00:00:00Z', patientName: 'OTRO', patientCode: '1' }, { perms: ['consolidar'], cur: fila0('Por Consolidar') });
const c = r.escrituras[0].payload;
assert(!('paciente' in c) && !('codigo_paciente' in c), 'consolidar un traslado común no reescribe al paciente');
assert(c.completed_at && !String(c.completed_at).startsWith('2020'), 'la hora de cierre es la del servidor');

// Piso de la azafata: siempre, con o sin flag, y con sectores vacíos.
const P5 = 'Internacion 5° Piso HPR', P6 = 'Internacion 6° Piso HPR';
const enP6 = fila0('Habitacion Lista', { cama_origen_area: P6, cama_destino_area: P5 });
r = await tickets('PATCH', { id: 'T1', status: 'En Traslado' }, { perms: ['iniciar_traslado'], filtra: true, areas: [P5], cur: enP6 });
assert(r.code === 403 && r.escrituras.length === 0, 'iniciar traslado es del piso de ORIGEN → la del destino 403');
r = await tickets('PATCH', { id: 'T1', status: 'En Traslado' }, { perms: ['iniciar_traslado'], filtra: true, areas: [P6], cur: enP6 });
assert.equal(r.code, 200, 'la azafata del piso de origen inicia');
r = await tickets('PATCH', { id: 'T1', status: 'En Traslado' }, { perms: ['iniciar_traslado'], filtra: true, areas: [], cur: enP6 });
assert.equal(r.code, 200, 'rol que filtra por pisos sin sectores en el ABM (los elige en la app) → como hasta ahora');
r = await tickets('PATCH', { id: 'T1', status: 'En Traslado' }, { perms: ['iniciar_traslado'], filtra: false, areas: [], cur: enP6 });
assert.equal(r.code, 200, 'rol que no filtra por pisos (Admisión "actuando como") → sin restricción');

r = await tickets('PATCH', { id: 'NO-EXISTE', status: 'Cancelado' }, { perms: TODOS, cur: null });
assert(r.code === 404 && r.escrituras.length === 0, 'traslado inexistente → 404');

// ═══ ABM DE USUARIOS ═════════════════════════════════════════════════════════
const users = correr(await cargar('users'));
for (const [m, body] of [['GET', {}], ['POST', { username: 'u', password: 'p', name: 'n' }], ['PATCH', { spItemId: '12', role: 'Admin' }], ['DELETE', { spItemId: '12' }]] as const) {
  r = await users(m, body, { perms: TODOS });
  assert(r.code === 403 && r.ops.every(o => o.op !== 'graph'), `usuarios ${m} sin abm_usuarios → 403 sin tocar SharePoint`);
  r = await users(m, body, { rol: 'fallo_usuario' });
  assert.equal(r.code, 503, `usuarios ${m} sin poder verificar el permiso → 503 (estricto)`);
  r = await users(m, body, { rol: 'sin_rol' });
  assert.equal(r.code, 403, `usuarios ${m} con usuario sin rol → 403`);
  r = await users(m, body, { perms: ['abm_usuarios'] });
  assert([200, 201].includes(r.code), `usuarios ${m} con abm_usuarios → ok (dio ${r.code})`);
}
for (const malo of ['1/../../x', '12?x=1', '12#', 'abc', '']) {
  r = await users('PATCH', { spItemId: malo, role: 'Admin' }, { perms: ['abm_usuarios'] });
  assert(r.code === 400 && r.escrituras.length === 0, `spItemId "${malo}" → 400`);
}
r = await users('PATCH', { spItemId: '12', password: 'x' }, { perms: ['abm_usuarios'], app: 'OtraApp' });
assert(r.code === 404 && r.escrituras.length === 0, 'usuario de otra aplicación → 404, no se toca');
r = await users('DELETE', { spItemId: '12' }, { perms: ['abm_usuarios'], app: 'OtraApp' });
assert(r.code === 404 && r.escrituras.length === 0, 'baja de usuario de otra aplicación → 404');
// La contraseña no puede terminar en los logs.
const lineas: string[] = []; console.log = (...a: any[]) => { lineas.push(a.join(' ')); };
r = await users('PATCH', { spItemId: '12', password: 'SUPER-SECRETA-123' }, { perms: ['abm_usuarios'] });
console.log = () => {};
assert.equal(r.code, 200);
assert(lineas.length > 0 && !lineas.some(l => l.includes('SUPER-SECRETA-123')), 'el log del PATCH no incluye la contraseña');

// ═══ ABM DE ROLES ════════════════════════════════════════════════════════════
const roles = correr(await cargar('roles'));
r = await roles('GET', {}, { perms: TODOS });
assert.equal(r.code, 403, 'roles GET sin abm_roles ni abm_usuarios → 403');
r = await roles('GET', {}, { perms: ['abm_usuarios'] });
assert.equal(r.code, 200, 'roles GET con abm_usuarios (selector del ABM de usuarios) → 200');
for (const [m, body] of [['POST', { name: 'Nuevo' }], ['PATCH', { spItemId: 'r1', permissions: ['abm_roles'] }], ['DELETE', { spItemId: 'r1' }]] as const) {
  r = await roles(m, body, { perms: ['abm_usuarios', ...TODOS] });
  assert(r.code === 403 && r.escrituras.length === 0, `roles ${m} sin abm_roles → 403 sin escribir`);
  r = await roles(m, body, { rol: 'fallo_roles' });
  assert.equal(r.code, 503, `roles ${m} sin poder verificar → 503`);
  r = await roles(m, body, { perms: ['abm_roles'] });
  assert.equal(r.code, 200, `roles ${m} con abm_roles → 200`);
}

// ═══ SUSCRIPCIÓN PUSH ════════════════════════════════════════════════════════
const push = correr(await cargar('push-subscribe'));
const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' },
  userId: '999', role: 'Admision', assignedAreas: [], sede: 'OTRA' };
r = await push('POST', sub, { areas: [P5] });
assert.equal(r.code, 200);
const s = r.escrituras[0].payload;
assert.equal(s.user_id, '7', 'user_id = el del token, no el del body');
assert.equal(s.user_role, 'Rol Real', 'rol = el de 00.Usuarios, no el declarado');
assert.deepEqual(s.assigned_areas, [P5], 'sectores = los de 00.Usuarios, no los declarados');
assert.equal(s.sede, 'HPR');
assert.deepEqual(g.__lookups, ['7'], 'el rol se busca por el usuario del token');
// SharePoint caído: no se inventa nada. Dispositivo ya anotado → solo heartbeat; nuevo → 503.
r = await push('POST', sub, { rol: 'fallo_usuario', updRows: 1 });
assert.equal(r.code, 200);
assert(r.escrituras.length === 1 && r.escrituras[0].op === 'update' && !('user_role' in r.escrituras[0].payload) && !('assigned_areas' in r.escrituras[0].payload),
  'sin poder verificar: refresca el heartbeat y conserva rol/sectores');
assert(r.escrituras[0].filters.some((x: any[]) => x[1] === 'user_id' && x[2] === '7'), 'y solo sobre la fila de ESE usuario');
r = await push('POST', sub, { rol: 'fallo_usuario', updRows: 0 });
assert.equal(r.code, 503, 'dispositivo nuevo sin poder verificar → 503 (el cliente reintenta)');
for (const endpoint of ['http://fcm.googleapis.com/x', 'javascript:alert(1)', 'no-es-url', 123]) {
  r = await push('POST', { ...sub, endpoint }, {});
  assert(r.code === 400 && r.escrituras.length === 0, `endpoint ${JSON.stringify(endpoint)} → 400`);
}
r = await push('POST', { ...sub, keys: { p256dh: { x: 1 }, auth: 'a' } }, {});
assert.equal(r.code, 400, 'keys con forma inválida → 400');

// ═══ SEGUNDA TANDA (severidad media) ════════════════════════════════════════
// Un usuario cuyo rol ya no existe NO gana acciones (antes los chequeos de pre-ticket y cirugía lo dejaban pasar).
r = await tickets('POST', { ...alta, status: 'Presolicitud', destination: null }, { rol: 'sin_rol' });
assert(r.code === 403 && r.escrituras.length === 0, 'pre-ticket con usuario sin rol activo → 403');
r = await tickets('POST', { ...alta, status: 'Presolicitud', destination: null }, { rol: 'fallo_usuario' });
assert.equal(r.code, 201, 'pre-ticket con SharePoint caído → sigue pasando');

// Autoría de los eventos: la del token.
const eventos = correr(await cargar('ticket-events'));
r = await eventos('POST', { ticketId: 'T1', tipo: 'Inicio Traslado', usuario: 'Otra Persona', usuarioId: 999, operador: 'Juan' });
assert.equal(r.code, 201);
assert.equal(r.escrituras[0].payload.usuario, 'Cuenta Real', 'evento: usuario = el del token');
assert.equal(r.escrituras[0].payload.usuario_id, 7, 'evento: id = el del token');
assert.equal(r.escrituras[0].payload.operador, 'Juan', 'el operador (cuenta compartida) sigue viniendo del cliente');

// Limpieza de rutina: iniciar y finalizar piden limpieza_rutina.
const rutina = correr(await cargar('limpiezas-rutina'));
r = await rutina('POST', { bedLabel: 'Hab 1 - Cama 1', userName: 'Otra', userId: '999' }, { perms: ['confirmar_limpieza'] });
assert(r.code === 403 && r.escrituras.length === 0, 'iniciar rutina sin limpieza_rutina → 403');
r = await rutina('PATCH', { bedLabel: 'Hab 1 - Cama 1', action: 'FINALIZAR' }, { perms: ['confirmar_limpieza'], cur: { id: 'x', estado: 'INICIADA' } });
assert(r.code === 403 && r.escrituras.length === 0, 'finalizar rutina sin limpieza_rutina → 403');
r = await rutina('PATCH', { bedLabel: 'Hab 1 - Cama 1', action: 'FINALIZAR', userName: 'Otra', userId: '999' }, { perms: ['limpieza_rutina'], cur: { id: 'x', estado: 'INICIADA' } });
assert.equal(r.code, 200, 'finalizar rutina con limpieza_rutina → 200');
assert.equal(r.escrituras[0].payload.finalizada_por, 'Cuenta Real', 'rutina: quién finalizó = el del token');

// Comandas: cambiar el estado pide lo mismo que la pantalla.
const dietas = correr(await cargar('dietas'));
const entregar = { spItemId: 'c1', action: 'entregar' };
r = await dietas('PATCH', entregar, { perms: ['crear_ticket', 'consolidar', 'confirmar_recepcion'] });
assert(r.code === 403 && r.escrituras.length === 0, 'entregar una bandeja sin Comandas → 403');
r = await dietas('PATCH', entregar, { mods: ['Gestion Comandas'] });
assert.equal(r.code, 200, 'con el módulo Gestión Comandas → 200');
assert(r.escrituras[0].filters.some((x: any[]) => x[1] === 'entorno'), 'el cambio por id queda acotado al entorno');
r = await dietas('PATCH', { ...entregar, action: 'anular' }, { perms: ['cargar_comanda_desayuno'] });
assert.equal(r.code, 200, 'quien carga comandas en el mapa puede quitarlas');
const reubicar = { action: 'reubicar', patientCode: '55', bedLabel: 'Hab 2 - Cama 1' };
r = await dietas('PATCH', reubicar, { perms: ['confirmar_recepcion'] });
assert.equal(r.code, 200, 'la azafata que confirma la recepción muda las bandejas (automático)');
r = await dietas('PATCH', reubicar, { perms: ['consolidar'] });
assert.equal(r.code, 200, 'Admisión al consolidar también');
r = await dietas('PATCH', reubicar, { perms: ['crear_ticket', 'iniciar_traslado'] });
assert.equal(r.code, 403, 'reubicar sin ninguno de esos permisos → 403');

// Cirugía: el candado de consentimiento usa el tipo de internación y el evento del SERVIDOR.
const cirugia = correr(await cargar('cirugia'));
const listo = { idUnivoco: 'cx1', camaOrigen: 'Hab 417 - Cama 01', pacienteCodigo: '55', admissionTypeCode: 'Q', eventKey: 'ZZZ-1', area: 'Piso 4' };
const enrich = (tipo: string) => ({ enrich_camas: [{ event_key: 'HIN-100', patient_code: '55', payload: { admissionTypeCode: tipo, cama: 'Hab 417 - Cama 01' } }] });
g.__evento = { EVE_PACIENTE: '99', EVE_TIPO_INTERNACION: 'Q' }; // el evento inventado es de otro paciente
r = await cirugia('POST', listo, { perms: ['cirugia_listo'], sel: enrich('C') });
assert(r.code === 403 && r.escrituras.length === 0, 'el body dice "Q" pero el servidor sabe que es clínico → 403');
r = await cirugia('POST', { ...listo, pacienteCodigo: undefined }, { perms: ['cirugia_listo'], sel: enrich('C') });
assert(r.code === 403 && r.escrituras.length === 0, 'omitir el código de paciente ya no saltea el candado (se resuelve por la cama)');
r = await cirugia('POST', listo, { perms: ['cirugia_listo'], sel: enrich('Q') });
assert.equal(r.code, 200, 'quirúrgico según el servidor → pasa');
assert.equal(r.escrituras.find((x: any) => x.table === 'cirugia_traslados').payload.event_key, 'HIN-100', 'se guarda el evento real, no el inventado');
g.__evento = undefined;
// La pantalla sabe algo que la tabla (cada 15 min) todavía no: se confirma con PROGAL en vivo.
g.__evento = { EVE_PACIENTE: '55', EVE_TIPO_INTERNACION: 'Q' };
r = await cirugia('POST', { ...listo, eventKey: 'HIN-100' }, { perms: ['cirugia_listo'], sel: enrich('C') });
assert.equal(r.code, 200, 'recién pasado a Quirúrgica en PROGAL → pasa aunque la tabla diga clínico');
r = await cirugia('POST', { ...listo, eventKey: 'HIN-200' }, { perms: ['cirugia_listo'], sel: enrich('C') });
assert.equal(r.code, 200, 'reingreso con otro evento → pasa');
assert.equal(r.escrituras.find((x: any) => x.table === 'cirugia_traslados').payload.event_key, 'HIN-200', 'y se guarda el evento nuevo');
g.__evento = { EVE_PACIENTE: '55', EVE_TIPO_INTERNACION: 'C' };
r = await cirugia('POST', { ...listo, eventKey: 'HIN-100' }, { perms: ['cirugia_listo'], sel: enrich('C') });
assert.equal(r.code, 403, 'PROGAL confirma que es clínico → 403');
g.__evento = undefined;
r = await cirugia('POST', { ...listo, eventKey: 'HIN-100' }, { perms: ['cirugia_listo'], sel: enrich('C') });
assert.equal(r.code, 200, 'PROGAL no responde → vale la pantalla, como antes');
r = await cirugia('POST', listo, { perms: ['cirugia_listo'], sel: {} });
assert.equal(r.code, 200, 'sin dato en el servidor (ingreso reciente) → vale lo que manda la pantalla, como antes');
r = await cirugia('POST', { ...listo, admissionTypeCode: 'C' }, { perms: ['cirugia_listo'], sel: {} });
assert.equal(r.code, 403, 'y un clínico sin marca de Admisión sigue bloqueado');
r = await cirugia('POST', listo, { rol: 'sin_rol', sel: enrich('Q') });
assert.equal(r.code, 403, 'cirugía con usuario sin rol activo → 403');

// bed-enrich: solo pacientes internados; ante la duda, deja pasar.
const bedEnrich = correr(await cargar('bed-enrich'));
const ocupadas = [{ codigo: 'S', nombre: 'Piso', habitaciones: [{ codigo: '1', camas: [{ codigo: '1', codigo_paciente: '77' }] }] }];
g.__gamma = ocupadas;
r = await bedEnrich('GET', null, { url: '/api/bed-enrich?patientCode=55', sel: { enrich_camas: [{ patient_code: '55' }] } });
assert.equal(r.code, 200, 'paciente en enrich_camas → ok');
r = await bedEnrich('GET', null, { url: '/api/bed-enrich?patientCode=77', sel: { enrich_camas: [{ patient_code: '55' }] } });
assert.equal(r.code, 200, 'recién ingresado: no está en enrich pero sí en el mapa de Gamma → ok');
r = await bedEnrich('GET', null, { url: '/api/bed-enrich?patientCode=123456', sel: { enrich_camas: [{ patient_code: '55' }] } });
assert.equal(r.code, 404, 'código que no es de ningún internado → 404');

// Contraseñas: se leen en los dos formatos; se escriben hasheadas solo con PASSWORD_HASH=1.
const pw = await import(pathToFileURL(resolve('api/password.ts')).href);
assert(pw.verificarPassword('clave123', 'clave123') && !pw.verificarPassword('clave123', 'clave124'), 'texto plano (formato actual) sigue entrando');
assert(!pw.verificarPassword('clave123', '') && !pw.verificarPassword('', '') && !pw.verificarPassword('clave123', ['clave123']), 'vacíos / no-string → no');
const h = pw.hashPassword('clave123');
assert(pw.esHash(h) && h.length < 255 && pw.verificarPassword(h, 'clave123') && !pw.verificarPassword(h, 'otra') && !pw.verificarPassword(h, h), 'hash: entra con la clave, no con otra ni con el propio hash');
assert(!pw.verificarPassword('scrypt$roto', 'scrypt$roto'), 'hash malformado nunca se compara como texto');
delete process.env.PASSWORD_HASH; assert.equal(pw.paraGuardar('x1'), 'x1', 'sin PASSWORD_HASH se guarda como hasta ahora');
process.env.PASSWORD_HASH = '1'; assert(pw.esHash(pw.paraGuardar('x1')), 'con PASSWORD_HASH=1 se guarda el hash'); delete process.env.PASSWORD_HASH;

console.warn = silencio; console.log = log;
console.log('OK — autorización server-side: traslados, ABM de usuarios y roles, suscripción push');
