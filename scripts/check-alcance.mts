// Alcance de lectura (api/alcance.ts) con los handlers REALES y el código REAL de la pantalla. Genera hospitales al
// azar y comprueba, para cada usuario limitado por piso:
//   1. que ve EXACTAMENTE lo mismo que viendo los datos completos (mapa, traslados, cirugías, estado de todas las camas);
//   2. que no le llega el nombre de ningún paciente ajeno.
// Correr:  npx tsx scripts/check-alcance.mts [cantidad de hospitales]
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { areaDeCama } from '../api/alcance';
import { makeAreaScope } from '../lib/ticketFilters';
import { Area } from '../types';

const tmp = mkdtempSync(join(tmpdir(), 'alcance-check-'));
const g = globalThis as any;
process.env.CLIENT_ID = process.env.CLIENT_SECRET = 'x';
console.warn = () => {}; const log = console.log; console.log = () => {};
const stub = (n: string, c: string) => writeFileSync(join(tmp, `${n}.mjs`), c);
stub('jwt', 'export const requireAuth = (h) => h;');
stub('role-cache', 'export const getRoleByName = async () => globalThis.__rol; export const getRolesCached = async () => [globalThis.__rol]; export function invalidateRoleCache() {}');
stub('cuenta-activa', 'export const cuentaEnLista = async () => globalThis.__cuenta;');
stub('user-cache', 'export const getUserAreasById = async () => null; export function invalidateUserCache() {}');
stub('push-utils', 'export const sendPushToSubscribers = async () => {}; export const effectiveAreaNames = (o, d) => ({ origin: o, dest: d });');
stub('graph', 'export const graphFetch = async () => ({ ok: false, status: 500, text: async () => "" }); export const graphFetchRetry = graphFetch; export const conTecho = (p) => p;');
stub('gamma-client', `export const GAMMA_BASE = ''; export const GAMMA_TIMEOUT_MS = 1; export const getToken = async () => 't'; export const simpleHash = (s) => String(s.length); export const calcAge = () => 1;
export const fetchWithTimeout = async () => { globalThis.__gammaN++; if (!globalThis.__gamma) throw new Error('caído'); return { ok: true, status: 200, text: async () => JSON.stringify(globalThis.__gamma) }; };
export const fetchEventDetails = async () => null; export const fetchPatientDetails = async () => null; export const getEventCached = async () => null; export const setEventCache = () => {};`);
stub('enrich-store', 'export const enrichReadsFromSupabase = () => true; export const readEnrichSupabase = async () => globalThis.__enrich; export const readEnrichPayloadSupabase = async () => null;');
// Supabase en memoria: aplica eq / in / not-in; lo demás no filtra (los datos generados ya vienen acotados).
stub('supabase-admin', `export const isSupabaseAdminConfigured = () => true;
export function getSupabaseAdmin() { return { from(t) { let rows = globalThis.__db[t] ?? []; const api = {};
  for (const k of ['select','or','order','limit','gte','lte','is','neq','range']) api[k] = () => api;
  api.range = (a) => { if (a > 0) rows = []; return api; };
  api.eq = (c, v) => { rows = rows.filter(r => r[c] === undefined || String(r[c]) === String(v)); return api; };
  api.in = (c, v) => { rows = rows.filter(r => v.map(String).includes(String(r[c]))); return api; };
  api.not = (c, o, v) => { const x = v.slice(1, -1).split(','); rows = rows.filter(r => !x.includes(String(r[c]))); return api; };
  api.then = (a, b) => Promise.resolve({ data: structuredClone(rows), error: null }).then(a, b); return api; } }; }`);
stub('supabase', 'export const supabase = {}; export const resetSupabasePase = () => {};');
const STUBS = ['jwt', 'role-cache', 'cuenta-activa', 'user-cache', 'push-utils', 'graph', 'gamma-client', 'enrich-store', 'supabase-admin'];
async function cargar(entry: string) {
  const out = join(tmp, entry.replace(/\W/g, '_') + '.out.mjs');
  await build({ entryPoints: [resolve(entry)], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error', define: { 'import.meta.env': '{}' },
    plugins: [{ name: 's', setup(b) {
      b.onResolve({ filter: /(^|\/)lib\/supabase$/ }, () => ({ path: join(tmp, 'supabase.mjs') }));
      for (const n of STUBS) b.onResolve({ filter: new RegExp(`^\\./${n}(\\.js)?$`) }, () => ({ path: join(tmp, `${n}.mjs`) }));
    } }] });
  return await import(pathToFileURL(out).href) as any;
}
const H: Record<string, any> = {};
for (const e of ['beds', 'tickets', 'cirugia', 'cirugia-marcas', 'dietas', 'limpiezas-rutina', 'ayuno-cambios', 'dieta-cambios', 'limpiezas', 'ticket-events', 'bed-enrich']) H[e] = (await cargar(`api/${e}.ts`)).default;
const { mergeBeds, buildCirugiaByBed } = await cargar('hooks/useHospitalState.ts');

type U = { areas: string[]; fbf: boolean; mods?: string[] };
async function pedir(e: string, u: U, query: any = {}, headers: any = {}) {
  g.__cuenta = { perfil: 'R', areas: u.areas };
  g.__rol = { name: 'R', permissions: [], modules: u.mods ?? ['Home', 'Operativa', 'Historial', 'Mapa de Camas', 'Gestion Limpieza', 'Gestion Comandas'], filterByFloors: u.fbf };
  const out: any = { code: 200, body: null, h: {} };
  const res: any = { setHeader(k: string, v: string) { out.h[k] = v; return res; }, status(c: number) { out.code = c; return res; }, json(b: any) { out.body = JSON.parse(JSON.stringify(b)); return res; }, end() { return res; } };
  await H[e]({ method: 'GET', query, headers, url: `/api/${e}?${new URLSearchParams(query)}`, user: { id: '7', name: 'U' } }, res);
  return out;
}

// ── sector por nombre de cama ────────────────────────────────────────────────
for (const [l, a] of [['Habitación 401 HPR - Cama 01', Area.PISO_4], ['Habitacion 817 HPR - Cama01', Area.PISO_8], ['Internación Transitoria HPR - Cama 05', Area.HIT],
  ['SALA DE ESPERA - Cama 05', Area.HRA], ['Unidad Coronaria HPR - Cama 02', Area.HUC], ['Unidad Terapia Intensiva HPR - Cama 01', Area.HUT], ['Urgencia / Ingreso directo', null], [null, null]] as const) assert.equal(areaDeCama(l), a, String(l));

// ── generador ────────────────────────────────────────────────────────────────
let semilla = 20261215;
const rnd = () => { semilla = (semilla * 1103515245 + 12345) & 0x7fffffff; return semilla / 0x7fffffff; };
const uno = <T,>(x: readonly T[]): T => x[Math.floor(rnd() * x.length)];
const SECT: [string, (i: number) => string][] = [
  ...[4, 5, 6, 7, 8].map(p => [`Internacion ${p}° Piso HPR`, (i: number) => `Habitación ${p}0${1 + (i >> 1)} HPR`] as [string, (i: number) => string]),
  [Area.HIT, () => 'Internación Transitoria HPR'], [Area.HRA, () => 'SALA DE ESPERA'], [Area.HUC, () => 'Unidad Coronaria HPR'], [Area.HUT, () => 'Unidad Terapia Intensiva HPR'],
];
const TST = ['Presolicitud', 'Esperando Habitacion', 'Habitacion Lista', 'En Traslado', 'Por Consolidar', 'Consolidado', 'Cancelado'];
const CST = ['LISTO_PARA_CIRUGIA', 'VAN_A_BUSCAR', 'EN_TRASLADO', 'EN_CIRUGIA', 'EN_DEVOLUCION'];
function hospital(k: number) {
  const camas: any[] = []; let pac = k * 1000; const iso = new Date(Date.now() - 3600e3).toISOString();
  g.__enrich = new Map();
  g.__gamma = SECT.map(([nombre, cuarto], si) => ({ codigo: si, nombre, habitaciones: [0, 2].map(b => ({ codigo: `${si}${b}`, nombre: cuarto(b), camas: [1, 2].map(c => {
    const ocupada = rnd() < 0.6; const code = ++pac;
    const label = `${cuarto(b)} - Cama 0${nombre.startsWith('Internacion ') ? c : b + c}`;
    camas.push({ label, area: nombre, code: ocupada ? String(code) : null, nombre: ocupada ? `NOMBRE${code}` : null });
    if (ocupada) g.__enrich.set(`HIN-${code}`, { eventKey: `HIN-${code}`, payload: { diagnosis: `DIAG-NOMBRE${code}`, dni: `${code}`, sex: uno(['M', 'F']), dietTags: ['x'], isolations: rnd() < .2 ? [{ name: 'Contacto' }] : [], admissionTypeCode: uno(['Q', 'C']) }, updatedAt: iso });
    return { codigo: `${c}`, nombre: label.split(' - ')[1], estado: ocupada ? 'ocupada' : uno(['disponible', 'en preparacion']), ...(ocupada ? { paciente: `NOMBRE${code}`, codigo_paciente: String(code), origen_evento: 'HIN', numero_evento: code, profesional: 'DR' } : {}) };
  }) })) }));
  const oc = camas.filter(c => c.code), nueva = () => uno(camas), T: any[] = [], C: any[] = [], M: any[] = [], K: any[] = [], R: any[] = [];
  for (let i = 0; i < 9; i++) { const o = uno(oc), st = uno(TST), d = st === 'Presolicitud' ? null : nueva(); if (d?.label === o.label) continue;
    T.push({ id_univoco: `T${k}-${i}`, entorno: 'TESTING', paciente: o.nombre, codigo_paciente: rnd() < .9 ? o.code : null, cama_origen: rnd() < .85 ? o.label : nueva().label, cama_destino: d?.label ?? null,
      status: st, workflow: 'INTERNAL', observaciones: `obs ${o.nombre}`, created_at: iso, completed_at: iso, created_by_id: rnd() < .08 ? 7 : 99, intervino_azafata: 'NO' });
    const t = T.at(-1); t.cama_origen_area = rnd() < .9 ? camas.find(c => c.label === t.cama_origen)!.area : null; t.cama_destino_area = d && rnd() < .9 ? d.area : null; }
  oc.forEach((o, i) => {
    if (rnd() < .25) { const st = uno(CST), otra = rnd() < .5 ? nueva() : null, de = rnd() < .8 ? o : nueva(); C.push({ id: `C${k}-${i}`, entorno: 'TESTING', id_univoco: `u${i}`, paciente_codigo: o.code, paciente_nombre: o.nombre, cama_origen: de.label, cama_destino: st === 'EN_DEVOLUCION' ? otra?.label ?? null : null, area: de.area, estado: st, created_at: iso, updated_at: new Date().toISOString() }); }
    if (rnd() < .4) { const de = rnd() < .8 ? o : nueva(); M.push({ id: `M${k}-${i}`, entorno: 'TESTING', cama_label: de.label, area: de.area, paciente_codigo: o.code, paciente_nombre: o.nombre, comida: uno(['ALMUERZO', 'CENA']), tipo: 'MENU', status: uno(['Activo', 'Entregado']), comensal: 'TITULAR', fecha_carga: iso, dia: '2026-12-15' }); }
    if (rnd() < .15) K.push({ id: `K${i}`, entorno: 'TESTING', estado: 'ACTIVA', paciente_codigo: o.code, paciente_nombre: o.nombre, cama_label: o.label, area: o.area, fecha_marca: iso });
    if (rnd() < .2) R.push({ id: `R${i}`, entorno: 'TESTING', estado: 'INICIADA', paciente_codigo: o.code, paciente_nombre: o.nombre, cama_label: o.label, area: o.area, fecha_inicio: iso });
  });
  g.__db = { traslados: T, cirugia_traslados: C, comandas: M, cirugia_marcas: K, limpiezas_rutina: R, cirugia_eventos: [], traslado_eventos: T.map(t => ({ id: 1, traslado_id: t.id_univoco, entorno: 'TESTING', tipo: `Paciente vinculado: ${t.paciente}`, created_at: iso })),
    ayuno_cambios: M.map(m => ({ ...m, habitacion: m.cama_label, fecha_cambio: iso })), dieta_cambios: M.map(m => ({ ...m, habitacion: m.cama_label, fecha_cambio: iso })), limpiezas: M.map(m => ({ ...m, status: 'Inactivo', azafata_nombre: 'A' })), enrich_camas: oc.map(o => ({ entorno: 'TESTING', status: 'Activo', patient_code: o.code, cama: o.label })) };
  return { camas, T, C };
}

// Lo que arma la pantalla (misma secuencia que el hook: mergeBeds con los overlays; makeAreaScope; recorte de CirugiasView)
async function pantalla(u: U, ver: U) {
  const [b, t, c, m, k, r] = await Promise.all(['beds', 'tickets', 'cirugia', 'dietas', 'cirugia-marcas', 'limpiezas-rutina'].map(e => pedir(e, u)));
  const meals = new Map<string, any>();
  for (const x of m.body.meals) { const key = `${x.patientCode}|${x.bedLabel}`, cur = meals.get(key) ?? { patientCode: x.patientCode, label: x.bedLabel, patientName: x.patientName, slots: {} }; cur.slots[x.comida.toLowerCase()] = { titular: { ...x, patientName: undefined }, acompanantes: [] }; meals.set(key, cur); }
  const activos = t.body.tickets.filter((x: any) => !['Consolidado', 'Cancelado'].includes(x.status));
  const beds = mergeBeds(b.body.beds, activos, undefined, meals, buildCirugiaByBed(c.body.cirugias));
  const marcas = new Map(k.body.marcas.map((x: any) => [x.patientCode, x.spItemId]));
  const rut = new Map(r.body.rutinas.map((x: any) => [x.bedLabel, x.spItemId]));
  const mias = new Set(ver.areas), area = new Map(beds.map((x: any) => [x.label, x.area]));
  return {
    camas: beds.filter((x: any) => mias.has(x.area)).map((x: any) => ({ ...x,
      // El nombre dentro del overlay de cirugía no se muestra en el mapa (se usa el de la cama), así que puede venir anónimo
      // cuando PROGAL pasó al paciente a este piso con la operatoria cargada en otro.
      cirugia: x.cirugia && { ...x.cirugia, pacienteNombre: undefined }, cirugiaBloqueante: x.cirugiaBloqueante && { ...x.cirugiaBloqueante, pacienteNombre: undefined },
      marca: marcas.get(x.patientCode), rutina: rut.get(x.label) })),
    // Camas de otros sectores: las usa el selector de destino. Se excluyen las de traslados SIN código de paciente: ahí la
    // app compara nombres y, anonimizados, la cama ajena queda Ocupada (el lado seguro).
    estados: beds.filter((x: any) => mias.has(x.area) || !g.__db.traslados.some((q: any) => !q.codigo_paciente && [q.cama_origen, q.cama_destino].includes(x.label))).map((x: any) => [x.label, x.status, !!x.patientName, x.patientCode, x.sex, x.isolations]),
    traslados: t.body.tickets.filter(makeAreaScope({ id: '7', filterByFloors: true, assignedAreas: ver.areas }, beds)),
    cirugias: c.body.cirugias.filter((x: any) => mias.has(String(area.get(x.camaDestino && x.camaDestino !== x.camaOrigen ? x.camaDestino : x.camaOrigen) ?? x.area))),
    crudo: JSON.stringify([b.body, t.body, c.body, m.body, k.body, r.body]),
  };
}

/** Igualdad con un mensaje legible: solo los campos que difieren. */
function igual(b: any[], a: any[], que: string) {
  assert.equal(b.length, a.length, `cantidad distinta: ${que}`);
  a.forEach((x, i) => { for (const k of new Set([...Object.keys(x), ...Object.keys(b[i])])) {
    assert.deepEqual(b[i][k], x[k], `${que}: "${x.label ?? x.id ?? x[0]}" campo ${k}: limitado=${JSON.stringify(b[i][k])} completo=${JSON.stringify(x[k])}`); } });
}

const P = (n: number) => `Internacion ${n}° Piso HPR`;
const USUARIOS: string[][] = [[P(4)], [P(5), Area.HRA], [P(8), Area.HRA], [Area.HUT, Area.HUC, Area.HRA], [P(4), P(7), Area.HIT]];
const TOTAL = Number(process.argv[2] ?? 400);
let reloj = Date.now(); const real = Date.now; Date.now = () => reloj;
let anonimas = 0;
for (let k = 1; k <= TOTAL; k++) {
  reloj += 3600e3; // vence el cache de 45 s del mapa
  const { camas, T, C } = hospital(k);
  for (const areas of USUARIOS) {
    const lim = { areas, fbf: true }, todo = { areas, fbf: false };
    const a = await pantalla(todo, lim), b = await pantalla(lim, lim);
    const donde = `hospital ${k}, sectores ${areas.join(' + ')}`;
    for (const v of ['camas', 'estados', 'traslados', 'cirugias'] as const) igual(b[v], a[v], `${v} — ${donde}`);
    // Ningún nombre ajeno: los únicos legítimos son los de sus camas y los de traslados / cirugías que tocan su sector.
    const mios = new Set(areas), ok = new Set<string>(); const ar = (l: any) => camas.find(c => c.label === l)?.area;
    for (const c of camas) if (c.nombre && mios.has(c.area)) ok.add(c.nombre);
    const enJuego = [...T.filter(t => t.created_by_id === 7 || mios.has(ar(t.cama_origen)) || mios.has(ar(t.cama_destino))).map(t => [t.paciente, t.cama_origen, t.cama_destino, t.codigo_paciente]),
      ...C.filter(c => mios.has(c.area) || mios.has(ar(c.cama_destino))).map(c => [c.paciente_nombre, c.cama_origen, c.cama_destino, c.paciente_codigo])];
    for (const [n, o, d] of enJuego) { ok.add(n); for (const l of [o, d]) { const x = camas.find(c => c.label === l)?.nombre; if (x) ok.add(x); } }
    for (const m of [...g.__db.comandas, ...g.__db.limpiezas_rutina, ...g.__db.cirugia_marcas]) if (mios.has(m.area)) ok.add(m.paciente_nombre);
    for (const n of new Set(b.crudo.match(/NOMBRE\d+/g) ?? [])) assert(ok.has(n), `se filtró ${n} — ${donde}`);
    anonimas += (b.crudo.match(/(Paciente|Traslado) de otro sector/g) ?? []).length;
  }
}
assert(anonimas > TOTAL * 10, 'la prueba efectivamente anonimiza');

// ── historiales, consultas por paciente y módulos ────────────────────────────
const { camas, T } = hospital(99999); reloj += 3600e3;
const az = { areas: [P(5)], fbf: true }, adm = { areas: [], fbf: false };
const ajena = camas.find(c => c.code && c.area === P(8) && !T.some(t => t.codigo_paciente === c.code || t.cama_origen === c.label || t.cama_destino === c.label))!;
const mia = camas.find(c => c.code && c.area === P(5))!;
const todos = (await pedir('tickets', adm, { all: '1' })).body.tickets.length, suyos = (await pedir('tickets', az, { all: '1' })).body.tickets;
assert(todos === T.length && suyos.length < todos && !JSON.stringify(suyos).includes('otro sector'), 'histórico: recortado, no anonimizado');
for (const e of ['ayuno-cambios', 'dieta-cambios']) assert((await pedir(e, az)).body.cambios.every((c: any) => c.area === P(5)), `${e}: solo su piso`);
assert((await pedir('limpiezas', az, { history: '1' })).body.cleanings.every((c: any) => c.area === P(5)));
assert.equal((await pedir('bed-enrich', az, { patientCode: ajena.code })).code, 403, 'detalle de un paciente de otro piso → 403');
g.__gammaN = 0;
assert.equal((await pedir('bed-enrich', az, { patientCode: mia.code })).code, 200, 'detalle de un paciente propio → ok');
assert.equal(g.__gammaN, 0, 'y sin consultar a PROGAL para validarlo');
assert.equal((await pedir('bed-enrich', adm, { patientCode: ajena.code })).code, 200, 'sin límite de piso → ok');
assert.equal((await pedir('bed-enrich', { areas: [], fbf: true }, { patientCode: ajena.code })).code, 200, 'sin sectores en el ABM → como hasta ahora');
// Recién movido por PROGAL a su piso, con el mapa todavía en cache: se relee y pasa.
reloj += 20_000; const cama = g.__gamma.find((s: any) => s.nombre === P(5)).habitaciones[0].camas[0]; cama.codigo_paciente = ajena.code;
assert.equal((await pedir('bed-enrich', az, { patientCode: ajena.code })).code, 200, 'recién movido a su piso → pasa');
g.__gamma = null; reloj += 3600e3;
assert.equal((await pedir('bed-enrich', az, { patientCode: ajena.code })).code, 200, 'PROGAL caído → pasa');
const catering = { areas: [], fbf: false, mods: ['Mapa de Camas', 'Gestion Comandas'] }, soporte = { areas: [], fbf: false, mods: ['Mapa de Camas'] };
for (const [u, e, q, code] of [[catering, 'tickets', { all: '1' }, 403], [catering, 'tickets', { search: 'x' }, 403], [catering, 'tickets', {}, 200], [catering, 'dietas', { history: '1' }, 200], [soporte, 'dietas', { history: '1' }, 403],
  [soporte, 'ayuno-cambios', {}, 403], [soporte, 'dieta-cambios', {}, 403], [soporte, 'limpiezas', { history: '1' }, 403], [soporte, 'limpiezas-rutina', { report: '1' }, 403], [soporte, 'dietas', {}, 200]] as const)
  assert.equal((await pedir(e, u as any, q)).code, code, `${e} ${JSON.stringify(q)} con ${u.mods}`);
// ETag del mapa: propio de cada alcance, y 304 cuando no cambió.
hospital(5); reloj += 3600e3;
const e1 = await pedir('beds', az), e2 = await pedir('beds', az, {}, { 'if-none-match': e1.h.ETag }), e3 = await pedir('beds', { areas: [P(8)], fbf: true });
assert(e2.code === 304 && e1.h.ETag && e1.h.ETag !== e3.h.ETag, 'ETag por alcance');

Date.now = real; console.log = log;
console.log(`OK — alcance de lectura: ${TOTAL} hospitales × ${USUARIOS.length} usuarios, misma pantalla y sin nombres ajenos`);
process.exit(0);
