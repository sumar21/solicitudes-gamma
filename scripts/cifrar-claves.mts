// Cifra en 00.Usuarios las contraseñas de MediFlow que siguen en texto plano. NO cambia la clave de nadie.
//   npx tsx --env-file=.env scripts/cifrar-claves.mts                    → simulacro: cuenta, no escribe
//   npx tsx --env-file=.env scripts/cifrar-claves.mts --id 121 --aplicar → una sola cuenta
//   npx tsx --env-file=.env scripts/cifrar-claves.mts --todas --aplicar  → todas
// NO TIENE VUELTA ATRÁS: después, una clave olvidada se reemplaza desde el ABM, no se puede mirar. Antes: todos los
// entornos que usan la lista con api/password.ts desplegado. Idempotente: se puede cortar y volver a correr.
// Solo toca Aplicacion_U = 'Traslados' (la lista es compartida). No imprime claves ni nombres.
import { graphFetchRetry } from '../api/graph';
import { esHash, hashPassword, verificarPassword } from '../api/password';

const args = process.argv.slice(2), aplicar = args.includes('--aplicar'), todas = args.includes('--todas');
const id = args.includes('--id') ? args[args.indexOf('--id') + 1] : '';
const BASE = `/sites/${process.env.SHAREPOINT_SITE_ID}/lists/e623ad06-ff62-441f-b67d-666224af5805/items`;
if (aplicar && !todas && !/^\d+$/.test(id)) { console.error('Falta --id <n> o --todas.'); process.exit(1); }

const clave = async (n: string): Promise<string> => {
  const r = await graphFetchRetry(`${BASE}/${n}?$expand=fields($select=Password_Usr)`);
  if (!r.ok) throw new Error(`lectura HTTP ${r.status}`);
  return String(((await r.json()) as any).fields?.Password_Usr ?? '');
};

const r = await graphFetchRetry(`${BASE}?$expand=fields($select=Aplicacion_U,Status_U,Password_Usr)&$top=999`);
if (!r.ok) throw new Error(`lista HTTP ${r.status}`);
const d = (await r.json()) as any;
if (d['@odata.nextLink']) throw new Error('La lista tiene más de una página: no se procesa a medias.');
const propias = d.value.filter((x: any) => String(x.fields?.Aplicacion_U ?? '').trim() === 'Traslados');
const plano = propias.filter((x: any) => x.fields?.Password_Usr && !esHash(String(x.fields.Password_Usr)) && (!id || String(x.id) === id));
console.log(`Cuentas de MediFlow: ${propias.length} (activas e inactivas) · a cifrar: ${plano.length} · ya cifradas: ${propias.filter((x: any) => esHash(String(x.fields?.Password_Usr ?? ''))).length}`);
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
