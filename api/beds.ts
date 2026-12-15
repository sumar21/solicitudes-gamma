/**
 * GET /api/beds — bed map from Gamma (mapa en vivo) + enrich leído de SP (cache).
 *
 * Endpoints Gamma usados (en vivo, rápido):
 *   - obtenermapacamas / obtenermapacamasocupadas: base del mapa + estado de cama.
 *
 * El enrich (diagnóstico, dieta, ayunos, plan, fechas, DNI/edad/sexo) NO se fetcha
 * acá: lo precomputa el cron `cron-enrich-beds` cada 15min en la lista SP 12.EnrichCamas.
 * Este endpoint lo lee de SP (1 query) y lo mergea. Así el request nunca hace las N
 * llamadas de evento que timeouteaban a >60s.
 *
 * Server-side cache: 45s TTL para la respuesta completa. ETag para 304.
 *
 * ETag (arreglado el 13/11/2026): iba sin comillas y solo se comparaba en el hit del cache de 45s, así
 * que el 304 no salía NUNCA (0 de ~66K pedidos por día; el mapa entero viajaba en cada poll). Ahora va
 * entre comillas como pide HTTP (igual que /api/tickets), es el hash de la respuesta completa (un 304
 * solo si el mapa es idéntico byte a byte) y se compara también después de recalcular.
 */

import { createHash } from 'node:crypto';
import { requireAuth } from './jwt.js';
import { alcanceDe, camasParaAlcance } from './alcance.js';
import {
  getToken, GAMMA_BASE, simpleHash, fetchWithTimeout, GAMMA_TIMEOUT_MS,
  GammaBed, GammaSector,
} from './gamma-client.js';
import { graphFetch } from './graph.js';
import type { EnrichResult } from './enrich-core.js';
import { enrichReadsFromSupabase, readEnrichSupabase } from './enrich-store.js';
import { sectoresFaltantes } from './beds-sectores.js';

const SITE_ID = process.env.SHAREPOINT_SITE_ID ?? '';
const ENRICH_LIST_ID = '443c4ff0-bc98-43ef-a49c-7fd91cc63734'; // 12.EnrichCamas
const ENTORNO = (process.env.ENTORNO ?? 'TESTING').trim();

// ── BedStatus string values (mirrors types.ts enum) ──────────────────────────
const STATUS = {
  AVAILABLE: 'Disponible',
  OCCUPIED: 'Ocupada',
  PREPARATION: 'En preparación',
  DISABLED: 'Inhabilitada',
} as const;

// "inactiva": cama que el negocio ya NO usa (no se puede borrar en PROGAL) → se OCULTA
// del mapa por completo (ver transformBeds). OJO: distinta de "inhabilitada", que es un
// estado temporal fuera de servicio y SÍ se muestra (con su motivo en el tooltip).
function isInactiveEstado(estado: string | undefined): boolean {
  if (!estado) return false;
  const e = estado.toLowerCase();
  return e.includes('inact') && !e.includes('inhab');
}

function mapEstado(estado: string | undefined): string {
  if (!estado) return STATUS.AVAILABLE;
  const e = estado.toLowerCase();
  if (e.includes('ocup')) return STATUS.OCCUPIED;
  if (e.includes('prep')) return STATUS.PREPARATION;
  if (e.includes('inhab')) return STATUS.DISABLED;
  return STATUS.OCCUPIED;
}

// ── Transform Gamma data → app Bed[] ────────────────────────────────────────
function transformBeds(mapData: GammaSector[], occupiedData: GammaSector[]) {
  const occLookup = new Map<string, GammaBed>();
  for (const sector of occupiedData) {
    for (const room of sector.habitaciones ?? []) {
      for (const bed of room.camas ?? []) {
        occLookup.set(`${sector.codigo}-${room.codigo}-${bed.codigo}`, bed);
      }
    }
  }

  const beds = [];
  let id = 1;

  for (const sector of mapData) {
    for (const room of sector.habitaciones ?? []) {
      for (const bed of room.camas ?? []) {
        const occ = occLookup.get(`${sector.codigo}-${room.codigo}-${bed.codigo}`);
        const estado = bed.estado ?? occ?.estado;
        // Camas "inactivas" ya no existen en el negocio (no se pueden borrar en PROGAL):
        // se omiten por completo del mapa. Distinto de "inhabilitada", que sí se muestra.
        if (isInactiveEstado(estado)) continue;
        const paciente = bed.paciente ?? occ?.paciente;
        const origenEvento = bed.origen_evento ?? occ?.origen_evento;
        const numeroEvento = bed.numero_evento ?? occ?.numero_evento;
        const codigoPaciente = bed.codigo_paciente ?? occ?.codigo_paciente;
        const profesional = bed.profesional ?? occ?.profesional;
        const institucion = bed.institucion ?? occ?.institucion;
        // Plan médico — viene en el array de camas ocupadas (no en el general).
        const planCodigo = occ?.plan_codigo ?? bed.plan_codigo;
        const plan = occ?.plan ?? bed.plan;
        // Observaciones — vienen en el array general (motivo de inhabilitación).
        const observaciones = bed.observaciones ?? occ?.observaciones;

        beds.push({
          id: `BED-${id++}`,
          label: `${room.nombre} - ${bed.nombre ?? `Cama 0${bed.codigo}`}`,
          area: sector.nombre,
          status: mapEstado(estado),
          patientName: paciente ?? undefined,
          roomCode: String(room.codigo),
          bedCode: String(bed.codigo),
          eventOrigin: origenEvento ?? undefined,
          eventNumber: numeroEvento ?? undefined,
          patientCode: codigoPaciente ? String(codigoPaciente).trim() : undefined,
          institution: institucion?.trim() || undefined,
          prescribingPhysician: profesional?.trim() || undefined,
          medicalPlanCode: planCodigo != null ? String(planCodigo).trim() || undefined : undefined,
          medicalPlan:     plan != null ? String(plan).trim() || undefined : undefined,
          disabledReason:  observaciones != null ? String(observaciones).trim() || undefined : undefined,
        });
      }
    }
  }

  return beds;
}

// ── Enrich: aplica un EnrichResult (precomputado en SP) sobre un bed ─────────
function applyEnrichToBed(bed: any, e: EnrichResult): void {
  if (e.dni != null) bed.dni = e.dni;
  if (e.age != null) bed.age = e.age;
  if (e.sex != null) bed.sex = e.sex;
  if (e.diagnosis != null) bed.diagnosis = e.diagnosis;
  // institution / prescribingPhysician ya pueden venir de camas ocupadas: no pisar.
  if (e.prescribingPhysician && !bed.prescribingPhysician) bed.prescribingPhysician = e.prescribingPhysician;
  if (e.institution && !bed.institution) bed.institution = e.institution;
  if (e.admissionType != null) bed.admissionType = e.admissionType;
  if (e.admissionTypeCode != null) bed.admissionTypeCode = e.admissionTypeCode;
  if (e.admissionDate != null) bed.admissionDate = e.admissionDate;
  if (e.expectedSurgeryDate != null) bed.expectedSurgeryDate = e.expectedSurgeryDate;
  if (e.authorizedDays != null) bed.authorizedDays = e.authorizedDays;
  if (e.medicalPlanDescription != null) bed.medicalPlanDescription = e.medicalPlanDescription;
  if (e.diets != null) bed.diets = e.diets;
  if (e.dietTags != null) bed.dietTags = e.dietTags;
  if (e.fasting != null) bed.fasting = e.fasting;
  if (e.isolations != null) bed.isolations = e.isolations;
  bed.enriched = true; // marca "enrich de SP aplicado" → el modal no necesita pegar a Gamma
}

// Lee el enrich precomputado de 12.EnrichCamas (1 query) y lo mergea sobre los beds.
// Devuelve una FIRMA del enrich aplicado (hash de EventKey:UpdatedAt) para que el ETag
// del endpoint cambie cuando el cron actualiza SP — sino el polling recibe 304 y nunca
// refleja un ayuno/dieta nuevo mientras la cama no cambie de estado.
// Si la lista no está configurada o el read falla → mapa sin enrich (nunca reintroduce
// las N llamadas a Gamma) y firma vacía.
// Rellena `map` (eventKey → enrich) desde SharePoint 12.EnrichCamas. Si `onlyMissing`, NO pisa las
// entradas que ya estén (p.ej. las que puso Supabase en el modo Fase 2 → SP solo tapa huecos).
async function fillEnrichMapFromSP(
  map: Map<string, { e: EnrichResult; updatedAt: string }>, onlyMissing: boolean,
): Promise<void> {
  if (!SITE_ID || !ENRICH_LIST_ID) return;
  const filter = encodeURIComponent(`fields/Status_EC eq 'Activo' and fields/Entorno_EC eq '${ENTORNO}'`);
  const r = await graphFetch(
    `/sites/${SITE_ID}/lists/${ENRICH_LIST_ID}/items?$expand=fields&$filter=${filter}&$top=500`,
    { headers: { Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly' } },
  );
  if (!r.ok) { console.warn(`[api/beds] enrich read HTTP ${r.status}`); return; }
  const data = (await r.json()) as { value: any[] };
  for (const item of data.value ?? []) {
    const f = item.fields as Record<string, unknown>;
    const key = String(f.EventKey_EC ?? '').trim();
    const raw = String(f.Payload_EC ?? '');
    if (!key || !raw) continue;
    if (onlyMissing && map.has(key)) continue;
    const updatedAt = String(f.UpdatedAt_EC ?? '');
    // Duplicados del mismo eventKey en SP → quedarse con la MÁS NUEVA (un dup viejo sin dieta no
    // debe tapar la fila buena → era la causa del falso "sin dieta").
    const prev = map.get(key);
    if (prev && prev.updatedAt >= updatedAt) continue;
    try { map.set(key, { e: JSON.parse(raw) as EnrichResult, updatedAt }); } catch { /* corrupta: skip */ }
  }
}

async function enrichBedsFromCache(beds: any[], occEventKeys: Set<string>): Promise<string> {
  // Solo aplicamos enrich si el eventKey está en obtenermapacamasocupadas (fuente live).
  // Una cama puede tener status='Ocupada' y eventOrigin/Number residual del array general
  // tras moverse el paciente — esos casos NO reciben enrich (evita pill fantasma).
  const occupied = beds.filter(b =>
    b.status === STATUS.OCCUPIED
    && b.eventOrigin && b.eventNumber != null
    && occEventKeys.has(`${b.eventOrigin}-${b.eventNumber}`)
  );
  if (occupied.length === 0) return '';

  try {
    const map = new Map<string, { e: EnrichResult; updatedAt: string }>();

    if (enrichReadsFromSupabase(ENTORNO)) {
      // Fase 2: enrich desde Supabase (enrich_camas). Fallback por-cama a SP para los eventKeys que
      // todavía no estén en la tabla (transición: el cron la termina de poblar) → nadie ve el mapa
      // sin enrich mientras se migra.
      const supa = await readEnrichSupabase(ENTORNO);
      for (const [key, row] of supa) map.set(key, { e: row.payload, updatedAt: row.updatedAt });
      const missing = occupied.some(b => !map.has(`${b.eventOrigin}-${b.eventNumber}`));
      if (missing) await fillEnrichMapFromSP(map, true);
    } else {
      await fillEnrichMapFromSP(map, false);
    }

    const sigs: string[] = [];
    for (const bed of occupied) {
      const hit = map.get(`${bed.eventOrigin}-${bed.eventNumber}`);
      if (hit) {
        applyEnrichToBed(bed, hit.e);
        sigs.push(`${bed.eventOrigin}-${bed.eventNumber}:${hit.updatedAt}`);
      }
    }
    return simpleHash(sigs.sort().join('|'));
  } catch (err: any) {
    console.warn('[api/beds] enrich from cache failed:', err?.message ?? err);
    return '';
  }
}

// ── Server-side response cache (survives warm invocations) ──────────────────
let bedsCache: { beds: any[]; etag: string; timestamp: number } | null = null;
const BEDS_CACHE_TTL = 45_000; // 45 seconds

// ── Mapa PARCIAL de Gamma ────────────────────────────────────────────────────
// Gamma a veces devuelve un mapa NO vacío pero incompleto (algunos sectores sí, otros no): pasaba el
// chequeo de "mapa vacío" y se servía. Con eso la grilla de Coordinación no podía ubicar los traslados y
// los escondía (14/10/2026). Si el mapa se achica más de un 20% contra el último bueno, se sirve el cache;
// si el mapa chico se sostiene SHRINK_ACCEPT_MS seguidos, se acepta (una baja real de camas no traba el
// mapa). Misma regla que lib/bedsGuard.ts (la usa el cliente en fetchBeds, que sí tiene memoria entre
// polls); acá va inline porque api/ no importa de lib/, y el cache es por instancia (puede no existir).
const SHRINK_RATIO = 0.8;
const SHRINK_ACCEPT_MS = 3 * 60_000;
let shrinkSince: number | null = null;
const isSuspiciousShrink = (next: number, prev: number) => prev > 0 && next < prev * SHRINK_RATIO;

// Mapa al que le falta un SECTOR entero (api/beds-sectores.ts): no depende de un mapa anterior en memoria.
// Si un sector falta de verdad (cerraron un piso), la falta se sostiene: pasado este tiempo se acepta el mapa
// (sino quedaría congelado en el cache para siempre). Memoria por instancia, como shrinkSince.
const FALTAN_ACCEPT_MS = 10 * 60_000;
let faltanSince: number | null = null;

// ── Handler ──────────────────────────────────────────────────────────────────
async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');

  const CLIENT_ID = process.env.CLIENT_ID ?? '';
  const CLIENT_SECRET = process.env.CLIENT_SECRET ?? '';

  if (!CLIENT_ID || !CLIENT_SECRET) {
    return res.status(503).json({ error: 'CLIENT_ID / CLIENT_SECRET not configured' });
  }

  // Check ETag — if client has current data, return 304. Sin el prefijo W/ por si un intermediario
  // lo debilita al comprimir: el contenido es el mismo.
  const ifNoneMatch = String(req.headers?.['if-none-match'] ?? '').replace(/^W\//, '');
  if (bedsCache && Date.now() - bedsCache.timestamp < BEDS_CACHE_TTL) {
    if (ifNoneMatch === bedsCache.etag) {
      return res.status(304).end();
    }
    // Serve from cache
    res.setHeader('ETag', bedsCache.etag);
    return res.status(200).json({ beds: bedsCache.beds });
  }

  try {
    const [tokenMap, tokenOcc] = await Promise.all([
      getToken('obtenermapacamas'),
      getToken('obtenermapacamasocupadas'),
    ]);

    // Fetch + parse, returning { ok } so the handler can detect partial upstream failures
    // (e.g. nginx 504 from the Gamma proxy) and fall back to cached data instead of
    // serving a silently-empty bed map.
    const fetchAndParse = async (url: string, token: string, label: string): Promise<{ ok: boolean; data: GammaSector[] }> => {
      try {
        // fetchWithTimeout y no fetch pelado: la VM de Gamma se cuelga indefinidamente cada
        // tanto. Sin techo por llamada, la instancia queda viva (y facturándose memoria)
        // hasta que Vercel la mata por maxDuration. El AbortError cae en el catch de abajo,
        // que ya rutea al fallback de cache stale con X-Beds-Stale — que es exactamente el
        // comportamiento que querés en un hospital: mapa viejo antes que mapa vacío.
        const r = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}` } }, GAMMA_TIMEOUT_MS);
        if (!r.ok) {
          console.warn(`[api/beds] ${label} HTTP ${r.status}`);
          return { ok: false, data: [] };
        }
        const text = await r.text();
        let parsed: unknown;
        try { parsed = JSON.parse(text); }
        catch {
          console.warn(`[api/beds] ${label} non-JSON response:`, text.slice(0, 120));
          return { ok: false, data: [] };
        }
        if (!Array.isArray(parsed)) {
          console.warn(`[api/beds] ${label} unexpected shape (not array)`);
          return { ok: false, data: [] };
        }
        return { ok: true, data: parsed as GammaSector[] };
      } catch (e: any) {
        console.error(`[api/beds] ${label} fetch threw:`, e?.message ?? e);
        return { ok: false, data: [] };
      }
    };

    const [mapResult, occResult] = await Promise.all([
      fetchAndParse(`${GAMMA_BASE}/oauth_resource/obtenermapacamas`,         tokenMap, 'obtenermapacamas'),
      fetchAndParse(`${GAMMA_BASE}/oauth_resource/obtenermapacamasocupadas`, tokenOcc, 'obtenermapacamasocupadas'),
    ]);

    // If ANY upstream endpoint failed, don't overwrite the cache with partial data.
    // Without this check, a 504 on obtenermapacamasocupadas would leave all occupied
    // beds showing as AVAILABLE — a serious operational risk (could double-assign a bed).
    if (!mapResult.ok || !occResult.ok) {
      console.warn(`[api/beds] Upstream partial failure — map.ok=${mapResult.ok} occ.ok=${occResult.ok}. Serving cache.`);
      if (bedsCache) {
        res.setHeader('ETag', bedsCache.etag);
        res.setHeader('X-Beds-Stale', '1');
        return res.status(200).json({ beds: bedsCache.beds, stale: true });
      }
      // No cache yet + upstream broken → explicit 503 so the frontend keeps its current data
      return res.status(503).json({ error: 'Gamma upstream unavailable', stale: true });
    }

    const mapData = mapResult.data;
    const occData = occResult.data;

    // Sanity check: obtenermapacamas should always return all hospital beds.
    // An empty array here is suspicious (auth issue / downstream quirk).
    if (!mapData.length) {
      console.warn('[api/beds] mapData empty — treating as upstream failure');
      if (bedsCache) {
        res.setHeader('ETag', bedsCache.etag);
        res.setHeader('X-Beds-Stale', '1');
        return res.status(200).json({ beds: bedsCache.beds, stale: true });
      }
      return res.status(503).json({ error: 'Gamma returned empty bed map', stale: true });
    }

    const beds = transformBeds(mapData, occData);

    const faltan = sectoresFaltantes(beds);
    if (!faltan.length) faltanSince = null;
    else if (faltanSince === null) faltanSince = Date.now();
    if (faltan.length && Date.now() - faltanSince! >= FALTAN_ACCEPT_MS) {
      console.warn(`[api/beds] faltan ${faltan.join(' / ')} hace más de ${FALTAN_ACCEPT_MS / 60_000} min: se acepta el mapa`);
    } else if (faltan.length) {
      console.warn(`[api/beds] mapa parcial: faltan los sectores ${faltan.join(' / ')} (${beds.length} camas)`);
      if (bedsCache && !sectoresFaltantes(bedsCache.beds).length) {
        res.setHeader('ETag', bedsCache.etag);
        res.setHeader('X-Beds-Stale', '1');
        return res.status(200).json({ beds: bedsCache.beds, stale: true });
      }
      // Sin un mapa bueno guardado: se manda lo que hay (algo es mejor que nada para el Mapa de Camas) pero
      // marcado, sin cachearlo ni dar ETag. El cliente conserva su mapa anterior si tiene uno.
      res.setHeader('X-Beds-Partial', '1');
      return res.status(200).json({ beds, partial: faltan, stale: true });
    }

    if (bedsCache && isSuspiciousShrink(beds.length, bedsCache.beds.length)) {
      const now = Date.now();
      if (shrinkSince === null) shrinkSince = now;
      if (now - shrinkSince < SHRINK_ACCEPT_MS) {
        console.warn(`[api/beds] mapa parcial: ${beds.length} camas vs ${bedsCache.beds.length} del último bueno (${mapData.length} sectores). Serving cache.`);
        res.setHeader('ETag', bedsCache.etag);
        res.setHeader('X-Beds-Stale', '1');
        return res.status(200).json({ beds: bedsCache.beds, stale: true });
      }
      console.warn(`[api/beds] el mapa más chico se sostuvo ${Math.round((now - shrinkSince) / 1000)}s: se acepta (${beds.length} camas)`);
    }
    shrinkSince = null;

    // Set de eventKeys realmente ocupados según obtenermapacamasocupadas (fuente LIVE).
    // Si una cama figura "Ocupada" en obtenermapacamas pero NO está acá, es residual
    // (paciente recién movido; Gamma todavía no sincronizó el array general). No le
    // aplicamos enrich para evitar pills/ayuno/dieta fantasma en la cama vieja.
    const occEventKeys = new Set<string>();
    for (const sector of occData) {
      for (const room of sector.habitaciones ?? []) {
        for (const bed of room.camas ?? []) {
          const origen = bed.origen_evento ? String(bed.origen_evento).trim() : '';
          const numero = typeof bed.numero_evento === 'number' ? bed.numero_evento : Number(bed.numero_evento);
          if (origen && numero) occEventKeys.add(`${origen}-${numero}`);
        }
      }
    }

    // ── Enrich leído del cache de SP (precomputado por cron-enrich-beds) ──
    // 1 query a 12.EnrichCamas + merge en memoria. No hace llamadas a Gamma por cama.
    // Devuelve una firma del enrich que entra al ETag (sino el polling recibe 304 y no
    // refleja cambios de enrich mientras la cama no cambie de estado).
    const enrichSig = await enrichBedsFromCache(beds, occEventKeys);

    // Update cache only on a fully successful response. El ETag es el hash de la respuesta completa
    // (más la firma del enrich): cualquier diferencia en cualquier campo de cualquier cama da 200.
    const etag = `"${createHash('sha1').update(`${enrichSig}#${JSON.stringify(beds)}`).digest('base64url')}"`;
    bedsCache = { beds, etag, timestamp: Date.now() };

    res.setHeader('ETag', etag);
    if (ifNoneMatch === etag) return res.status(304).end();
    res.status(200).json({ beds });
  } catch (err: any) {
    console.error('[api/beds]', err);

    // If we have stale cache, serve it rather than erroring
    if (bedsCache) {
      res.setHeader('ETag', bedsCache.etag);
      res.setHeader('X-Beds-Stale', '1');
      return res.status(200).json({ beds: bedsCache.beds, stale: true });
    }

    res.status(500).json({ error: err.message ?? 'Internal error' });
  }
}

/**
 * Cuentas limitadas por piso: el mapa se arma igual para todos (cache compartido) y recién al responder se anonimiza
 * lo de otros sectores (api/alcance.ts). Con ETag propio: el del cache compartido identifica el mapa completo.
 */
async function handlerConAlcance(req: any, res: any) {
  const alc = await alcanceDe(req);
  if (!alc.areas) return handler(req, res);
  const inm = String(req.headers?.['if-none-match'] ?? '').replace(/^W\//, '');
  let code = 200, cuerpo: any;
  const captura: any = {
    setHeader(k: string, v: string) { if (k.toLowerCase() !== 'etag') res.setHeader(k, v); return captura; },
    status(c: number) { code = c; return captura; },
    json(b: any) { cuerpo = b; return captura; },
    end() { return captura; },
  };
  await handler({ ...req, method: req.method, query: req.query, user: req.user, headers: { ...req.headers, 'if-none-match': undefined } }, captura);
  if (!Array.isArray(cuerpo?.beds)) return res.status(code).json(cuerpo ?? {});
  const beds = await camasParaAlcance(alc, cuerpo.beds);
  if (code === 200 && !cuerpo.partial) { // un mapa parcial va sin ETag (ver handler)
    const etag = `"${createHash('sha1').update(JSON.stringify(beds)).digest('base64url')}"`;
    res.setHeader('ETag', etag);
    if (inm === etag) return res.status(304).end();
  }
  return res.status(code).json({ ...cuerpo, beds });
}

export default requireAuth(handlerConAlcance);
