// traerTodo / enviarJson (api/paginar.ts) contra un "servidor" que corta en 1.000 filas, como Supabase.
// Correr:  npx tsx scripts/check-paginar.mts
import assert from 'node:assert';
import { gunzipSync } from 'node:zlib';
import { traerTodo, enviarJson } from '../api/paginar';

const tabla = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `f${i}` }));
const servidor = (filas: any[], o: { corte?: number; fallaEn?: number; corrimiento?: boolean } = {}) => {
  let llamadas = 0;
  return { n: () => llamadas, armar: async (d: number, h: number) => { llamadas++;
    if (o.fallaEn != null && d >= o.fallaEn) return { data: null, error: { message: 'x' }, count: null };
    const f = o.corrimiento && llamadas > 1 ? [{ id: 'nueva' }, ...filas] : filas;
    return { data: f.slice(d, Math.min(h + 1, d + (o.corte ?? 1000))), error: null, count: filas.length }; } };
};
for (const n of [0, 1, 999, 1000, 1001, 2196, 8375, 25101]) {
  const s = servidor(tabla(n)); const r = await traerTodo(s.armar);
  assert.deepEqual(r.data.map(x => x.id), tabla(n).map(x => x.id), `${n} filas: todas y en orden`);
  assert.equal(s.n(), Math.max(1, Math.ceil(n / 1000)), `${n} filas: sin llamadas de más`);
}
assert.equal((await traerTodo(servidor(tabla(1700), { corte: 500 }).armar)).data.length, 1700, 'si el servidor corta en menos de 1.000, igual trae todo');
const f = await traerTodo(servidor(tabla(3000), { fallaEn: 2000 }).armar);
assert(f.error && !f.data.length, 'si falla una página: error, no un histórico con huecos');
const c = (await traerTodo(servidor(tabla(2500), { corrimiento: true }).armar)).data.map(x => x.id);
assert.equal(new Set(c).size, c.length, 'una fila nueva durante la lectura no deja repetidas');

const enviar = (cuerpo: any, enc?: string, conSend = true) => { const o: any = { h: {} }; const res: any = { setHeader(k: string, v: string) { o.h[k] = v; }, status() { return res; }, json(b: any) { o.json = b; } };
  if (conSend) res.send = (b: any) => { o.send = b; }; enviarJson({ headers: { 'accept-encoding': enc } }, res, cuerpo); return o; };
const grande = { meals: tabla(20_000) };
const z = enviar(grande, 'gzip, br'); assert(z.h['Content-Encoding'] === 'gzip'); assert.deepEqual(JSON.parse(gunzipSync(z.send).toString()), grande);
assert(enviar(grande, undefined).json && enviar({ meals: [] }, 'gzip').json && enviar(grande, 'gzip', false).json, 'sin gzip / chica / dev-server: JSON común');
console.log('OK — paginar: históricos completos');
