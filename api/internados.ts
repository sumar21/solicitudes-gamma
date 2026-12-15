/**
 * ¿Este código de paciente es de alguien INTERNADO hoy? (15/12/2026, auditoría de seguridad)
 *
 * Lo usa /api/bed-enrich: sin esto, cualquier cuenta podía pedir DNI / edad / diagnóstico de un código
 * cualquiera (probando números), fuera de las camas del mapa.
 *
 * Dos fuentes, de la más barata a la más cara:
 *   1. public.enrich_camas (Supabase): una fila ACTIVA por internado, la refresca el cron cada 15 min.
 *   2. El mapa de camas ocupadas de Gamma (en vivo): cubre al paciente recién ingresado que el cron todavía
 *      no procesó — justo el caso en que el detalle de la cama más necesita a /api/bed-enrich.
 *
 * Devuelve `false` SOLO con evidencia: las dos fuentes respondieron y el código no está en ninguna.
 * Si alguna no se pudo consultar → `null` (no se sabe) y el caller deja pasar: un hipo de Gamma o de
 * Supabase no puede dejar el detalle de una cama sin datos.
 */
import { getSupabaseAdmin } from './supabase-admin.js';
import { GAMMA_BASE, getToken, fetchWithTimeout, type GammaSector } from './gamma-client.js';

const ENTORNO = (process.env.ENTORNO ?? 'TESTING').trim();
const TTL_MS = 60_000;
const GAMMA_TIMEOUT_MS = 8_000;   // techo propio: la VM de Gamma a veces se cuelga
const REINTENTO_FALLO_MS = 30_000; // tras un fallo no se vuelve a esperar a Gamma por este rato

let enrichCache: { codigos: Set<string>; exp: number } | null = null;
let gammaCache: { codigos: Map<string, string[]>; exp: number } | null = null; // código → sectores donde figura
const EDAD_MIN_RELECTURA_MS = 10_000;
let gammaFalloHasta = 0;

const norm = (c: unknown) => String(c ?? '').trim();

async function codigosEnrich(): Promise<Set<string> | null> {
  const now = Date.now();
  if (enrichCache && enrichCache.exp > now) return enrichCache.codigos;
  try {
    const { data, error } = await getSupabaseAdmin().from('enrich_camas')
      .select('patient_code').eq('entorno', ENTORNO).eq('status', 'Activo').limit(2000);
    if (error) { console.error('[internados] enrich:', error.message); return null; }
    const codigos = new Set((data ?? []).map((r: any) => norm(r.patient_code)).filter(Boolean));
    enrichCache = { codigos, exp: now + TTL_MS };
    return codigos;
  } catch (e: any) {
    console.error('[internados] enrich ex:', e?.message ?? e);
    return null;
  }
}

async function codigosGamma(fresco = false): Promise<Map<string, string[]> | null> {
  const now = Date.now();
  if (gammaCache && gammaCache.exp > now && !(fresco && now - (gammaCache.exp - TTL_MS) > EDAD_MIN_RELECTURA_MS)) return gammaCache.codigos;
  if (gammaFalloHasta > now) return null;
  try {
    const token = await getToken('obtenermapacamasocupadas');
    const r = await fetchWithTimeout(`${GAMMA_BASE}/oauth_resource/obtenermapacamasocupadas`,
      { headers: { Authorization: `Bearer ${token}` } }, GAMMA_TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const parsed = JSON.parse(await r.text()) as GammaSector[];
    if (!Array.isArray(parsed)) throw new Error('respuesta inesperada');
    const codigos = new Map<string, string[]>();
    for (const sector of parsed) for (const hab of sector.habitaciones ?? []) for (const cama of hab.camas ?? []) {
      const c = norm((cama as any).codigo_paciente);
      if (c) codigos.set(c, [...(codigos.get(c) ?? []), String(sector.nombre ?? '')]);
    }
    // Un mapa sin NINGÚN paciente no es un dato creíble (hospital vacío): se trata como fallo.
    if (codigos.size === 0) throw new Error('mapa sin pacientes');
    gammaCache = { codigos, exp: now + TTL_MS };
    return codigos;
  } catch (e: any) {
    console.warn('[internados] mapa de Gamma no disponible:', e?.message ?? e);
    gammaFalloHasta = now + REINTENTO_FALLO_MS;
    return null;
  }
}

/**
 * Sectores donde PROGAL ubica HOY al paciente. [] = no figura; null = no se pudo consultar.
 * El mapa se cachea 60 s: si con ese dato `sirve` da false, se relee una vez antes de contestar, porque al paciente
 * pudieron moverlo recién y el dispositivo ya lo muestra en la cama nueva.
 */
export async function sectoresDelPaciente(patientCode: string, sirve: (sectores: string[]) => boolean): Promise<string[] | null> {
  const code = norm(patientCode);
  let mapa = await codigosGamma();
  if (mapa && !sirve(mapa.get(code) ?? [])) mapa = await codigosGamma(true);
  return mapa ? mapa.get(code) ?? [] : null;
}

export async function esPacienteInternado(patientCode: string): Promise<boolean | null> {
  const code = norm(patientCode);
  if (!code) return null;
  const enrich = await codigosEnrich();
  if (enrich?.has(code)) return true;
  const gamma = await codigosGamma();
  if (gamma?.has(code)) return true;
  return enrich && gamma ? false : null;
}
