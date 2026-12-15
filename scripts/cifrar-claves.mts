// Cifra en 00.Usuarios las contraseñas de MediFlow que siguen en texto plano. NO cambia la clave de nadie.
//   npx tsx --env-file=.env scripts/cifrar-claves.mts                    → simulacro: cuenta, no escribe
//   npx tsx --env-file=.env scripts/cifrar-claves.mts --id 121 --aplicar → una sola cuenta
//   npx tsx --env-file=.env scripts/cifrar-claves.mts --todas --aplicar  → todas
//   npx tsx --env-file=.env scripts/cifrar-claves.mts --respaldar        → solo el respaldo
//   npx tsx --env-file=.env scripts/cifrar-claves.mts --restaurar [--id 121] --aplicar → VUELVE ATRÁS
//   npx tsx --env-file=.env scripts/cifrar-claves.mts --ver --id 121     → muestra UNA clave del respaldo en la terminal
//
// RESPALDO: antes de escribir guarda las claves en .rollback-claves/ (ignorado por git), cifradas con JWT_SECRET del
// .env: sin ese mismo secreto no se pueden recuperar. Borrarlo cuando el cambio esté asentado.
// RESTAURAR: apagar antes PASSWORD_HASH (si no, se vuelven a cifrar al loguearse). Solo repone una cuenta si lo guardado
// es el hash de la clave respaldada: si la cambiaron después desde el ABM, esa no se toca.
// Antes de cifrar: todos los entornos que usan la lista con api/password.ts desplegado. Idempotente.
// Solo toca Aplicacion_U = 'Traslados' (la lista es compartida). No imprime claves ni nombres.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { graphFetchRetry } from '../api/graph';
import { esHash, hashPassword, verificarPassword } from '../api/password';

const args = process.argv.slice(2), aplicar = args.includes('--aplicar'), todas = args.includes('--todas');
const id = args.includes('--id') ? args[args.indexOf('--id') + 1] : '';
const BASE = `/sites/${process.env.SHAREPOINT_SITE_ID}/lists/e623ad06-ff62-441f-b67d-666224af5805/items`;
const restaurar = args.includes('--restaurar');
if (aplicar && !restaurar && !todas && !/^\d+$/.test(id)) { console.error('Falta --id <n> o --todas.'); process.exit(1); }

const DIR = resolve('.rollback-claves');
const llave = (sal: Buffer) => {
  if (!process.env.JWT_SECRET) throw new Error('Falta JWT_SECRET en el .env: no se puede cifrar/leer el respaldo.');
  return scryptSync(process.env.JWT_SECRET, sal, 32);
};
function leerRespaldo(archivo: string): Record<string, string> {
  const j = JSON.parse(readFileSync(resolve(DIR, archivo), 'utf8')), b = (x: string) => Buffer.from(x, 'base64');
  const c = createDecipheriv('aes-256-gcm', llave(b(j.sal)), b(j.iv)); c.setAuthTag(b(j.tag));
  return JSON.parse(Buffer.concat([c.update(b(j.datos)), c.final()]).toString('utf8'));
}
/** Guarda { id: clave } cifrado y lo relee: si no se puede abrir igual a lo que se guardó, no se sigue. */
function respaldar(claves: Record<string, string>): string {
  const sal = randomBytes(16), iv = randomBytes(12), c = createCipheriv('aes-256-gcm', llave(sal), iv);
  const datos = Buffer.concat([c.update(JSON.stringify(claves), 'utf8'), c.final()]);
  const archivo = `claves-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(resolve(DIR, archivo), JSON.stringify({ cuentas: Object.keys(claves).length, sal: sal.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), datos: datos.toString('base64') }), { mode: 0o600, flag: 'wx' });
  if (JSON.stringify(leerRespaldo(archivo)) !== JSON.stringify(claves)) throw new Error('el respaldo no se pudo releer');
  return archivo;
}
/** Todos los respaldos juntos (gana el más viejo: es la clave anterior a cualquier cifrado). */
const todosLosRespaldos = (): Record<string, string> =>
  readdirSync(DIR).filter(f => f.startsWith('claves-')).sort().reverse().reduce((a, f) => ({ ...a, ...leerRespaldo(f) }), {} as Record<string, string>);

const clave = async (n: string): Promise<string> => {
  const r = await graphFetchRetry(`${BASE}/${n}?$expand=fields($select=Password_Usr)`);
  if (!r.ok) throw new Error(`lectura HTTP ${r.status}`);
  return String(((await r.json()) as any).fields?.Password_Usr ?? '');
};

if (restaurar) {
  let repuestas = 0, sinCambios = 0, ajenas = 0;
  for (const [n, original] of Object.entries(todosLosRespaldos())) {
    if (id && n !== id) continue;
    const actual = await clave(n);
    if (actual === original) { sinCambios++; continue; }
    if (!esHash(actual) || !verificarPassword(actual, original)) { ajenas++; continue; }
    if (aplicar) {
      const w = await graphFetchRetry(`${BASE}/${n}/fields`, { method: 'PATCH', body: JSON.stringify({ Password_Usr: original }) });
      if (!w.ok || await clave(n) !== original) { console.error(`Cuenta ${n}: no se pudo reponer (HTTP ${w.status}). Se detiene.`); process.exit(1); }
    }
    repuestas++;
  }
  console.log(`${aplicar ? 'Repuestas' : 'Simulacro, se repondrían'}: ${repuestas} · ya estaban sin cifrar: ${sinCambios} · cambiadas después (no se tocan): ${ajenas}`);
  process.exit(0);
}

if (args.includes('--ver')) {
  if (!/^\d+$/.test(id)) { console.error('Falta --id <n>.'); process.exit(1); }
  const original = todosLosRespaldos()[id];
  if (!original) { console.log(`La cuenta ${id} no está en el respaldo.`); process.exit(1); }
  const actual = await clave(id);
  const vigente = actual === original || verificarPassword(actual, original);
  console.log(`Cuenta ${id}: ${original}${vigente ? '' : '   (ya NO es la vigente: la cambiaron después)'}`);
  process.exit(0);
}

const r = await graphFetchRetry(`${BASE}?$expand=fields($select=Aplicacion_U,Status_U,Password_Usr)&$top=999`);
if (!r.ok) throw new Error(`lista HTTP ${r.status}`);
const d = (await r.json()) as any;
if (d['@odata.nextLink']) throw new Error('La lista tiene más de una página: no se procesa a medias.');
const propias = d.value.filter((x: any) => String(x.fields?.Aplicacion_U ?? '').trim() === 'Traslados');
const plano = propias.filter((x: any) => x.fields?.Password_Usr && !esHash(String(x.fields.Password_Usr)) && (!id || String(x.id) === id));
console.log(`Cuentas de MediFlow: ${propias.length} (activas e inactivas) · a cifrar: ${plano.length} · ya cifradas: ${propias.filter((x: any) => esHash(String(x.fields?.Password_Usr ?? ''))).length}`);
if (aplicar || args.includes('--respaldar')) {
  // Siempre TODAS las que siguen en texto plano, aunque se cifre una sola.
  const claves = Object.fromEntries(propias.filter((x: any) => x.fields?.Password_Usr && !esHash(String(x.fields.Password_Usr))).map((x: any) => [String(x.id), String(x.fields.Password_Usr)]));
  if (Object.keys(claves).length) console.log(`Respaldo de ${Object.keys(claves).length} cuentas: .rollback-claves/${respaldar(claves)}`);
}
if (!aplicar) { console.log('Simulacro: no se escribió nada.'); process.exit(0); }

let ok = 0; const mal: string[] = [];
for (const x of plano) {
  const n = String(x.id);
  try {
    const original = await clave(n); // relee: pudo cambiar desde el ABM mientras corre
    if (!original || esHash(original)) continue;
    const hash = hashPassword(original);
    if (!verificarPassword(hash, original)) throw new Error('el hash no verifica');
    const w = await graphFetchRetry(`${BASE}/${n}/fields`, { method: 'PATCH', body: JSON.stringify({ Password_Usr: hash }) });
    if (!w.ok) throw new Error(`escritura HTTP ${w.status}`);
    // Se comprueba lo GUARDADO contra la clave original; si no entra, se repone y se corta todo.
    if (!verificarPassword(await clave(n), original)) {
      await graphFetchRetry(`${BASE}/${n}/fields`, { method: 'PATCH', body: JSON.stringify({ Password_Usr: original }) });
      console.error(`Cuenta ${n}: lo guardado no verifica. Se repuso la clave original y se detuvo el proceso.`); process.exit(1);
    }
    ok++;
  } catch (e: any) { mal.push(`${n} (${e?.message ?? e})`); if (mal.length >= 3) { console.error('3 fallas: se detiene.'); break; } }
}
console.log(`Cifradas y verificadas: ${ok} de ${plano.length}`, mal.length ? `· con error: ${mal.join(', ')}` : '');
process.exit(mal.length ? 1 : 0);
