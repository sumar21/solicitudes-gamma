/**
 * Qué datos puede LEER cada cuenta, por módulo y por piso (15/12/2026).
 *
 * La pantalla ya recortaba por sector, pero recibía los datos de todo el hospital y los escondía: con el token
 * de cualquier cuenta se leían por la API. Acá se aplica el mismo tope en el servidor.
 *
 * Las listas VIVAS (mapa, traslados, cirugías, comandas, marcas) no se recortan: se ANONIMIZAN. La app necesita
 * las filas de otros pisos para calcular (camas ya reservadas, habitación compartida, la dieta del paciente que
 * viene en camino), así que la fila viaja sin nada que identifique al paciente. Queda el código de PROGAL, que
 * es la clave con la que se cruzan; por sí solo no dice quién es, y los endpoints que consultan por código
 * validan el alcance (`pacienteEnAlcance`). Los HISTORIALES sí se recortan: no se calcula nada con ellos.
 *
 * Falla ABIERTO (como api/authz.ts y como la pantalla): si no se sabe el rol, los sectores del usuario o el
 * sector de una fila, no se recorta. Esconderle un paciente a quien lo atiende es peor que mostrar uno de más.
 */
import { cuentaEnLista } from './cuenta-activa.js';
import { getRoleByName, type RoleConfig } from './role-cache.js';
import { getSupabaseAdmin } from './supabase-admin.js';
import type { Denegado } from './authz.js';

const ENTORNO = (process.env.ENTORNO ?? 'TESTING').trim();
const CASI_TODAS = 9; // mismo criterio "full access" que tickets.ts / push-utils / cirugia-authz

export const OTRO_SECTOR = 'Paciente de otro sector';
// Distinto del de la cama a propósito: sin código de paciente la app los cruza por nombre, y dos anónimos iguales
// parecerían la misma persona (liberaría una cama ocupada).
const TRASLADO_OTRO_SECTOR = 'Traslado de otro sector';

export interface Alcance {
  userId: string;
  role: RoleConfig | null;      // null = no se pudo resolver → no se recorta por módulo
  areas: ReadonlySet<string> | null; // null = ve todos los pisos
}

export async function alcanceDe(req: any): Promise<Alcance> {
  const userId = String(req?.user?.id ?? '');
  const cuenta = await cuentaEnLista(userId);
  const role = cuenta?.perfil ? await getRoleByName(cuenta.perfil) : null;
  const areas = cuenta?.areas ?? [];
  const limita = !!role?.filterByFloors && areas.length > 0 && areas.length < CASI_TODAS;
  return { userId, role, areas: limita ? new Set(areas) : null };
}

/** Alcanza con tener UNO de los módulos. null = autorizado (o rol no resuelto). */
export function exigirModulo(alc: Alcance, ...modulos: string[]): Denegado | null {
  if (!alc.role || modulos.some(m => alc.role!.modules.includes(m))) return null;
  return { status: 403, error: 'Tu rol no tiene acceso a esta información.' };
}

/** Sector de una cama según su nombre. Las camas no cambian de sector. null = no se reconoce. */
export function areaDeCama(label: unknown): string | null {
  const l = String(label ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const piso = l.match(/^habitacion ([4-8])\d\d\b/);
  if (piso) return `Internacion ${piso[1]}° Piso HPR`;
  if (l.startsWith('internacion transitoria')) return 'Internación Transitoria HPR';
  if (l.startsWith('sala de espera')) return 'Recepción Admision y Altas de Internacion HPR';
  if (l.startsWith('unidad coronaria')) return 'Unidad Coronaria HPR';
  if (l.startsWith('unidad terapia intensiva') || l.startsWith('unidad de terapia intensiva')) return 'Unidad de Terapia Intensiva HPR';
  return null;
}

/** ¿Alguno de estos sectores es del usuario? Sin ningún sector conocido → sí (falla abierto). */
export function enAlcance(alc: Alcance, ...sectores: (string | null | undefined)[]): boolean {
  if (!alc.areas) return true;
  const conocidos = sectores.map(s => String(s ?? '').trim()).filter(Boolean);
  return !conocidos.length || conocidos.some(s => alc.areas!.has(s));
}

type FilaTraslado = { cama_origen?: any; cama_destino?: any; cama_origen_area?: any; cama_destino_area?: any; created_by_id?: any };

/** Un traslado es del usuario si sale de o llega a uno de sus sectores, o si lo creó él. */
export function trasladoEnAlcance(alc: Alcance, r: FilaTraslado): boolean {
  if (!alc.areas) return true;
  if (r.created_by_id != null && String(r.created_by_id) === alc.userId) return true;
  return enAlcance(alc, r.cama_origen_area || areaDeCama(r.cama_origen), r.cama_destino_area || areaDeCama(r.cama_destino));
}

/** Traslado de otro sector: quedan las camas, los estados y las horas; se va lo que identifica o describe al paciente. */
export function anonimizarTraslado<T extends Record<string, any>>(t: T): T {
  return {
    ...t, patientName: TRASLADO_OTRO_SECTOR, observations: undefined, financier: undefined, pacienteDeclarado: undefined,
    eventoInternacion: undefined, rejectionReason: undefined, requisitosCama: undefined, tipoInternacion: undefined,
  };
}

// Lo único que viaja de una cama de otro sector: ubicación, estado y lo que se usa para elegir destino sin romper
// las reglas de convivencia (sexo y aislamientos del vecino).
const CAMPOS_CAMA_AJENA = ['id', 'label', 'area', 'status', 'roomCode', 'bedCode', 'patientCode', 'sex', 'isolations', 'disabledReason'];

export function anonimizarCama(b: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of CAMPOS_CAMA_AJENA) if (b[k] !== undefined) out[k] = b[k];
  if (b.patientName) out.patientName = OTRO_SECTOR;
  return out;
}

/**
 * Mapa de camas para este usuario. Se conservan completas las camas de sus sectores y las que están en juego en un
 * traslado o una cirugía suyos (la dieta y los aislamientos viajan con el paciente desde la cama de origen, aunque sea de otro piso).
 */
export async function camasParaAlcance(alc: Alcance, camas: Record<string, any>[]): Promise<Record<string, any>[]> {
  if (!alc.areas) return camas;
  const supa = getSupabaseAdmin();
  const [tr, cx] = await Promise.all([
    supa.from('traslados').select('cama_origen, cama_destino, cama_origen_area, cama_destino_area, created_by_id, codigo_paciente')
      .eq('entorno', ENTORNO).not('status', 'in', '(Consolidado,Cancelado)').limit(1000),
    supa.from('cirugia_traslados').select('cama_origen, cama_destino, area, paciente_codigo')
      .eq('entorno', ENTORNO).not('estado', 'in', '(TOLERANCIA_EVALUADA,CANCELADO)').limit(500),
  ]);
  if (tr.error || cx.error) {
    console.warn('[alcance] no se pudieron leer traslados / cirugías activas; mapa sin recortar:', tr.error?.message ?? cx.error?.message);
    return camas;
  }
  const enJuego = new Set<string>(), pacientes = new Set<string>();
  const sumar = (r: any, codigo: unknown) => {
    for (const l of [r.cama_origen, r.cama_destino]) if (l) enJuego.add(String(l));
    if (codigo) pacientes.add(String(codigo).trim());
  };
  for (const t of tr.data ?? []) if (trasladoEnAlcance(alc, t)) sumar(t, t.codigo_paciente);
  for (const c of cx.data ?? []) if (enAlcance(alc, c.area, areaDeCama(c.cama_origen), areaDeCama(c.cama_destino))) sumar(c, c.paciente_codigo);
  return camas.map(b => alc.areas!.has(String(b.area)) || enJuego.has(String(b.label)) || (b.patientCode && pacientes.has(String(b.patientCode).trim()))
    ? b : anonimizarCama(b));
}

/**
 * ¿Puede consultar por este paciente? Sí si tuvo un traslado que pasa por sus sectores, o si hoy está internado en
 * uno. Si el mapa de PROGAL no responde → sí. Solo hace consultas para cuentas limitadas por piso.
 */
export async function pacienteEnAlcance(alc: Alcance, patientCode: unknown): Promise<boolean> {
  const code = String(patientCode ?? '').trim();
  if (!alc.areas || !code) return true;
  const supa = getSupabaseAdmin();
  const [tr, en] = await Promise.all([
    supa.from('traslados').select('cama_origen, cama_destino, cama_origen_area, cama_destino_area, created_by_id')
      .eq('entorno', ENTORNO).eq('codigo_paciente', code).order('created_at', { ascending: false }).limit(100),
    // Cama donde lo vio el cron (cada 15 min): resuelve casi todos los casos sin esperar a PROGAL, que es lento.
    supa.from('enrich_camas').select('cama:payload->>cama').eq('entorno', ENTORNO).eq('patient_code', code).eq('status', 'Activo').limit(5),
  ]);
  if (tr.error) return true;
  if ((tr.data ?? []).some((t: any) => trasladoEnAlcance(alc, t))) return true;
  if ((en.data ?? []).some((e: any) => alc.areas!.has(areaDeCama(e.cama) ?? ''))) return true;
  // No está (o lo movieron hace minutos): se confirma con el mapa en vivo.
  // Import diferido: gamma-client exige GAMMA_VM_URL al cargarse, y los endpoints que solo leen Supabase no la usan.
  const { sectoresDelPaciente } = await import('./internados.js');
  const sectores = await sectoresDelPaciente(code, s => s.some(a => alc.areas!.has(a)));
  if (sectores === null) return true;
  const ok = sectores.some(a => alc.areas!.has(a));
  if (!ok) console.warn(`[alcance] user=${alc.userId} consultó un paciente fuera de sus sectores`);
  return ok;
}

/** Igual, para lo que cuelga de un traslado (eventos, observaciones). */
export async function trasladoPorIdEnAlcance(alc: Alcance, ticketId: unknown): Promise<boolean> {
  if (!alc.areas) return true;
  const { data, error } = await getSupabaseAdmin().from('traslados')
    .select('cama_origen, cama_destino, cama_origen_area, cama_destino_area, created_by_id, codigo_paciente')
    .eq('entorno', ENTORNO).eq('id_univoco', String(ticketId ?? '')).limit(1);
  const t = data?.[0];
  if (error || !t) return true;
  return trasladoEnAlcance(alc, t) || pacienteEnAlcance(alc, t.codigo_paciente);
}
