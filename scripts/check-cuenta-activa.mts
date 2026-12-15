// Self-check de api/jwt.ts + api/cuenta-activa.ts (reales; solo Graph es un fetch falso): un token de una
// cuenta dada de baja deja de servir, y NADIE activo se queda afuera aunque SharePoint falle.
// Correr:  npx tsx scripts/check-cuenta-activa.mts
import assert from 'node:assert';

process.env.SHAREPOINT_SITE_ID = 'site';
process.env.JWT_SECRET = 'secreto-de-prueba';
console.warn = () => {};

type Fila = { Aplicacion_U?: string; Status_U?: string };
let filas: Record<string, Fila> = {};
let caido = false, colgado = false, llamadas = 0;
let ahora = Date.now();
Date.now = () => ahora;
globalThis.fetch = (async (u: any) => {
  const url = String(u);
  if (url.includes('login.microsoftonline')) return new Response(JSON.stringify({ access_token: 't', expires_in: 86400 }));
  llamadas++;
  if (colgado) return new Promise(() => {});
  if (caido) return new Response('throttled', { status: 503 });
  const uno = url.match(/items\/(\d+)\?/);
  if (uno) return filas[uno[1]] ? new Response(JSON.stringify({ id: uno[1], fields: filas[uno[1]] })) : new Response('', { status: 404 });
  const value = Object.entries(filas).filter(([, f]) => f.Aplicacion_U === 'Traslados' && f.Status_U === 'Activo').map(([id, fields]) => ({ id, fields }));
  return new Response(JSON.stringify({ value }));
}) as typeof fetch;

const OK: Fila = { Aplicacion_U: 'Traslados', Status_U: 'Activo' };
const cargar = async () => (await import(`../api/jwt.ts?x=${Math.random()}`)) as typeof import('../api/jwt');
process.env.JWT_SECRET = 'secreto-de-prueba\n'; // con un salto de línea de más, como puede venir de una env
const { requireAuth, signToken } = await cargar();
const { olvidarCuenta } = await import('../api/cuenta-activa');
const pedir = async (id: string) => {
  const token = await signToken({ id, name: 'n', role: 'r', sede: 'HPR', email: '' } as any);
  let code = 200;
  const res: any = { status(c: number) { code = c; return res; }, json() { return res; } };
  await requireAuth(async (_q, r) => r.status(200).json({}))({ headers: { authorization: `Bearer ${token}` } }, res);
  return code;
};

// SharePoint caído desde el arranque: no se rechaza a nadie.
caido = true;
assert.equal(await pedir('1'), 200, 'SharePoint caído → pasa');
caido = false; ahora += 31_000;

filas = { '1': OK, '2': OK, '17': { Status_U: 'Activo' }, '9': { Aplicacion_U: 'Traslados', Status_U: 'Inactivo' } };
assert.equal(await pedir('1'), 200, 'activa → pasa');
const antes = llamadas;
for (let i = 0; i < 20; i++) assert.equal(await pedir(i % 2 ? '1' : '2'), 200);
assert.equal(llamadas, antes, 'las activas no generan más llamadas a SharePoint');
assert.equal(await pedir('17'), 401, 'cuenta de otra aplicación → 401');
assert.equal(await pedir('9'), 401, 'dada de baja → 401');
assert.equal(await pedir('404'), 401, 'fila inexistente → 401');
const trasRechazo = llamadas;
await pedir('9');
assert.equal(llamadas, trasRechazo, 'un rechazo reciente no vuelve a consultar');

filas['50'] = OK;
assert.equal(await pedir('50'), 200, 'usuario recién creado entra sin esperar a la lista');
filas['9'] = OK; ahora += 61_000;
assert.equal(await pedir('9'), 200, 'reactivado → vuelve a entrar');

// Baja con la lista ya cacheada: rige al vencer (5 min) o al instante en la instancia del ABM.
filas['2'] = { ...OK, Status_U: 'Inactivo' };
assert.equal(await pedir('2'), 200, 'dentro de los 5 min todavía pasa');
ahora += 5 * 60_000 + 1;
assert.equal(await pedir('1'), 200, 'lista vencida: el activo pasa sin esperar');
await new Promise(r => setTimeout(r, 20)); // la lista se renueva por detrás
assert.equal(await pedir('2'), 401, 'con la lista renovada, la baja rige');
filas['1'] = { ...OK, Status_U: 'Inactivo' }; olvidarCuenta('1');
assert.equal(await pedir('1'), 401, 'baja desde el ABM: rige al instante en esa instancia');
filas['1'] = OK; ahora += 61_000;

// Se cae con la lista vencida: siguen entrando todos los activos (y los que no están en la lista, también).
caido = true; ahora += 10 * 60_000;
for (const id of ['1', '50', '9', '77']) assert.equal(await pedir(id), 200, `SharePoint caído: ${id} pasa`);

// Microsoft COLGADO (no contesta nunca): nadie queda esperando más que el techo, y pasan todos.
caido = false; colgado = true; ahora += 20 * 60_000;
const t0 = performance.now();
assert.deepEqual(await Promise.all(['1', '50', '88'].map(pedir)), [200, 200, 200], 'Graph colgado → pasan todos');
assert(performance.now() - t0 < 9_000, 'y no esperan más que el techo');
const t1 = performance.now();
assert.equal(await pedir('88'), 200);
assert(performance.now() - t1 < 200, 'los siguientes ni siquiera esperan');

// Token adulterado: 401 como siempre.
let code = 0;
const res: any = { status(c: number) { code = c; return res; }, json() { return res; } };
await requireAuth(async () => { code = 200; })({ headers: { authorization: 'Bearer a.b.c' } }, res);
assert.equal(code, 401);

const { jwtVerify } = await import('jose');
await jwtVerify(await signToken({ id: '1' } as any), new TextEncoder().encode('secreto-de-prueba\n')); // se firma con el valor tal cual

console.log('OK — cuenta activa: bajas afuera, activos siempre adentro');
