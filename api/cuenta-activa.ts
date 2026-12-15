/**
 * ¿La cuenta del token sigue siendo una cuenta ACTIVA de MediFlow? (15/12/2026, auditoría de seguridad)
 *
 * El token dura ~10 años a pedido del hospital, y hasta acá dar de baja a un usuario solo le impedía volver
 * a loguearse: la sesión que ya tenía seguía leyendo datos de pacientes. `requireAuth` llama a esto en cada
 * request. No acorta el token ni desloguea a nadie que siga activo.
 *
 * Solo rechaza con EVIDENCIA: se leyó la fila de ESE usuario y está inactiva, es de otra aplicación o no
 * existe. Si SharePoint no responde, se deja pasar (un hipo de Graph no puede desloguear al hospital).
 *
 * Costo: UNA lectura de la lista (~120 filas) cada 5 min por instancia, compartida por todos los usuarios.
 * El que está en la lista pasa sin más llamadas. El que no está (recién creado, reactivado o dado de baja) se
 * confirma leyendo su fila, así un alta nueva no espera a que se renueve la lista.
 */
import { graphFetch, conTecho } from './graph.js';
import { decodeFloors } from './pisos.js';

const SITE_ID = process.env.SHAREPOINT_SITE_ID ?? '';
const LIST_ID = 'e623ad06-ff62-441f-b67d-666224af5805'; // 00.Usuarios
const TTL_MS = 5 * 60_000;
const TTL_RECHAZO_MS = 60_000;
const REINTENTO_FALLO_MS = 30_000;
const TIMEOUT_MS = 4_000;

export interface CuentaActiva { perfil: string; areas: string[] }
const aCuenta = (f: Record<string, unknown> | undefined): CuentaActiva =>
  ({ perfil: String(f?.Perfil_U ?? ''), areas: decodeFloors(String(f?.PisosAzafata_u ?? '')) });
const CAMPOS = 'fields($select=Aplicacion_U,Status_U,Perfil_U,PisosAzafata_u)';

let activas: { ids: Map<string, CuentaActiva>; exp: number } | null = null;
let enVuelo: Promise<void> | null = null;
let falloHasta = 0;
const rechazadas = new Map<string, number>(); // id → hasta cuándo vale el rechazo sin volver a consultar

const esActiva = (f: Record<string, unknown> | undefined): boolean =>
  String(f?.Status_U ?? '').trim() === 'Activo' && String(f?.Aplicacion_U ?? '').trim() === 'Traslados';

/** Lectura con techo total (token incluido). `json` es null si la respuesta no fue ok. */
function leer(path: string): Promise<{ ok: boolean; status: number; json: any }> {
  return conTecho((async () => {
    const r = await graphFetch(path, { headers: { Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly' } });
    return { ok: r.ok, status: r.status, json: r.ok ? await r.json() : null };
  })(), TIMEOUT_MS);
}

async function refrescar(): Promise<void> {
  try {
    const filtro = encodeURIComponent("fields/Aplicacion_U eq 'Traslados' and fields/Status_U eq 'Activo'");
    const r = await leer(`/sites/${SITE_ID}/lists/${LIST_ID}/items?$expand=${CAMPOS}&$top=999&$filter=${filtro}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = r.json as { value?: { id: string; fields?: Record<string, unknown> }[] };
    const ids = new Map((data.value ?? []).filter(x => esActiva(x.fields)).map(x => [String(x.id), aCuenta(x.fields)] as const));
    if (!ids.size) throw new Error('lista vacía');
    activas = { ids, exp: Date.now() + TTL_MS };
  } catch (e: any) {
    falloHasta = Date.now() + REINTENTO_FALLO_MS; // se sigue con la lista anterior, si hay
    console.warn('[cuenta-activa] no se pudo leer la lista de usuarios:', e?.message ?? e);
  }
}

/** false = la cuenta está dada de baja, es de otra aplicación o ya no existe. true = activa, o no se pudo saber. */
export async function cuentaHabilitada(userId: unknown): Promise<boolean> {
  const id = String(userId ?? '').trim();
  if (!SITE_ID || !/^\d{1,12}$/.test(id)) return true;
  const now = Date.now();
  if ((rechazadas.get(id) ?? 0) > now) return false;

  if ((!activas || activas.exp <= now) && falloHasta <= now) {
    enVuelo ??= refrescar().finally(() => { enVuelo = null; });
    // Se espera (~350 ms, una vez cada 5 min por instancia). No se puede renovar "por detrás": Vercel congela la
    // función apenas responde y la lectura quedaba a medias (visto en producción el 15/12/2026).
    await enVuelo;
  }
  if (activas?.ids.has(id)) return true;
  if (falloHasta > Date.now()) return true; // SharePoint no está respondiendo: no se insiste ni se rechaza

  try {
    const r = await leer(`/sites/${SITE_ID}/lists/${LIST_ID}/items/${id}?$expand=${CAMPOS}`);
    if (r.ok) {
      const item = r.json as { fields?: Record<string, unknown> };
      if (!item.fields) return true; // respuesta sin datos: no es evidencia
      if (esActiva(item.fields)) { activas?.ids.set(id, aCuenta(item.fields)); rechazadas.delete(id); return true; }
    } else if (r.status !== 404) {
      return true;
    }
    rechazadas.set(id, Date.now() + TTL_RECHAZO_MS);
    console.warn(`[cuenta-activa] token rechazado: user=${id} no es una cuenta activa de MediFlow`);
    return false;
  } catch (e: any) {
    falloHasta = Date.now() + REINTENTO_FALLO_MS;
    console.warn('[cuenta-activa] no se pudo verificar la cuenta:', e?.message ?? e);
    return true;
  }
}

/** Rol y sectores de la cuenta según la última lista leída (la renueva `cuentaHabilitada`, que corre en cada
 *  request). null = no está en la lista (SharePoint caído al arrancar): el que llama no recorta. */
export async function cuentaEnLista(userId: unknown): Promise<CuentaActiva | null> {
  const id = String(userId ?? '').trim();
  if (!activas?.ids.has(id)) await cuentaHabilitada(id);
  return activas?.ids.get(id) ?? null;
}

/** Tras editar / dar de baja a un usuario en el ABM (solo esta instancia; las demás, en ≤ 5 min). */
export function olvidarCuenta(userId: unknown): void {
  const id = String(userId ?? '').trim();
  activas?.ids.delete(id);
  rechazadas.delete(id);
}
