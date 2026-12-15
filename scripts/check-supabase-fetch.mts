// Self-check del tiempo máximo de api/supabase-admin.ts con el cliente REAL de Supabase contra un servidor
// local que se cuelga a pedido: una lectura colgada se recupera sola, una escritura no se repite nunca.
// Correr:  npx tsx scripts/check-supabase-fetch.mts
import assert from 'node:assert';
import { createServer } from 'node:http';

let colgar = 0, cortar = 0;
const pedidos: string[] = [];
const n = () => pedidos.length; // función: evita que TS fije el largo tras cada assert
const server = createServer((req, res) => {
  pedidos.push(String(req.method));
  if (colgar > 0) { colgar--; return; } // acepta la conexión y no contesta nunca
  if (cortar > 0) { cortar--; req.socket.destroy(); return; }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify([{ id: 1 }]));
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
process.env.SUPABASE_URL = `http://127.0.0.1:${(server.address() as any).port}`;
process.env.SUPABASE_SECRET_KEY = 'x';
console.warn = () => {};

const { TECHOS } = await import('../api/supabase-fetch');
assert(TECHOS.lecturaMs > 8_000 && TECHOS.escrituraMs > 8_000, 'los techos quedan por encima del corte de la base (8 s)');
assert(TECHOS.lecturaMs * 2 < 30_000, 'dos lecturas colgadas entran en el maxDuration más corto (limpiezas, 30 s)');
TECHOS.lecturaMs = 300; TECHOS.escrituraMs = 400;
const { getSupabaseAdmin } = await import('../api/supabase-admin');
const supa = getSupabaseAdmin();
const medir = async <T,>(f: () => PromiseLike<T>) => { pedidos.length = 0; const t = performance.now(); const r = await f(); return { r, ms: performance.now() - t }; };

let x: any = await medir(() => supa.from('traslados').select('*'));
assert(x.r.data?.length === 1 && n() === 1, 'sin problemas: un solo pedido');

colgar = 1;
x = await medir(() => supa.from('traslados').select('*'));
assert(x.r.data?.length === 1 && !x.r.error, 'lectura colgada una vez: se recupera y devuelve los datos');
assert(n() === 2 && x.ms < 1_000, 'con un solo reintento');

colgar = 99;
x = await medir(() => supa.from('traslados').select('*'));
assert(x.r.error && !x.r.data, 'lectura colgada siempre: error, no datos vacíos');
assert(n() === 2 && x.ms < 1_500, `se rinde tras 2 intentos, sin sumar los de la librería (${pedidos.length}, ${Math.round(x.ms)} ms)`);

for (const [op, f] of [
  ['insert', () => supa.from('traslados').insert({ a: 1 })],
  ['update', () => supa.from('traslados').update({ a: 1 }).eq('id', 1)],
  ['delete', () => supa.from('traslados').delete().eq('id', 1)],
] as const) {
  colgar = 99;
  x = await medir<any>(f as any);
  assert(x.r.error && n() === 1, `${op} colgado: error y UN solo pedido (no se repite)`);
}
colgar = 0;
cortar = 1;
x = await medir(() => supa.from('traslados').select('*'));
assert(x.r.data?.length === 1, 'conexión cortada: sigue el reintento propio de la librería');

const ctrl = new AbortController(); colgar = 99; setTimeout(() => ctrl.abort(), 50);
x = await medir(() => supa.from('traslados').select('*').abortSignal(ctrl.signal));
assert(x.r.error && n() === 1 && x.ms < 280, 'si cancela el que llamó, no se reintenta');

server.closeAllConnections(); server.close();
console.log('OK — supabase: lecturas con techo y un reintento, escrituras sin repetir');
process.exit(0);
