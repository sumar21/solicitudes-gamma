
import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  WorkflowType, Role, SedeType, Ticket, TicketStatus, User, Area,
  Notification, NotificationType, ViewMode, SortConfig, Bed, BedStatus,
  RoleModule, Permission, MealLoad, MealSlot, MealSlotLoad, COMANDA_STATUS, ComandaStatus, OperativaSubview,
  MEAL_SLOTS, spFromMealSlot, mealSlotFromSp,
  CirugiaTraslado, CirugiaEstado, BedCirugiaOverlay, CirugiaMarcaInfo,
  ORIGEN_URGENCIA, MOVIMIENTO_URGENCIA,
} from '../types';
import { can, hasModule, canReceiveNotif } from '../lib/permissions';
import { effectiveHostessAreas, formatBedName, formatDateTime, createActionLock, bedEventKey, isHitArea, isHraArea } from '../lib/utils';
import { roomCheckFor, destinationState, describeRoomCheck } from '../lib/roomCheck';
import { supabase, resetSupabasePase } from '../lib/supabase';
import { APP_VERSION } from '../lib/version';
import { appAlert } from '../lib/appDialog';
import { activeTicketsByOrigin, bedHasTicketPatient, describeOriginBedBusy, findOrphanTickets, findOriginMoves, isActiveTicket, puedeRestablecerDestino, type OriginMove } from '../lib/originBed';
import { makeAreaScope } from '../lib/ticketFilters';
import { bedsShrinkDecision } from '../lib/bedsGuard';
import { mostrarQ, type CirugiaCompletada } from '../lib/cirugiaQ';
import { CIRUGIA_ANTERIOR } from '../lib/constants';
import { intervaloVisible, pestanaOculta } from '../lib/visibilidad';

// ── JWT helpers (client-side, solo lectura — sin verificar firma) ─────────────
function parseJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const base64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(base64));
  } catch { return null; }
}

function getTokenMinutesLeft(token: string | null): number {
  if (!token) return 0;
  const payload = parseJwtPayload(token);
  if (!payload?.exp) return 0;
  return Math.floor(((payload.exp as number) * 1000 - Date.now()) / 60_000);
}

// ── Notification sound (Web Audio API — soft, clean chime) ───────────────────
function playNotificationSound() {
  try {
    const ctx = new AudioContext();
    // Resume if browser suspended it (autoplay policy)
    if (ctx.state === 'suspended') ctx.resume();
    const t = ctx.currentTime;

    // Two layered soft tones for a warm "ding-ding" feel
    const notes = [
      { freq: 784, start: 0,    dur: 0.25 },  // G5
      { freq: 1047, start: 0.12, dur: 0.3  },  // C6
    ];

    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.value = note.freq;
      osc.connect(gain);
      gain.connect(ctx.destination);

      // Soft attack + smooth fade out (no harsh start/stop)
      gain.gain.setValueAtTime(0, t + note.start);
      gain.gain.linearRampToValueAtTime(0.15, t + note.start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, t + note.start + note.dur);

      osc.start(t + note.start);
      osc.stop(t + note.start + note.dur);
    }

    // Close context after all notes finish
    setTimeout(() => ctx.close(), 500);
  } catch { /* silent — AudioContext may be blocked */ }
}

// ── Bed merge ─────────────────────────────────────────────────────────────────
// Lista canónica de campos del paciente. IDENTITY = identifica al paciente actual
// (patientName/Code, eventOrigin/Number). ENRICH = datos del evento que vienen del
// cache de SP (diagnóstico, dieta, ayunos, plan, fechas, DNI/edad/sexo).
// Cualquier campo nuevo de enrich a futuro se agrega solo acá → clear/copy/snapshot
// quedan sincronizados sin tocar tres lugares.
const IDENTITY_FIELDS = ['patientName', 'patientCode', 'eventOrigin', 'eventNumber'] as const;
const ENRICH_FIELDS = [
  'institution', 'attendingPhysician',
  'dni', 'age', 'sex',
  'diagnosis', 'prescribingPhysician',
  'admissionType', 'admissionTypeCode', 'admissionDate', 'expectedSurgeryDate', 'authorizedDays',
  'medicalPlan', 'medicalPlanCode', 'medicalPlanDescription',
  'diets', 'dietTags', 'fasting', 'isolations',
  'enriched',
] as const;
type EnrichField = typeof ENRICH_FIELDS[number];
type PatientEnrichSnapshot = Pick<Bed, EnrichField>;

// Limpia TODOS los campos asociados a un paciente (identidad + enrich). Sin esto,
// tras un movimiento (ej. WAITING_CONSOLIDATION) la cama origen queda con
// fasting/dieta/diagnóstico/DNI "fantasma" del paciente que ya se fue.
function clearPatientFromBed(b: Bed): void {
  const r = b as unknown as Record<string, unknown>;
  for (const f of IDENTITY_FIELDS) r[f] = undefined;
  for (const f of ENRICH_FIELDS)   r[f] = undefined;
  b.enriched = false;
}

// Copia paciente + TODO el enrich de un bed a otro. Necesario para que la cama
// destino en WAITING_CONSOLIDATION muestre el enrich completo (modal abre con datos
// al instante, sin esperar al próximo poll de /api/beds).
function copyPatientToBed(from: Bed, to: Bed): void {
  const src = from as unknown as Record<string, unknown>;
  const dst = to   as unknown as Record<string, unknown>;
  for (const f of IDENTITY_FIELDS) dst[f] = src[f];
  for (const f of ENRICH_FIELDS)   dst[f] = src[f];
}

// Extrae el snapshot de enrich de un bed (sin la identidad — patientCode es la llave
// del mapa). Se usa al recibir un bed con `enriched===true` del server para guardar
// "lo que el paciente trae consigo" e ir aplicándolo donde el paciente esté.
function extractEnrichSnapshot(bed: Bed): PatientEnrichSnapshot {
  const src = bed as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const f of ENRICH_FIELDS) out[f] = src[f];
  return out as PatientEnrichSnapshot;
}

// Para cada bed con patientCode, si tenemos un snapshot guardado para ese paciente,
// sobreescribir TODOS los campos del enrich con los del snapshot. Esto garantiza que
// la pill (y demás campos) sigan al paciente aunque el server no haya actualizado
// el enrich todavía en su nueva cama (cron-enrich-beds corre cada 15 min). Beds sin
// patientCode o no presentes en el mapa quedan intactos.
export function reapplyEnrichFromMap(beds: Bed[], map: Map<string, PatientEnrichSnapshot>): Bed[] {
  for (const bed of beds) {
    // Se exige patientCode Y patientName: sin el nombre, la cama NO está mostrando un paciente.
    //
    // Gamma deja el `codigoPaciente` RESIDUAL en una cama recién desocupada (mismo problema que
    // el guard occEventKeys del server), pero limpia el nombre. Sin este chequeo, reapply
    // matcheaba ese código contra el snapshot y re-pintaba el ayuno/dieta del paciente que se
    // fue sobre una cama vacía "En preparación" → la PILL FANTASMA reportada (719-1 sin nombre
    // pero con "Ayuno"). El nombre es la señal fiable de "acá hay alguien": lo setea Gamma en
    // las ocupadas, mergeBeds en el destino en tránsito (dest.patientName), y keepPatientOnOrigin
    // en el sillón de HRA — todos los casos donde reapply SÍ debe correr.
    if (!bed.patientCode || !bed.patientName) continue;
    const snap = map.get(bed.patientCode);
    if (!snap) continue;
    Object.assign(bed, snap);
  }
  return beds;
}

// Mantiene al paciente en la cama ORIGEN mientras el traslado NO arrancó (WAITING_ROOM /
// IN_TRANSIT). En Piso→Piso Gamma sigue reportando al paciente en el origen, así que esto no
// hace nada (la cama ya tiene patientName). Pero en Sala de Espera (HRA) Gamma libera el sillón
// apenas se asigna la cama destino → sin esto el paciente "desaparece" del mapa antes de
// moverse. Lo re-pintamos desde el ticket; reapplyEnrichFromMap luego restaura su dieta/ayuno
// por patientCode si hay snapshot. No tocamos camas inhabilitadas.
function keepPatientOnOrigin(origin: Bed | undefined, ticket: Ticket): void {
  if (!origin || origin.patientName || origin.status === BedStatus.DISABLED) return;
  origin.patientName = ticket.patientName;
  origin.patientCode = ticket.patientCode;
  origin.status = BedStatus.OCCUPIED;
}

// ¿PROGAL sigue mostrando AL MISMO paciente del ticket en la cama origen?
// La cama ORIGEN tiene a PROGAL como fuente de verdad: solo la "vaciamos" a EN PREPARACIÓN
// mientras Gamma siga apuntando al paciente del ticket ahí (move ejecutado por la azafata pero
// NO consolidado todavía en PROGAL). Si PROGAL ya cambió esa cama —la inhabilitó, la liberó o
// la reasignó a otro paciente— la respetamos tal cual vino y NO la pisamos con "En preparación".
// Esto evita el bug donde una cama origen inhabilitada en PROGAL seguía figurando "En
// preparación" y podía reutilizarse como destino de otro traslado.
function progalStillHasTicketPatientOnOrigin(origin: Bed, ticket: Ticket): boolean {
  // Ocupada + mismo código de paciente (o mismo nombre si falta el código). Misma regla que usa la
  // detección de tickets huérfanos (lib/originBed.ts).
  return bedHasTicketPatient(origin, ticket);
}

// Limpieza por azafata: label de cama → datos de quién/cuándo la marcó limpia.
// `operador`: el nombre del cambio de turno (las cuentas de azafata son compartidas por piso).
// `sucia`: no es una limpieza sino la marca de "volvió a En preparación" (motivo SUCIA en api/limpiezas.ts).
type CleaningInfo = { by: string; byId: string; at: string; spItemId: string; operador?: string; sucia?: boolean };

// Limpieza de RUTINA abierta sobre una cama ocupada: label → quién/cuándo la inició + id (para finalizar).
type RoutineCleaningInfo = { id: string; by: string; at: string; patientCode: string };

// Carga de menú de Nutrición: label de cama → cargas por turno + el paciente al que
// se le cargó (para no mostrarla si la cama cambió de paciente).
// `slots` va anidado bajo su propia clave (y no intersectado con patientCode) para que agregar
// un turno nuevo no pueda colisionar jamás con un campo de metadata.
type MealsInfo = { patientCode: string; patientName?: string; label: string; slots: Partial<Record<MealSlot, MealSlotLoad>> };

/** Slot vacío. Helper para no repetir el `{ acompanantes: [] }` en cada rama. */
const emptySlot = (): MealSlotLoad => ({ acompanantes: [] });

// Clave del mapa de cargas: (paciente, cama). Dos comandas en una MISMA cama_label —una
// vieja colgada de un paciente que ya dejó la cama + el ocupante actual— son entradas
// SEPARADAS. Antes se keyeaba solo por label: la segunda comanda se fundía en la primera y
// le pisaba el patientCode (`cur.patientCode || …` se quedaba con el PRIMERO) → la del
// paciente actual no matcheaba por paciente en mergeBeds y "desaparecía" del mapa apenas se
// guardaba. El mismo paciente en dos camas (se mudó) quedan separadas y mergeBeds las FUNDE
// sobre la cama donde está hoy: el indicador es del paciente, no de la cama.
const mealKey = (patientCode: string | null | undefined, label: string) => `${patientCode || ''}::${label}`;

// Ventana para sostener la pill Cx sobre una cama VACÍA cuyo paciente no figura en el mapa (puede
// estar en quirófano y Gamma haber liberado la cama). Pasada esa ventana la operatoria está
// abandonada —nadie está "listo para cirugía" durante días— y dejar la pill sólo ensucia el mapa.
// Sólo aplica a ese caso borde: con el paciente presente la pill se muestra sin mirar el reloj.
const CIRUGIA_OVERLAY_STALE_MS = 24 * 60 * 60 * 1000;

function cirugiaOverlayStale(info: BedCirugiaOverlay): boolean {
  if (!info.updatedAt) return false;                  // sin dato → no castigar (comportamiento previo)
  const t = Date.parse(info.updatedAt);
  if (!Number.isFinite(t)) return false;
  return Date.now() - t > CIRUGIA_OVERLAY_STALE_MS;
}

// Nota: hubo un `bandejaEntregada` + `filtrarBandejas` que partían una carga para dejar las
// bandejas ENTREGADAS ancladas en la cama donde se sirvieron y hacer viajar sólo las pendientes.
// Se eliminaron: el tenedor del mapa responde "¿comió esta persona?", no "¿se sirvió algo en esta
// cama?", así que hoy la carga viaja ENTERA con el paciente. Dónde se sirvió cada bandeja sigue
// registrado en `cama_label` de la fila en la base, que es la fuente para auditoría y cocina.

// Funde varias entradas de cargas en una sola: el mismo paciente cargado en VARIAS camas
// (se mudó y arrastra todas sus bandejas), o varias cargas huérfanas sobre una misma cama. Por slot, gana el titular más reciente (por `at`) y los
// acompañantes se deduplican por spItemId. Devuelve el único elemento si no hay que fundir.
function mergeMealParts(parts: MealsInfo[], patientCode: string, label: string): MealsInfo | undefined {
  if (parts.length === 0) return undefined;
  if (parts.length === 1) return parts[0];
  const merged: MealsInfo = { patientCode, label, slots: {} };
  for (const info of parts) {
    for (const { slot } of MEAL_SLOTS) {
      const s = info.slots[slot];
      if (!s) continue;
      const dst = (merged.slots[slot] ??= emptySlot());
      if (s.titular && (!dst.titular || String(s.titular.at) > String(dst.titular.at))) dst.titular = s.titular;
      for (const a of s.acompanantes) {
        if (!dst.acompanantes.some(x => x.spItemId === a.spItemId)) dst.acompanantes.push(a);
      }
    }
  }
  for (const s of Object.values(merged.slots)) {
    s?.acompanantes.sort((a, b) => (a.orden ?? 0) - (b.orden ?? 0) || String(a.spItemId).localeCompare(String(b.spItemId)));
  }
  return merged;
}

/**
 * Camas que un traslado activo está usando DE VERDAD, a efectos del overlay de limpieza
 * y de su auto-cierre (criterio único compartido para que nunca diverjan):
 *   - todo DESTINO de un ticket vivo — la cama está reservada para un ingreso; ahí la
 *     limpieza se maneja con el flujo del propio ticket ("Habitación Lista"), no con la marca.
 *   - el ORIGEN solo mientras el paciente siga físicamente ahí (Esperando Habitación /
 *     Habitación Lista).
 *
 * El origen de un ticket En Traslado / Esperando Consolidación ya quedó VACÍO: es
 * exactamente la cama que la azafata acaba de limpiar. El criterio viejo (origen y destino
 * de todo ticket vivo, sin distinguir) hacía que en ese caso "Marcar limpia" no produjera
 * nada visible y que el auto-cierre matara la marca en SP a los segundos (motivo TICKET):
 * al consolidarse el traslado la cama reaparecía "En preparación" sin limpieza, y el
 * trabajo de la azafata se perdía. (Se notaba más en habitaciones compartidas porque esas
 * camas muestran el tag de sexo sugerido — el tag no causaba nada, era la huella del
 * mismo escenario: cama recién desocupada con compañero de cuarto.)
 */
export function bedsInUseByTickets(activeTickets: Ticket[]): Set<string> {
  const s = new Set<string>();
  for (const t of activeTickets) {
    if (t.destination) s.add(t.destination);
    if (t.status === TicketStatus.WAITING_ROOM || t.status === TicketStatus.IN_TRANSIT) s.add(t.origin);
  }
  return s;
}

/**
 * ¿Hay que auto-cerrar en SP la limpieza de esta cama, y con qué motivo? `null` = dejarla viva.
 *
 * - 'TICKET': un traslado vivo usa la cama de verdad (destino, u origen con paciente adentro).
 * - 'GAMMA': PROGAL avanzó el estado de la cama y la marca quedó obsoleta.
 *
 * La sutileza es el LIMBO del origen recién desocupado: entre que el paciente sale y que
 * admisión consolida en PROGAL, el crudo de Gamma sigue diciendo "Ocupada" (por el paciente
 * VIEJO). Cerrar ahí con GAMMA mataba la marca de la azafata en su caso de uso principal.
 * La exención cubre ese crudo=Ocupada mientras exista un ticket con esta cama como origen en
 * En Traslado / Esperando Consolidación / Consolidado — este último gracias a la ventana de
 * gracia del server (los cerrados siguen viajando ~30 min), que además tapa el hueco entre
 * la consolidación y el próximo refresh del mapa. Pasada la ventana, si la cama sigue
 * Ocupada es un ocupante nuevo → el cierre por GAMMA vuelve a operar como red de seguridad
 * (una marca vieja que reapareciera como "Limpia" sobre una cama sucia sería peligrosa).
 * 'Cancelado' NO exime: el paciente nunca se movió, esa cama Ocupada es real.
 */
export function cleaningAutoCloseReason(
  rawStatus: BedStatus | undefined,
  label: string,
  ticketsInPayload: Ticket[],
): 'TICKET' | 'GAMMA' | null {
  const active = ticketsInPayload.filter(t => t.status !== TicketStatus.COMPLETED && t.status !== TicketStatus.REJECTED);
  if (bedsInUseByTickets(active).has(label)) return 'TICKET';
  if (!rawStatus || rawStatus === BedStatus.PREPARATION) return null; // vigente (o cama ausente: transitorio → no cerrar)
  if (rawStatus === BedStatus.OCCUPIED) {
    const enLimbo = ticketsInPayload.some(t =>
      t.origin === label && (
        t.status === TicketStatus.IN_TRANSPORT ||
        t.status === TicketStatus.WAITING_CONSOLIDATION ||
        t.status === TicketStatus.COMPLETED
      ));
    if (enLimbo) return null;
  }
  return 'GAMMA';
}

/** Paciente REAL al que Admisión vincula una urgencia al consolidarla (ver handleConsolidate). */
export interface UrgenciaLink { patientCode: string; patientName: string; eventKey?: string }

/** Urgencia de un paciente NO internado: sin cama de origen (origen sentinela). La de un internado tiene cama real. */
export const isUrgenciaSinOrigen = (t: Pick<Ticket, 'urgencia' | 'origin'>): boolean =>
  !!t.urgencia && t.origin === ORIGEN_URGENCIA;

// Exportada para poder testear los escenarios de overlay (limpieza/tickets) contra la
// función REAL y no contra una réplica.
// Overlay de cirugía POR CAMA para mergeBeds: cama_origen → overlay (role 'origin'); si al volver cambió
// de cama, además cama_destino → overlay (role 'destino'). Las terminales no entran.
// Una cama puede tener una operatoria EN CURSO y, además, operatorias en "Regreso de cirugía" esperando
// "Iniciar dieta" (ya no toman la cama: migración 20261020120000). En la clave de la cama manda la EN
// CURSO; las desplazadas quedan bajo una clave secundaria (`label#id`) para que el paso "la pill sigue al
// paciente" de mergeBeds las siga encontrando. Antes la segunda pisaba a la primera.
export function buildCirugiaByBed(cirugias: Iterable<CirugiaTraslado>): Map<string, BedCirugiaOverlay> {
  const m = new Map<string, BedCirugiaOverlay>();
  for (const c of cirugias) {
    if (c.estado === 'TOLERANCIA_EVALUADA' || c.estado === 'CANCELADO') continue;
    const base: BedCirugiaOverlay = {
      id: c.id, estado: c.estado, camaOrigen: c.camaOrigen, camaDestino: c.camaDestino,
      pacienteNombre: c.pacienteNombre, pacienteCodigo: c.pacienteCodigo, area: c.area, role: 'origin',
      updatedAt: c.updatedAt,   // corte de operatoria abandonada (ver cirugiaOverlayStale)
    };
    const prev = m.get(c.camaOrigen);
    if (!prev) {
      m.set(c.camaOrigen, base);
    } else if (prev.estado === 'EN_DEVOLUCION' && c.estado !== 'EN_DEVOLUCION') {
      m.set(`${c.camaOrigen}#${prev.id}`, prev);  // la EN CURSO se queda con la cama
      m.set(c.camaOrigen, base);
    } else {
      m.set(`${c.camaOrigen}#${c.id}`, base);
    }
    if (c.estado === 'EN_DEVOLUCION' && c.camaDestino && c.camaDestino !== c.camaOrigen) {
      m.set(c.camaDestino, { ...base, role: 'destino' });
    }
  }
  return m;
}

export function mergeBeds(gammaBeds: Bed[], activeTickets: Ticket[], cleanings?: Map<string, CleaningInfo>, meals?: Map<string, MealsInfo>, cirugias?: Map<string, BedCirugiaOverlay>): Bed[] {
  const result = gammaBeds.map(b => ({ ...b }));
  // Ver bedsInUseByTickets: destinos + orígenes aún ocupados. El overlay del ticket tiene
  // prioridad sobre el de limpieza SOLO en esas camas.
  const ticketTouched = bedsInUseByTickets(activeTickets);
  for (const ticket of activeTickets) {
    const origin = result.find(b => b.label === ticket.origin);
    const dest   = ticket.destination ? result.find(b => b.label === ticket.destination) : null;
    switch (ticket.status) {
      case TicketStatus.WAITING_ROOM:
        keepPatientOnOrigin(origin, ticket); // el paciente no se movió aún → sigue en el origen
        if (dest) dest.status = BedStatus.PREPARATION;
        break;
      case TicketStatus.IN_TRANSIT:
        keepPatientOnOrigin(origin, ticket); // el paciente no se movió aún → sigue en el origen
        if (dest) dest.status = BedStatus.ASSIGNED;
        break;
      case TicketStatus.IN_TRANSPORT:
        // El traslado ya comenzó: el paciente sale de la cama origen. Copiamos su ficha
        // completa (dieta/ayuno/aislamiento/datos) a la cama destino —que sigue "Asignada",
        // NO ocupada— para que esos indicadores acompañen al paciente en tránsito en lugar de
        // desaparecer del mapa; y limpiamos el origen, dejándolo "En preparación".
        if (dest && origin) {
          copyPatientToBed(origin, dest);
          dest.patientName = ticket.patientName; // fallback por si el origin venía vacío
          dest.patientCode = dest.patientCode || ticket.patientCode; // si el origin venía vacío (HRA), habilita el reapply del enrich por patientCode
        }
        if (dest) dest.status = BedStatus.ASSIGNED;
        if (origin) {
          clearPatientFromBed(origin);
          origin.status = BedStatus.PREPARATION;
        }
        break;
      case TicketStatus.WAITING_CONSOLIDATION: {
        // Hasta que Admin consolide en PROGAL, Gamma todavía apunta el paciente a
        // la cama origen. Visualmente lo mostramos en destino: copiamos paciente +
        // enrich completo (fasting/dieta/diagnóstico/DNI) al destino, y limpiamos
        // TODO en el origen — sino la pill de ayuno y otros campos quedan fantasma.
        // Origen = PROGAL como fuente de verdad (ver progalStillHasTicketPatientOnOrigin):
        // si PROGAL ya inhabilitó/liberó/reasignó la cama origen, la respetamos y NO la
        // forzamos a "En preparación" (sino reaparecería como destino reutilizable). El
        // destino mantiene el TICKET como fuente de verdad.
        const originHasPatient = !!origin && progalStillHasTicketPatientOnOrigin(origin, ticket);
        if (dest && !origin && ticket.urgencia) {
          // URGENCIA / ingreso directo: no hay cama de origen en el mapa (el paciente viene de guardia).
          // Si PROGAL ya internó al paciente en la cama destino, MANDA PROGAL (nombre y código reales).
          // Mientras la cama no tenga ocupante se muestra el nombre que tipeó Coordinación, SIN código y
          // sin arrastrar el residual de un paciente anterior (la cama puede venir "En preparación").
          const progalYaLoInterno = dest.status === BedStatus.OCCUPIED && !!dest.patientName;
          if (!progalYaLoInterno) {
            clearPatientFromBed(dest);
            dest.patientName = ticket.patientName;
            dest.patientCode = ticket.patientCode;
          }
          dest.status = BedStatus.OCCUPIED;
        }
        if (dest && origin) {
          if (originHasPatient) copyPatientToBed(origin, dest);
          dest.status = BedStatus.OCCUPIED;
          dest.patientName = ticket.patientName; // usar el del ticket por si el origin venía vacío
          dest.patientCode = dest.patientCode || ticket.patientCode; // si el origin venía vacío (HRA), habilita el reapply del enrich por patientCode
        }
        if (origin && originHasPatient) {
          clearPatientFromBed(origin);
          origin.status = BedStatus.PREPARATION;
        }
        break;
      }
    }
  }

  // ── Overlay de limpieza (Opción B) ──────────────────────────────────────────
  // Una cama EFECTIVAMENTE "En preparación" (recién desocupada/sucia), que ningún
  // traslado la esté usando de verdad y que una azafata marcó limpia → se muestra
  // Disponible con el flag `cleaned`. "Pisa" visualmente a PROGAL (que es read-only).
  //
  // El gate mira `bed.status` (el MERGEADO, después de aplicar los tickets) y NO el crudo
  // de Gamma. No es un detalle: en "Esperando Consolidación" PROGAL todavía muestra al
  // paciente viejo en la cama origen (crudo = Ocupada) — por eso existe ese estado — y el
  // switch de arriba es el que la pasa a "En preparación". Con el gate sobre el crudo, la
  // marca de la azafata en esa cama no se veía nunca: el caso MÁS común del módulo. El
  // riesgo de "limpia sobre un ocupante nuevo" ya lo cubre el merge: si PROGAL reasignó la
  // cama a otro paciente, progalStillHasTicketPatientOnOrigin da false y el status mergeado
  // queda Ocupada → este if no entra.
  if (cleanings && cleanings.size) {
    for (let i = 0; i < result.length; i++) {
      const bed = result[i];
      const info = cleanings.get(bed.label);
      if (!info) continue;
      // Quién: el nombre del cambio de turno + la cuenta ("María Fernanda (Azafata, Piso 5)").
      const quien = info.operador ? `${info.operador} (${info.by})` : info.by;
      if (info.sucia) {
        // "Volver a En preparación": se pasó a limpia (o PROGAL ya la consolidó Disponible) y está sucia.
        if (bed.status === BedStatus.AVAILABLE && !ticketTouched.has(bed.label)) {
          bed.status = BedStatus.PREPARATION;
          bed.vueltaPreparacion = { by: quien, at: info.at };
        }
        continue;
      }
      if (bed.status === BedStatus.PREPARATION && !ticketTouched.has(bed.label)) {
        bed.status = BedStatus.AVAILABLE;
        bed.cleaned = true;
        bed.cleanedBy = quien;
        bed.cleanedAt = info.at;
      }
    }
  }

  // ── Overlay de cargas de menú (Nutrición) — LA COMANDA SIGUE AL PACIENTE ────
  // Las entradas del Map vienen keyeadas por la cama donde se CARGÓ cada fila. Si el
  // paciente se trasladó, sus cargas se muestran en la cama donde ESTÁ (el merge de
  // tickets ya le copió el patientCode a la cama destino, incluso en tránsito) y
  // desaparecen del label viejo — antes el platito quedaba en la cama vacía y cocina
  // llevaba la bandeja a la habitación equivocada.
  //
  // Puede haber transitoriamente MÁS de una entrada del mismo paciente (el titular
  // editado ya migró de cama en SP pero los acompañantes no, o el update optimista
  // escribió bajo la cama nueva mientras el poll aún trae la vieja): se fusionan slot a
  // slot — titular el más reciente por `at`, acompañantes concatenados sin repetir.
  //
  // Guard de reasignación intacto: una carga con patientCode solo se muestra donde ESE
  // paciente esté; si la cama tiene otro ocupante, no se adjunta.
  //
  // SOLO viajan las bandejas PENDIENTES. Las ENTREGADAS se quedan mostrándose en la
  // cama donde se sirvieron (su label de carga): mudar visualmente un pedido ya
  // cumplido le cambiaba la habitación al registro que cocina ya cerró — y en SP la
  // fila entregada nunca se movió (el PATCH 'reubicar' migra solo Status_D='Activo'),
  // así que la UI mentía respecto de la base.
  if (meals && meals.size) {
    // Dos índices sobre las entradas (keyeadas por (paciente, cama)): por paciente (en qué
    // camas cargó) y por cama (qué comandas viven en ese label, potencialmente de varios
    // pacientes — el ocupante actual + alguna vieja colgada del anterior).
    const labelsByPatient = new Map<string, string[]>();
    const byLabel = new Map<string, MealsInfo[]>();
    for (const info of meals.values()) {
      if (info.patientCode) {
        const arr = labelsByPatient.get(info.patientCode) ?? [];
        if (!arr.includes(info.label)) arr.push(info.label);
        labelsByPatient.set(info.patientCode, arr);
      }
      const la = byLabel.get(info.label) ?? [];
      la.push(info);
      byLabel.set(info.label, la);
    }
    // ¿En qué cama está HOY cada paciente con cargas? Si aparece en el mapa, reclama ahí.
    const claimedAt = new Map<string, string>();
    for (const bed of result) {
      if (bed.patientCode && labelsByPatient.has(bed.patientCode)) claimedAt.set(bed.patientCode, bed.label);
    }

    const infoFor = (bed: Bed): MealsInfo | undefined => {
      const claimed = bed.patientCode ? claimedAt.get(bed.patientCode) : undefined;
      if (claimed === bed.label) {
        const labels = labelsByPatient.get(bed.patientCode!)!;
        // Al reclamar, de las entradas cargadas en OTRA cama solo viajan las bandejas
        // PENDIENTES: una entregada ya se sirvió en la cama vieja, y mudarla acá le
        // cambiaba la habitación a un pedido ya cumplido (el bug de "me movió también el
        // desayuno que ya había entregado"). Lo cargado en ESTA cama entra completo:
        // una bandeja entregada en la cama actual se muestra acá, como siempre.
        // TODAS las bandejas viajan con el paciente, entregadas incluidas: el tenedor del mapa
        // responde "¿comió esta persona?", no "¿se sirvió algo en esta cama?". Antes las entregadas
        // se quedaban ancladas en la cama vieja y encendían el indicador en una cama ya vacía.
        // El registro de DÓNDE se sirvió no se pierde: la fila de la base conserva su cama_label.
        const parts: MealsInfo[] = [];
        for (const l of labels) {
          const info = meals.get(mealKey(bed.patientCode, l));
          if (info) parts.push(info);
        }
        return mergeMealParts(parts, bed.patientCode!, bed.label);
      }
      // Por label. Acá sólo quedan las cargas que NO tienen dueño presente en el mapa: si el
      // paciente está internado, TODAS sus bandejas (pendientes y entregadas) se muestran en su
      // cama actual por la rama de arriba, no en este label.
      const candidatos = byLabel.get(bed.label);
      if (!candidatos || candidatos.length === 0) return undefined;
      const kept: MealsInfo[] = [];
      for (const direct of candidatos) {
        // Paciente con código que SIGUE en el mapa (acá o en otra cama): sus bandejas ya viajaron
        // con él. Antes las entregadas se quedaban ancladas en este label y encendían el tenedor
        // sobre una cama vacía — el indicador es de la persona, no de la habitación.
        if (direct.patientCode && claimedAt.has(direct.patientCode)) continue;
        // Carga huérfana SIN código de paciente (fila vieja): se conserva (comportamiento previo).
        if (!direct.patientCode) kept.push(direct);
        // else: paciente CON código que ya NO figura en el mapa (ALTA/egreso) → se DESCARTA.
      }
      return mergeMealParts(kept, bed.patientCode ?? (kept[0]?.patientCode ?? ''), bed.label);
    };

    for (const bed of result) {
      const m = infoFor(bed);
      if (!m) continue;
      if (m.patientCode && bed.patientCode && m.patientCode !== bed.patientCode) continue;
      // Derivado del catálogo: un turno nuevo se adjunta solo, sin tocar esta línea.
      // Un slot cuenta si tiene titular O acompañantes (un acompañante puede comer aunque el
      // paciente esté en ayuno — 'nada por boca' es una dieta real).
      const slots: Partial<Record<MealSlot, MealSlotLoad>> = {};
      for (const { slot } of MEAL_SLOTS) {
        const s = m.slots[slot];
        if (s && (s.titular || s.acompanantes.length > 0)) slots[slot] = s;
      }
      if (Object.keys(slots).length > 0) {
        bed.meals = slots;
        // Cama sin ocupante mostrando bandejas (entregadas que quedaron acá, o la carga
        // huérfana de siempre): conservar a quién se le sirvió para el panel de comandas.
        if (!bed.patientName && m.patientName) bed.mealsPatientName = m.patientName;
      }
    }
  }

  // ── Overlay de traslados a cirugía (pill "Cx" + limbo del cambio de cama) ────
  // El Map viene keyed por label de cama: la cama_origen de cada operatoria VIVA lleva su
  // overlay (`role: 'origin'`) y, en EN_DEVOLUCION con cambio de cama, la cama_destino además
  // lleva el suyo (`role: 'destino'`). BedsView/CirugiasView leen `bed.cirugia.estado` para
  // pintar la pill Cx por color.
  //
  // Cambio de cama al volver de cirugía = la APP sostiene el destino hasta que la operatoria cierra.
  // El destino ya NO se elige: lo detecta el cron desde PROGAL (graba cama_destino). En EN_DEVOLUCION
  // con cama distinta: el paciente queda INSTALADO (Ocupada) en la cama DESTINO, con su enrich, y se
  // LIBERA la origen aunque Gamma la siga reportando Ocupada. Al cerrar (TOLERANCIA_EVALUADA) la operatoria
  // sale de la cola y el mapa vuelve a confiar en PROGAL. Sin cambio de cama (o antes de la
  // devolución) es solo la pill Cx: nadie se mueve, el paciente sigue en su cama.
  if (cirugias && cirugias.size) {
    // Dónde está HOY cada paciente (índice por código sobre el mapa ya mergeado, así incluye los
    // moves de tickets de más arriba). Es lo que permite que la pill siga a la PERSONA.
    const bedByPatientCode = new Map<string, Bed>();
    for (const bed of result) {
      const code = bed.patientCode ? String(bed.patientCode).trim() : '';
      if (code && !bedByPatientCode.has(code)) bedByPatientCode.set(code, bed);
    }

    // 1) Pill Cx: sigue al PACIENTE, no a la cama. Antes se pegaba por label a secas y quedaba
    //    colgada en la cama de origen para siempre — una operatoria abandonada marcaba una cama ya
    //    vacía (o peor, se la pegaba encima al paciente siguiente). Mismo criterio anti pill-fantasma
    //    que ya tenía la marca `goingToSurgery`, que sí está keyed por paciente.
    for (const bed of result) {
      const info = cirugias.get(bed.label);
      if (!info) continue;
      const cxCode  = info.pacienteCodigo ? String(info.pacienteCodigo).trim() : '';
      const bedCode = bed.patientCode ? String(bed.patientCode).trim() : '';
      // Sin código de paciente en la operatoria no hay con qué discriminar → comportamiento previo.
      if (!cxCode) { bed.cirugia = info; continue; }
      if (bedCode) {
        if (bedCode === cxCode) { bed.cirugia = info; continue; } // su paciente sigue acá → pill correcta
        // La ocupa OTRO → no es su cama (sin pill). Si la operatoria SALIÓ de esta cama, se marca para que
        // BedsView lo informe (ya no bloquea: el candado es por paciente).
        if (info.role === 'origin' && info.camaOrigen === bed.label) bed.cirugiaBloqueante = info;
        continue;
      }
      // Cama SIN ocupante. Puede ser el paciente en quirófano (Gamma liberó la cama) o una
      // operatoria zombi. Se sostiene sólo si el paciente no aparece en otra cama y la operatoria
      // sigue fresca: si hace días que no se mueve, está abandonada y no debe marcar nada.
      if (bedByPatientCode.has(cxCode)) continue;     // está internado en OTRA cama → la pill va allá
      if (cirugiaOverlayStale(info)) continue;
      bed.cirugia = info;
    }

    // 1b) El paciente se movió de cama (PROGAL lo reasignó, o un traslado ya lo mudó): la pill lo
    //     acompaña a donde esté, en vez de quedarse en la cama_origen que ya no es suya.
    for (const info of cirugias.values()) {
      const cxCode = info.pacienteCodigo ? String(info.pacienteCodigo).trim() : '';
      if (!cxCode) continue;
      const target = bedByPatientCode.get(cxCode);
      if (target && !target.cirugia) target.cirugia = info;
    }
    // 2) Move del cambio de cama (hay una entrada 'destino' por operatoria en limbo).
    for (const [label, info] of cirugias) {
      if (info.role !== 'destino') continue;          // 'destino' solo existe con cambio de cama en la vuelta
      if (ticketTouched.has(label)) continue;         // si un traslado ya usa esa cama, manda el traslado
      const dest = result.find(b => b.label === label);
      if (!dest) continue;
      // No pisar un ocupante REAL distinto en la cama destino (PROGAL ya la reasignó a otro).
      if (dest.status === BedStatus.OCCUPIED && dest.patientCode && info.pacienteCodigo &&
          String(dest.patientCode).trim() !== String(info.pacienteCodigo).trim()) continue;
      const origin = result.find(b => b.label === info.camaOrigen);
      // El origen se vacía SOLO si Gamma sigue mostrando a NUESTRO paciente ahí (sino ya lo liberó
      // o reasignó → lo respetamos y no lo pisamos, igual que progalStillHasTicketPatientOnOrigin).
      const originIsOurs = !!origin && origin.status === BedStatus.OCCUPIED &&
        (!info.pacienteCodigo || !origin.patientCode ||
         String(origin.patientCode).trim() === String(info.pacienteCodigo).trim());
      if (origin && originIsOurs) copyPatientToBed(origin, dest);
      dest.patientName = dest.patientName || info.pacienteNombre || '';
      dest.patientCode = dest.patientCode || info.pacienteCodigo || '';
      // EN_DEVOLUCION ("Regreso de cirugía") es el último paso físico: desde el 20/08 no existe "Recibida".
      // El paciente YA está en la cama nueva → se muestra INSTALADO (Ocupada, con sus datos y la pill Cx de
      // "Iniciar dieta"). Hasta el 13/11/2026 quedaba "Asignada — traslado en curso" hasta "Iniciar dieta"
      // (horas: mediana 1,5 h), aunque PROGAL ya lo tuviera ahí. Era un resto del flujo con "Recibida"
      // (Regreso = llegando → Asignada; Recibida = recibido → Ocupada). Caso 13/11: MAIOLA y SIMONATO,
      // pasados a UTI en PROGAL durante la cirugía, figuraban internados en quirófano y "desaparecieron" de
      // su cama al marcar el regreso. Al cerrar con "Iniciar dieta" la operatoria sale del overlay y vuelve a
      // mandar PROGAL.
      dest.status = BedStatus.OCCUPIED;
      dest.cirugia = info;
      if (origin && originIsOurs) {
        clearPatientFromBed(origin);
        origin.status = BedStatus.PREPARATION;
        origin.cirugia = undefined;                   // el overlay se fue con el paciente a la cama nueva
      }
    }
  }

  return result;
}

const POLL_BEDS_MS        = 60_000;  // beds: poll every 60s (tickets ahora van por Realtime, ver efecto de polling)
// Traslados: van por Realtime (sin poll). Red de seguridad: refetch cada 5 min (con ETag casi siempre es un
// 304 de ~1 KB) por si se perdió un evento, y reintento con espera creciente si el GET falla.
const POLL_TICKETS_SAFETY_MS = 5 * 60_000;
const TICKETS_RETRY_MS       = [5_000, 15_000, 30_000, 60_000];

// Costos (13/11/2026, ver lib/visibilidad.ts): con la pestaña oculta no se pollea ni se refetchea por
// Realtime (salvo traslados, que disparan el ding). Al volver, el catch-up trae TODO si la ausencia fue
// de al menos AUSENCIA_CATCHUP_MS (el socket pudo morir en background, sobre todo en el celular); si fue
// más corta, solo lo que llegó por Realtime mientras tanto. El foco sin cambio de visibilidad (en desktop,
// pasar de una ventana a otra) ya no refetchea todo cada vez: como mucho una vez cada FOCO_CATCHUP_MS.
const AUSENCIA_CATCHUP_MS = 30_000;
const FOCO_CATCHUP_MS     = 5 * 60_000;
// Campanita: llega por Realtime (tabla notificaciones). Este poll es solo el respaldo, y solo a la vista.
const NOTIF_RESPALDO_MS   = 5 * 60_000;
// Resync de rol/sectores (/api/me). El server cachea el rol 5 min, así que pedirlo cada 60 s no lo
// hacía más fresco. Corre también oculta (6 por hora): la foto de sectores del push depende de esto.
const SYNC_ROL_MS         = 10 * 60_000;
// Heartbeat del push al volver a primer plano: como mucho uno por hora (antes, en cada vuelta).
const TOUCH_PUSH_MIN_MS   = 60 * 60_000;
// Edad máxima del mapa para el origen automático: espejo de MAPA_EDAD_MAX_MS de api/ticket-origen.ts
// (el servidor rechaza un mapa más viejo; no tiene sentido gastar un intento).
const MAPA_ORIGEN_MAX_MS  = 180_000;

/** Recursos con refetch por Realtime que se difieren mientras la pestaña está oculta. */
type RecursoDiferible = 'limpiezas' | 'comandas' | 'cirugia' | 'rutina' | 'marcas';

/** Human-readable labels for status transitions (for poll-based notifications) */
// Título de la notif de traslado NUEVO: "Ingreso" si el paciente entra desde Sala de Espera
// (workflow ITR_TO_FLOOR), "Traslado" para el resto (interno / Ingreso a ITR). Pedido de Julieta 20/08.
const newTicketTitle = (workflow?: string | null): string =>
  workflow === 'ITR_TO_FLOOR' ? 'Nueva Solicitud de Ingreso' : 'Nueva Solicitud de Traslado';

function statusChangeLabel(_from: string, to: string): { title: string } | null {
  // Guard anti-retroceso: un poll stale (read-after-write de SP) puede reportar una
  // transición HACIA ATRÁS en el workflow (ej. COMPLETED→WAITING_CONSOLIDATION). Eso no
  // es un evento real → no generar notif espuria. REJECTED es terminal: no entra al rank,
  // así que cancelar desde cualquier estado nunca se suprime.
  const rank: Record<string, number> = {
    [TicketStatus.WAITING_ROOM]: 0,
    [TicketStatus.IN_TRANSIT]: 1,
    [TicketStatus.IN_TRANSPORT]: 2,
    [TicketStatus.WAITING_CONSOLIDATION]: 3,
    [TicketStatus.COMPLETED]: 4,
  };
  const rFrom = rank[_from];
  const rTo   = rank[to];
  if (rFrom !== undefined && rTo !== undefined && rTo < rFrom) return null;
  switch (to) {
    case TicketStatus.IN_TRANSIT:             return { title: 'Habitacion Lista' };
    case TicketStatus.IN_TRANSPORT:           return { title: 'Traslado en Curso' };
    case TicketStatus.WAITING_CONSOLIDATION:  return { title: 'Paciente en habitación' };
    case TicketStatus.COMPLETED:              return { title: 'Traslado Consolidado' };
    case TicketStatus.REJECTED:               return { title: 'Traslado Cancelado' };
    default: return null;
  }
}

/**
 * Timestamp del evento real del ticket (no "ahora" del cliente).
 * Hace que la hora en el dropdown refleje cuándo se generó el cambio en el server,
 * no cuándo el polling lo detectó.
 */
function timestampOfTicketEvent(t: Ticket): string {
  const iso =
      t.status === TicketStatus.IN_TRANSIT             ? t.cleaningDoneAt
    : t.status === TicketStatus.IN_TRANSPORT           ? t.transportStartedAt
    : t.status === TicketStatus.WAITING_CONSOLIDATION  ? t.receptionConfirmedAt
    : t.status === TicketStatus.COMPLETED              ? t.completedAt
    : t.status === TicketStatus.REJECTED               ? t.completedAt
    : t.createdAt;
  const d = iso ? new Date(iso) : new Date();
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
const WARNING_MINUTES     = 15;
const TOKEN_KEY           = 'mediflow_token';
const USER_KEY            = 'mediflow_user';
const OPERADOR_KEY        = 'mediflow_operador'; // nombre del operador de sesión (cuentas compartidas)
const GEO_KEY             = 'mediflow_geo';
const GEO_CACHE_TTL       = 30 * 60_000; // 30 min — reuso de la última posición sin re-pedir permiso

type GeoCoords = { lat: number; lng: number };
type GeoRef = React.MutableRefObject<{ coords: GeoCoords | null; ts: number }>;

// Lee la última geo válida persistida (sobrevive recargas/deploys), si está vigente.
function readPersistedGeo(): { coords: GeoCoords; ts: number } | null {
  try {
    const raw = localStorage.getItem(GEO_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as { lat: number; lng: number; ts: number };
    if (typeof p?.lat !== 'number' || typeof p?.lng !== 'number' || typeof p?.ts !== 'number') return null;
    if (Date.now() - p.ts >= GEO_CACHE_TTL) return null;
    return { coords: { lat: p.lat, lng: p.lng }, ts: p.ts };
  } catch { return null; }
}

function writePersistedGeo(coords: GeoCoords): void {
  try { localStorage.setItem(GEO_KEY, JSON.stringify({ ...coords, ts: Date.now() })); } catch { /* ignore */ }
}

// Estado del permiso de geolocalización. 'unknown' si el browser no soporta la
// Permissions API para geolocation (ej. Safari/iOS) → lo tratamos como NO concedido
// para no disparar prompts en background.
async function geoPermissionState(): Promise<'granted' | 'prompt' | 'denied' | 'unknown'> {
  try {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) return 'unknown';
    const status = await navigator.permissions.query({ name: 'geolocation' as PermissionName });
    return status.state as 'granted' | 'prompt' | 'denied';
  } catch { return 'unknown'; }
}

// Geo SIN prompt: ref en memoria → localStorage. Nunca llama getCurrentPosition.
function geoNoPrompt(ref: GeoRef): GeoCoords | null {
  const now = Date.now();
  if (ref.current.coords && now - ref.current.ts < GEO_CACHE_TTL) return ref.current.coords;
  const p = readPersistedGeo();
  if (p) { ref.current = { coords: p.coords, ts: p.ts }; return p.coords; } // hidrata el ref tras un remount
  return null;
}

// Único punto que dispara el prompt del browser. Persiste lo obtenido (ref + localStorage).
function requestFreshGeo(ref: GeoRef): Promise<GeoCoords | null> {
  return new Promise<GeoCoords | null>(resolve => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(
      pos => {
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        ref.current = { coords, ts: Date.now() };
        writePersistedGeo(coords);
        resolve(coords);
      },
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  });
}

export const useHospitalState = () => {

  // ── Session init ─────────────────────────────────────────────────────────────
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    const saved = localStorage.getItem(USER_KEY);
    return saved ? JSON.parse(saved) : null;
  });
  // Siempre apunta al currentUser más nuevo — lo lee el poll de resync de rol sin
  // meter currentUser en las deps del efecto (evita reiniciar el interval en cada render).
  const currentUserRef = useRef(currentUser);
  currentUserRef.current = currentUser;

  // Operador de sesión (cuentas compartidas): el nombre de la persona real, texto libre. Persiste
  // en localStorage hasta el "cambio de turno". Todas las transacciones se registran a su nombre
  // (Fase 2). `needsIdentification` bloquea la app hasta que se ingrese, si el rol lo exige.
  const [operador, setOperadorState] = useState<string | null>(() => localStorage.getItem(OPERADOR_KEY));
  const operadorRef = useRef(operador);
  operadorRef.current = operador;
  const setOperador = useCallback((name: string) => {
    const n = String(name ?? '').trim();
    if (!n) return;
    setOperadorState(n);
    localStorage.setItem(OPERADOR_KEY, n);
  }, []);
  // Cambio de turno: limpia el operador → la app vuelve a pedir el nombre (sin desloguear).
  const cambioTurno = useCallback(() => {
    setOperadorState(null);
    localStorage.removeItem(OPERADOR_KEY);
  }, []);
  // Responsable de la operación para la columna `operador`: el operador de sesión (cuenta
  // compartida) o, si el rol no requiere identificación, el nombre de la cuenta. Se manda en cada write.
  const getOperador = useCallback(() => operadorRef.current || currentUserRef.current?.name || '', []);

  // Solapa activa dentro de Operativa. Vive ACÁ y no en RequestsView porque es destino de
  // navegación: al tocar el toast de un ticket, App.tsx hace setCurrentView('REQUESTS'), y si el
  // usuario ya estaba parado en Operativa/Limpiezas eso NO produce cambio de estado → la
  // notificación se vería muerta. Con el estado acá se puede forzar la solapa junto con la vista.
  const [operativaSubview, setOperativaSubview] = useState<OperativaSubview>('traslados');

  const [currentView, setCurrentView] = useState<ViewMode>(() => {
    const saved = localStorage.getItem(USER_KEY);
    if (saved) {
      const user = JSON.parse(saved) as User;
      // Vista inicial = primer módulo accesible del rol. Mapea Acceso_RT a ViewMode.
      // Si el user (legacy) no tiene `modules`, default HOME.
      const modules = (user.modules ?? []) as RoleModule[];
      if (modules.includes('Home')) return 'HOME';
      if (modules.includes('Operativa')) return 'REQUESTS';
      if (modules.includes('Mapa de Camas')) return 'BEDS';
      if (modules.includes('Historial')) return 'HISTORY';
      // Limpiezas dejó de ser vista propia: es una solapa de Operativa. Un rol que SOLO
      // tenga 'Gestion Limpieza' aterriza en Operativa; la solapa la abre el efecto de rol.
      if (modules.includes('Gestion Limpieza')) return 'REQUESTS';
      // Lo mismo el Camillero de cirugía ('Gestion Cirugia'): entra a Operativa → Cirugías.
      if (modules.includes('Gestion Cirugia')) return 'REQUESTS';
      if (modules.includes('Gestion Comandas')) return 'COMANDAS';
    }
    return 'HOME';
  });

  const [activeRole, setActiveRole] = useState<Role>(() => {
    const saved = localStorage.getItem(USER_KEY);
    return saved ? (JSON.parse(saved).role as Role) : Role.ADMISSION;
  });

  // ── Token state ───────────────────────────────────────────────────────────────
  const [token, setToken]                 = useState<string | null>(() => localStorage.getItem(TOKEN_KEY));
  const [tokenExpirySoon, setExpirySoon]  = useState(false);
  const [tokenMinutesLeft, setMinutesLeft]= useState(() => getTokenMinutesLeft(localStorage.getItem(TOKEN_KEY)));

  // ── Permiso de notificaciones del navegador ─────────────────────────────────
  // Un permiso en 'denied' (un clic en "Bloquear", o el auto-bloqueo de Chrome tras varios
  // descartes) deja al usuario mudo EN SILENCIO: subscribeToPush no corre ni al montar ni al
  // loguear, y hasta ahora NADA en la UI lo decía. Medido en PROD (05/08/2026): 5 usuarios de
  // Admisión con cientos de traslados creados y CERO suscripción push — trabajaban convencidos
  // de tener las notificaciones activas. Exponer el estado es lo que habilita el banner de
  // App.tsx; sin eso cualquier otro arreglo del push se vuelve a degradar solo y en silencio.
  const [notificationPermission, setNotificationPermission] =
    useState<NotificationPermission | 'unsupported'>(() =>
      typeof window !== 'undefined' && 'Notification' in window
        ? window.Notification.permission
        : 'unsupported',
    );

  // El permiso puede cambiar FUERA de la app (candado de la barra de direcciones, ajustes del SO).
  // Ese cambio no dispara ningún evento confiable en todos los browsers, así que se re-lee al
  // volver a foreground: alcanza para que el banner desaparezca solo cuando lo destraban.
  useEffect(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    const sync = () => {
      if (document.visibilityState === 'visible') setNotificationPermission(window.Notification.permission);
    };
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  // Pide el permiso y suscribe, desde un gesto explícito del usuario (botón del banner).
  // Devuelve el estado resultante para que la UI sepa si además tiene que explicar cómo
  // destrabarlo: con 'denied' el navegador ignora requestPermission() sin siquiera preguntar,
  // y la única salida es el candado de la barra de direcciones.
  const enableNotifications = useCallback(async (): Promise<NotificationPermission | 'unsupported'> => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    let perm = window.Notification.permission;
    if (perm === 'default') {
      try { perm = await window.Notification.requestPermission(); } catch { /* ignora */ }
    }
    setNotificationPermission(perm);
    const u = currentUserRef.current;
    const tk = localStorage.getItem(TOKEN_KEY);
    if (perm === 'granted' && tk && u?.id) {
      try {
        const { subscribeToPush } = await import('../lib/pushSubscription');
        await subscribeToPush(tk, u.id, u.roleName ?? u.role, u.assignedAreas ?? [], u.sede);
      } catch { /* el alta se reintenta al montar */ }
    }
    return perm;
  }, []);

  // Re-suscribe a Web Push en cada apertura/restauración de sesión (mount), NO solo en el login.
  // Sin esto un F5 / relanzar la PWA no regenera la sub, así que una sub borrada por el server
  // (p.ej. 403 por VAPID viejo) no volvería hasta un re-login real — y los tokens duran ~10 años.
  // También hace de heartbeat (refresca last_seen → la sub no caduca). NO pide permiso acá (eso
  // requiere gesto del usuario): solo re-suscribe si YA está concedido; si no, lo pide el banner.
  // subscribeToPush regenera la sub si su VAPID no matchea el actual.
  useEffect(() => {
    const u = currentUser, tk = token;
    if (!tk || !u?.id) return;
    if (!('Notification' in window)) return;
    setNotificationPermission(window.Notification.permission);
    if (window.Notification.permission !== 'granted') return;
    import('../lib/pushSubscription').then(({ subscribeToPush }) => {
      subscribeToPush(tk, u.id, u.roleName ?? u.role, u.assignedAreas ?? [], u.sede);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // Depende también de sectores y rol: la suscripción guarda una FOTO de ambos (push-subscribe),
    // así que cuando syncSessionRole los refresca hay que regrabarla en el acto. Sin esto el cambio
    // del ABM esperaba a la próxima apertura de la app para tener efecto.
  }, [token, currentUser?.id, currentUser?.roleName, (currentUser?.assignedAreas ?? []).join(';')]);

  // Check token expiry every minute
  useEffect(() => {
    const check = () => {
      const t    = localStorage.getItem(TOKEN_KEY);
      const mins = getTokenMinutesLeft(t);
      setMinutesLeft(mins);
      setExpirySoon(mins > 0 && mins <= WARNING_MINUTES);
      if (t && mins <= 0) handleLogout(); // auto-logout cuando expira
    };
    check();
    const id = setInterval(check, 60_000);
    return () => clearInterval(id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // ── authFetch — agrega Authorization header en todos los requests ─────────────
  // Adicionalmente intercepta 403 con `error: 'location_blocked'` (del wrapper
  // La validación de ubicación NO corre per-request. Tiene su propia cadencia:
  // un useEffect dispara /api/validate-location cada 5 min. Si falla → logout.
  // Esto evita kicks por flake (multi-WAN, geo basura, cache stale entre instances)
  // mientras preserva la garantía "user que se va del hospital es expulsado" con
  // ventana de máximo 5 min.
  //
  // Igual mantenemos detección de 403 location_blocked acá por si algún endpoint
  // legacy o futuro lo dispara — no rompe nada y dispara el logout correcto.
  const authFetch = useCallback(async (url: string, options?: RequestInit): Promise<Response> => {
    const t = localStorage.getItem(TOKEN_KEY);

    const res = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(t ? { Authorization: `Bearer ${t}` } : {}),
        ...(options?.headers ?? {}),
      },
    });
    // Detección de ubicación bloqueada server-side.
    // Usamos res.clone() para no consumir el body original — el caller puede
    // procesar la response normalmente después.
    if (res.status === 403) {
      try {
        const cloned = res.clone();
        const data = await cloned.json();
        if (data?.error === 'location_blocked') {
          setLoginError(
            data?.reason ??
            'Tu ubicación cambió. Volvé a ingresar desde un lugar autorizado.'
          );
          handleLogout();
        }
      } catch { /* response sin body JSON, ignorar */ }
    }
    return res;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── App state ─────────────────────────────────────────────────────────────────
  const [sortConfig, setSortConfig]                = useState<SortConfig>({ key: 'createdAt', direction: 'desc' });
  const [requestsSearchTerm, setRequestsSearchTerm]= useState('');
  const [notifications, setNotifications]          = useState<Notification[]>([]);
  const [notificationHistory, setNotificationHistory] = useState<Notification[]>([]); // historial 24h desde SP (campanita)
  const [toasts, setToasts]                        = useState<{ id: string; notification: Notification }[]>([]);
  const [loginEmail, setLoginEmail]                = useState('');
  const [loginPass, setLoginPass]                  = useState('');
  const [loginError, setLoginError]                = useState('');
  const [loginLoading, setLoginLoading]            = useState(false);
  const [bedsLoading, setBedsLoading]              = useState(false);
  const [bedsError, setBedsError]                  = useState<string | null>(null);
  const [ticketActionLoading, setTicketActionLoading] = useState(false);
  const writingRef = React.useRef(false); // block polls during SP writes
  // Igual que writingRef pero para comandas: al pasar meals de poll a Realtime, un refetch
  // gatillado por un evento ajeno puede pisar un optimista en vuelo (fila sin spItemId todavía).
  // Es un CONTADOR (no booleano): cada mutación lo incrementa al empezar y lo decrementa ~1s
  // después de la respuesta. Con mutaciones encadenadas, un release temprano no baja el guard
  // mientras otra sigue en vuelo. El refetch Realtime se re-agenda mientras sea > 0.
  const mealsWritingRef = React.useRef(0);
  // Lock anti doble-click por ticket (ver createActionLock). Instancia estable por sesión:
  // un 2º click sincrónico ve el lock en el acto — un guard por estado de React no alcanza.
  const runTicketActionRef = React.useRef<ReturnType<typeof createActionLock> | undefined>(undefined);
  if (!runTicketActionRef.current) runTicketActionRef.current = createActionLock();
  const runTicketAction = runTicketActionRef.current;
  const ticketsEtagRef = React.useRef<string | null>(null); // ETag for smart polling
  const prevTicketSnapshotRef = React.useRef<Map<string, string>>(new Map()); // id → status for change detection
  const initialLoadDoneRef = React.useRef(false); // skip notifications on first load
  const appStartTimeRef = React.useRef(Date.now()); // suppress notifications for first 15s
  const bedsEtagRef = React.useRef<string | null>(null); // ETag for beds 304 support
  const soundCooldownRef = React.useRef(false); // prevent sound spam
  // Cache cliente de la última posición geo válida. Compartida entre login y
  // revalidación periódica. TTL 30 min — evita golpear navigator.geolocation
  // (y por ende el prompt de permiso del browser) en cada poll.
  const geoCacheRef = React.useRef<{ coords: { lat: number; lng: number } | null; ts: number }>({ coords: null, ts: 0 });
  const [rawBeds, setRawBeds]                      = useState<Bed[]>([]);
  // Espejo síncrono de rawBeds para fetchBeds: es un useCallback con deps [authFetch], así que leer el
  // estado `rawBeds` adentro veía SIEMPRE el [] inicial (los guards de mapa parcial nunca se activaban).
  const rawBedsRef = React.useRef<Bed[]>([]);
  rawBedsRef.current = rawBeds;
  // Desde cuándo vale el mapa de PROGAL que tenemos (ms, reloj local; 0 = no sabemos). /api/beds cachea 45s
  // y la llamada a Gamma puede tardar hasta 30s, así que una respuesta fresca (o un 304) es un mapa de hace
  // ≤90s. Una respuesta del cache "stale" (Gamma caído; puede tener minutos) lo pone en 0. Lo usa el origen
  // automático para no reubicar pedidos con un mapa viejo (hallazgo de QA del 20/10, v1.12.1).
  const rawBedsAtRef = React.useRef(0);
  // Desde cuándo Gamma viene mandando un mapa sospechosamente más chico (ver fetchBeds).
  const bedsShrinkSinceRef = React.useRef<number | null>(null);
  // Arranca VACÍO. Antes arrancaba con MOCK_TICKETS (25 traslados de prueba, todos Consolidados): si el
  // primer GET /api/tickets fallaba, la app se quedaba mostrando esos datos falsos — grilla "Sin resultados"
  // con un "Espera: 82m" inventado (el promedio de los mocks). Pasó en producción el 14/10/2026.
  const [tickets, setTickets]                      = useState<Ticket[]>([]);
  // Estado de la carga de traslados, para que la grilla distinga "cargando" / "no se pudo" / "no hay".
  const [ticketsLoaded, setTicketsLoaded]          = useState(false);
  const [ticketsError, setTicketsError]            = useState<string | null>(null);
  // Reintento con espera creciente cuando falla el GET (los tickets ya no se pollean: sin esto, un fallo
  // dejaba la grilla vacía hasta el próximo evento de Realtime, que puede tardar una hora).
  const ticketRetryRef = React.useRef<{ timer: ReturnType<typeof setTimeout> | null; attempt: number }>({ timer: null, attempt: 0 });
  const fetchTicketsRef = React.useRef<() => void>(() => {});
  // Histórico completo (incluye Consolidados/Cancelados viejos). NO se pollea: lo cargan
  // bajo demanda Monitor e Historial, que son las únicas vistas que lo necesitan.
  // Vacío = "todavía no se pidió"; ver `mergedTickets`.
  const [allTickets, setAllTickets]                = useState<Ticket[]>([]);
  const [allTicketsLoading, setAllTicketsLoading]  = useState(false);
  const allTicketsFetchedAtRef = React.useRef(0);    // anti-rebote al alternar de vista
  const allTicketsLoadedRef    = React.useRef(false); // ¿alguna vez se cargó? (para refreshAll)
  // Rango de fechas ACTIVO del histórico (ART, día local del dispositivo = ART en uso real).
  // Monitor e Historial lo manejan: al entrar arranca en "hoy" y cambiar las fechas dispara un
  // re-fetch SERVER-SIDE acotado (antes se traía TODO y se filtraba en el front → chocaba con el
  // cap de filas de Supabase y no traía nada). El fetch por rango vive acá (no en las vistas) para
  // conservar scopeTickets (recorte por rol) y el merge live-sobre-histórico.
  const isoTodayLocal = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const [historyRange, setHistoryRangeState] = useState<{ from: string; to: string }>(() => {
    const d = isoTodayLocal();
    return { from: d, to: d };
  });
  const historyRangeRef = React.useRef(historyRange); // espejo síncrono para fetchAllTickets/refresh
  const lastRangeKeyRef = React.useRef('');           // último rango efectivamente pedido (anti-rebote)
  const historySeqRef   = React.useRef(0);            // guarda anti-carrera: gana la respuesta más nueva
  // Limpiezas activas (overlay de 14.Limpiezas), key = label de cama. Se pollea como las
  // camas. closedCleaningsRef evita disparar el auto-cierre más de una vez por registro.
  const [cleanings, setCleanings]                  = useState<Map<string, CleaningInfo>>(new Map());
  const closedCleaningsRef                         = React.useRef<Set<string>>(new Set());
  // Cargas de menú de Nutrición (overlay de 15.CargasDieta), key = label de cama.
  const [meals, setMeals]                          = useState<Map<string, MealsInfo>>(new Map());
  // Traslados a cirugía VIVOS (overlay "Cx"), key = uuid de la fila (fuente de verdad de la cola
  // de la solapa Cirugías). El overlay POR CAMA se deriva en `cirugiaByBed`. El índice único
  // parcial de la tabla garantiza UNA operatoria viva por cama_origen.
  const [cirugias, setCirugias]                    = useState<Map<string, CirugiaTraslado>>(new Map());
  // Cirugías completadas (paciente + internación), para la "Q" del mapa. Vienen con GET /api/cirugia.
  const [cirugiasCompletadas, setCirugiasCompletadas] = useState<CirugiaCompletada[]>([]);
  // Contador (como mealsWritingRef): protege el update optimista del refetch Realtime en vuelo.
  const cirugiasWritingRef                         = React.useRef(0);
  // Limpiezas de RUTINA ABIERTAS (overlay sobre camas ocupadas), key = label de cama.
  const [routineCleanings, setRoutineCleanings]    = useState<Map<string, RoutineCleaningInfo>>(new Map());
  // Marcas "va a cirugía" ACTIVAS (flag de Admisión), key = patientCode → SIGUE al paciente.
  const [cirugiaMarcas, setCirugiaMarcas]          = useState<Map<string, CirugiaMarcaInfo>>(new Map());
  const cirugiaMarcasWritingRef                    = React.useRef(0);
  // Refetches de Realtime que llegaron con la pestaña oculta: se hacen al volver (ver AUSENCIA_CATCHUP_MS).
  const pendientesOcultaRef                        = React.useRef<Set<RecursoDiferible>>(new Set());
  // Intents optimistas EN VUELO de la marca "va a cirugía", keyed por PACIENTE. Valor = la marca
  // (intención MARCAR) o `null` (intención DESMARCAR). Un refetch nunca revierte un intent pendiente:
  // así el toggle no "rebota" cuando la base todavía no refleja la última acción (read-lag). Cada
  // intent se suelta en fetchCirugiaMarcas apenas el server coincide con él.
  const pendingMarcasRef                           = React.useRef<Map<string, CirugiaMarcaInfo | null>>(new Map());

  // Snapshot del enrich por patientCode — se actualiza en cada fetchBeds con los beds
  // cuyo enriched===true. Permite que la pill de ayuno/dieta/diagnóstico "siga" al
  // paciente cuando se mueve de cama y el cron aún no procesó su nueva ubicación.
  // useRef porque mutamos en cada poll sin querer disparar re-renders extra.
  const patientEnrichMapRef = useRef<Map<string, PatientEnrichSnapshot>>(new Map());

  // Overlay de cirugía POR CAMA (igual que `cleanings`: Map<label, …> que consume mergeBeds).
  // De cada operatoria NO terminal: cama_origen → overlay (role 'origin'); si el cron ya detectó un
  // destino distinto (cama_destino), además cama_destino → overlay (role 'destino'). Las terminales
  // (TOLERANCIA_EVALUADA/CANCELADO) no entran (fetchCirugias solo trae las vivas).
  const cirugiaByBed = useMemo(() => buildCirugiaByBed(cirugias.values()), [cirugias]);

  const beds = useMemo(() => {
    const active = tickets.filter(t => t.status !== TicketStatus.COMPLETED && t.status !== TicketStatus.REJECTED);
    const merged = mergeBeds(rawBeds, active, cleanings, meals, cirugiaByBed);
    const withEnrich = reapplyEnrichFromMap(merged, patientEnrichMapRef.current);
    // Overlay de limpieza de RUTINA (camas ocupadas): solo un flag/indicador, NO cambia el estado
    // de la cama (a diferencia de la limpieza terminal de `cleanings`).
    if (routineCleanings.size) {
      for (const bed of withEnrich) {
        const rc = routineCleanings.get(bed.label);
        if (!rc) continue;
        bed.routineCleaningActive = true;
        bed.routineCleaningId = rc.id;
        bed.routineCleaningBy = rc.by;
        bed.routineCleaningAt = rc.at;
      }
    }
    // Overlay de MARCA "va a cirugía" de Admisión (cirugia_marcas ACTIVA), keyed por PACIENTE →
    // SIGUE al paciente arrastrando cambios de cama no consolidados (corre DESPUÉS del move/enrich).
    // Gate patientCode && patientName = anti pill-fantasma sobre cama recién liberada con código
    // residual de Gamma. Si ya hay operatoria Cx viva sobre la cama, el flag es redundante (skip).
    if (cirugiaMarcas.size) {
      for (const bed of withEnrich) {
        if (!bed.patientCode || !bed.patientName) continue;
        if (bed.cirugia) continue;
        const mk = cirugiaMarcas.get(bed.patientCode);
        if (!mk) continue;
        bed.goingToSurgery = true;
        bed.goingToSurgeryMarkId = mk.id;
        bed.goingToSurgeryBy = mk.by;
        bed.goingToSurgeryAt = mk.at;
      }
    }
    // "Q" de quirúrgico pendiente de su cirugía (lib/cirugiaQ.ts): va AL FINAL porque depende de la pill
    // Cx (cirugiaByBed) y de la marca de Admisión (cirugiaMarcas), que se aplican arriba.
    for (const bed of withEnrich) {
      bed.quirurgicoPendiente = mostrarQ(bed, bedEventKey(bed) || undefined, cirugiasCompletadas) || undefined;
    }
    return withEnrich;
  }, [rawBeds, tickets, cleanings, meals, cirugiaByBed, routineCleanings, cirugiaMarcas, cirugiasCompletadas]);

  // Cama de origen → ticket activo que la bloquea (para avisar en los modales ANTES de enviar), y
  // tickets huérfanos: su paciente ya no está en la cama de origen según PROGAL (marcados en Operativa).
  // Los huérfanos se calculan contra las camas CRUDAS: mergeBeds pinta al paciente del ticket sobre el
  // origen en algunos estados. Ver lib/originBed.ts.
  const activeTicketByOrigin = useMemo(() => activeTicketsByOrigin(tickets), [tickets]);
  const orphanTickets = useMemo(() => findOrphanTickets(tickets, rawBeds), [tickets, rawBeds]);

  // Derive isolatedBeds (bed labels) directly from the enrich. Los aislamientos vienen
  // de PROGAL en `bed.isolations` y "siguen" al paciente como el resto del enrich
  // (mergeBeds copia/limpia ENRICH_FIELDS al mover de cama), así que basta con marcar
  // las camas que tienen al menos un aislamiento activo.
  const isolatedBeds = useMemo(() => {
    const set = new Set<string>();
    for (const bed of beds) {
      if (bed.isolations && bed.isolations.length > 0) set.add(bed.label);
    }
    return set;
  }, [beds]);

  // ── Data fetchers ─────────────────────────────────────────────────────────────
  const fetchBeds = useCallback(async (force = false) => {
    setBedsLoading(true);
    // NO limpiamos bedsError acá: si limpiáramos al inicio de cada poll, el cartel
    // parpadearía cada ciclo. Se limpia solo cuando una respuesta llega OK (éxito real)
    // y se setea en cada rama de falla con un código de debug para soporte.
    try {
      const headers: Record<string, string> = {};
      if (!force && bedsEtagRef.current) headers['If-None-Match'] = bedsEtagRef.current;

      const r = await authFetch('/api/beds', { headers });
      if (r.status === 401) { handleLogout(); return; }
      if (r.status === 304) { setBedsError(null); rawBedsAtRef.current = Date.now() - 90_000; return; } // sin cambios = saludable
      if (!r.ok) { setBedsError(`HTTP ${r.status}`); return; } // mantiene data previa

      const etag = r.headers.get('etag');

      const data = await r.json();
      if (data.error) { setBedsError(`API: ${String(data.error)}`); return; }

      if (Array.isArray(data.beds) && data.beds.length > 0) {
        const prev = rawBedsRef.current;
        // Mapa al que le falta un sector ENTERO (lo marca /api/beds; 27/10/2026): con uno anterior, se conserva.
        // Sin anterior (recién abierta la app) se usa igual, pero queda como no confiable (rawBedsAtRef = 0, ver
        // abajo) y la grilla se ubica con el sector guardado en cada traslado.
        const faltan: string[] = Array.isArray(data.partial) ? data.partial : [];
        if (faltan.length && prev.length) {
          setBedsError(`PARCIAL: Progal no mandó ${faltan.join(', ')} — se mantiene el mapa anterior`);
          return;
        }
        // Skip partial failures (all beds available when we know some are occupied)
        const hasOccupied = data.beds.some((b: any) => b.status === 'Ocupada' || b.status === 'En preparación' || b.status === 'Inhabilitada');
        if (!hasOccupied && prev.some(b => b.status === BedStatus.OCCUPIED)) {
          setBedsError('PARCIAL: Progal devolvió todas las camas libres — se mantiene el mapa anterior');
          return; // Gamma partial failure — keep previous data (sin guardar el ETag: el próximo poll re-pide)
        }
        // Mapa PARCIAL (no vacío pero incompleto): si se achica más de un 20% contra el anterior, se
        // mantiene el anterior; si el mapa chico se sostiene 3 min seguidos, se acepta (baja real de
        // camas). Regla en lib/bedsGuard.ts; /api/beds la aplica inline. El 14/10/2026 un mapa parcial vació la grilla de
        // Coordinación: sin la cama no se puede ubicar el traslado en un sector.
        const shrink = bedsShrinkDecision(prev.length, data.beds.length, bedsShrinkSinceRef.current, Date.now());
        bedsShrinkSinceRef.current = shrink.since;
        if (!shrink.accept) {
          setBedsError(`PARCIAL: Progal devolvió ${data.beds.length} de ${prev.length} camas — se mantiene el mapa anterior`);
          return; // sin guardar el ETag: un 304 dejaría el mapa trabado en el anterior
        }
        if (etag) bedsEtagRef.current = etag;
        // Actualizar el snapshot de enrich por paciente: solo donde el server marcó
        // enriched===true (aplicó enrich del cache). Guardamos también valores undefined
        // — sino la cancelación de un ayuno nunca limpiaría la entrada del mapa.
        for (const bed of data.beds as Bed[]) {
          if (bed.patientCode && bed.enriched === true) {
            patientEnrichMapRef.current.set(bed.patientCode, extractEnrichSnapshot(bed));
          }
        }
        setBedsError(faltan.length ? `PARCIAL: Progal no mandó ${faltan.join(', ')}` : null);
        // La ref se actualiza YA (no en el próximo render): dos fetchBeds en vuelo a la vez (poll + catch-up
        // de foco) comparaban el segundo mapa contra el [] viejo y un parcial se colaba como "primer load".
        rawBedsRef.current = data.beds;
        rawBedsAtRef.current = data.stale || r.headers.get('X-Beds-Stale') === '1' ? 0 : Date.now() - 90_000;
        setRawBeds(data.beds);
      } else if (rawBedsRef.current.length === 0) {
        // Respuesta OK pero sin camas y no tenemos data previa → Progal no devolvió nada.
        // Sin esto el mapa quedaba en blanco sin explicación (el caso que reportó el cliente).
        setBedsError('SIN_DATOS: Progal no devolvió camas');
      }
    } catch (e: any) {
      console.error('[fetchBeds] error:', e);
      setBedsError(`NETWORK: ${e?.message ?? 'fallo de red'}`);
    }
    finally { setBedsLoading(false); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authFetch]);

  // ── Limpiezas de azafata (overlay 14.Limpiezas) ───────────────────────────
  const fetchCleanings = useCallback(async () => {
    try {
      const r = await authFetch('/api/limpiezas');
      if (!r.ok) return; // mantiene el estado actual ante fallo transitorio
      const data = await r.json();
      const map = new Map<string, CleaningInfo>();
      for (const c of (data.cleanings ?? []) as any[]) {
        if (!c.bedLabel) continue;
        map.set(String(c.bedLabel), {
          by: String(c.by ?? ''), byId: String(c.byId ?? ''),
          at: String(c.at ?? ''), spItemId: String(c.spItemId ?? ''),
          operador: c.operador ? String(c.operador) : undefined, sucia: c.sucia === true,
        });
      }
      setCleanings(map);
    } catch { /* keep current */ }
  }, [authFetch]);

  // Azafata marca una cama "En preparación" como limpia (optimista + POST).
  const markBedClean = useCallback(async (bed: Bed) => {
    if (!bed?.label) return;
    const u = currentUser;
    const at = new Date().toISOString();
    setCleanings(prev => {
      const n = new Map(prev);
      // Si la activa era la marca de "volvió a preparación", el server la cierra y crea una limpieza nueva.
      const prevInfo = prev.get(bed.label);
      n.set(bed.label, { by: u?.name ?? '', byId: u?.id ?? '', at, operador: getOperador() || undefined,
        spItemId: prevInfo && !prevInfo.sucia ? prevInfo.spItemId : '' });
      return n;
    });
    try {
      const r = await authFetch('/api/limpiezas', {
        method: 'POST',
        body: JSON.stringify({
          bedLabel: bed.label, bedCode: bed.bedCode ?? '', roomCode: bed.roomCode ?? '',
          area: bed.area ?? '', userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(),
          version: APP_VERSION,
        }),
      });
      if (r.ok) {
        const data = await r.json().catch(() => ({} as any));
        if (data?.spItemId) setCleanings(prev => {
          // Re-agrega la entrada si un poll de fetchCleanings la pisó mientras el POST
          // viajaba (SP tarda en reflejar el alta) — sino la cama recién marcada parpadea.
          const cur = prev.get(bed.label);
          const n = new Map(prev);
          n.set(bed.label, cur
            ? { ...cur, spItemId: String(data.spItemId) }
            : { by: u?.name ?? '', byId: u?.id ?? '', at, spItemId: String(data.spItemId) });
          return n;
        });
      } else {
        setCleanings(prev => { const n = new Map(prev); n.delete(bed.label); return n; }); // rollback
      }
    } catch {
      setCleanings(prev => { const n = new Map(prev); n.delete(bed.label); return n; }); // rollback
    }
  }, [authFetch, currentUser]);

  // Cierra una limpieza (optimista + PATCH). reason: ANULADA (azafata deshizo, default) o
  // CONSOLIDADO (supervisor consolida contra PROGAL desde Gestión de Limpieza).
  const undoBedClean = useCallback(async (bedLabel: string, reason: 'ANULADA' | 'CONSOLIDADO' = 'ANULADA') => {
    const info = cleanings.get(bedLabel);
    setCleanings(prev => { const n = new Map(prev); n.delete(bedLabel); return n; });
    try {
      await authFetch('/api/limpiezas', {
        method: 'PATCH',
        body: JSON.stringify({ spItemId: info?.spItemId || undefined, bedLabel, reason, version: APP_VERSION }),
      });
    } catch { /* best-effort */ }
  }, [authFetch, cleanings]);

  // "Cancelar" una limpieza ACTIVA (marcada limpia, sin consolidar) con observación (permiso limpieza_rutina_cancelar,
  // 30/10/2026). La cama vuelve a verse como dice PROGAL; el server valida permiso y observación.
  const cancelarLimpieza = useCallback(async (bedLabel: string, observacion: string): Promise<{ ok: boolean; error?: string }> => {
    if (!can(currentUser, 'limpieza_rutina_cancelar')) return { ok: false, error: 'Tu rol no tiene permiso para cancelar limpiezas.' };
    if (!observacion.trim()) return { ok: false, error: 'La observación es obligatoria para cancelar.' };
    const info = cleanings.get(bedLabel);
    const u = currentUser;
    setCleanings(prev => { const n = new Map(prev); n.delete(bedLabel); return n; });
    try {
      const r = await authFetch('/api/limpiezas', {
        method: 'PATCH',
        body: JSON.stringify({ spItemId: info?.spItemId || undefined, bedLabel, reason: 'CANCELADA', observacion: observacion.trim(),
          userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION }),
      });
      if (!r.ok) {
        if (info) setCleanings(prev => { const n = new Map(prev); n.set(bedLabel, info); return n; });
        const err = await r.json().catch(() => ({} as any));
        return { ok: false, error: err?.error ?? `No se pudo cancelar (HTTP ${r.status}).` };
      }
      return { ok: true };
    } catch (e: any) {
      if (info) setCleanings(prev => { const n = new Map(prev); n.set(bedLabel, info); return n; });
      return { ok: false, error: e?.message ?? 'Error de red.' };
    }
  }, [authFetch, currentUser, cleanings]);

  // "Volver a En preparación" (permiso limpieza_revertir, 29/10/2026): la habitación se pasó a limpia y está sucia
  // (caso 517). Con la limpieza todavía sin consolidar, la anula; ya consolidada (PROGAL dice Disponible), deja la
  // marca SUCIA y el mapa la vuelve a mostrar En preparación hasta que la limpien de nuevo. El server la valida.
  const revertirLimpieza = useCallback(async (bed: Bed): Promise<{ ok: boolean; error?: string }> => {
    if (!can(currentUser, 'limpieza_revertir')) return { ok: false, error: 'Tu rol no tiene permiso para volver una habitación a "En preparación".' };
    const u = currentUser;
    const at = new Date().toISOString();
    const prevInfo = cleanings.get(bed.label);
    setCleanings(prev => { const n = new Map(prev); n.set(bed.label, { by: u?.name ?? '', byId: u?.id ?? '', at, spItemId: '', operador: getOperador() || undefined, sucia: true }); return n; });
    try {
      const r = await authFetch('/api/limpiezas', {
        method: 'POST',
        body: JSON.stringify({ revertir: true, bedLabel: bed.label, bedCode: bed.bedCode ?? '', roomCode: bed.roomCode ?? '', area: bed.area ?? '',
          userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION }),
      });
      const data = await r.json().catch(() => ({} as any));
      if (!r.ok) {
        setCleanings(prev => { const n = new Map(prev); if (prevInfo) n.set(bed.label, prevInfo); else n.delete(bed.label); return n; });
        return { ok: false, error: data?.error ?? `No se pudo (HTTP ${r.status}).` };
      }
      if (data?.spItemId) setCleanings(prev => { const n = new Map(prev); const cur = n.get(bed.label); if (cur?.sucia) n.set(bed.label, { ...cur, spItemId: String(data.spItemId) }); return n; });
      return { ok: true };
    } catch (e: any) {
      setCleanings(prev => { const n = new Map(prev); if (prevInfo) n.set(bed.label, prevInfo); else n.delete(bed.label); return n; });
      return { ok: false, error: e?.message ?? 'Error de red.' };
    }
  }, [authFetch, currentUser, cleanings]);

  // ── Limpiezas de RUTINA (camas ocupadas, ~2x/día): iniciar → finalizar ────
  const fetchRoutineCleanings = useCallback(async () => {
    try {
      const r = await authFetch('/api/limpiezas-rutina');
      if (!r.ok) return; // mantiene el estado actual ante fallo transitorio
      const data = await r.json();
      const map = new Map<string, RoutineCleaningInfo>();
      for (const x of (data.rutinas ?? []) as any[]) {
        if (!x.bedLabel) continue;
        map.set(String(x.bedLabel), {
          id: String(x.spItemId ?? ''), by: String(x.startedBy ?? ''),
          at: String(x.startedAt ?? ''), patientCode: String(x.patientCode ?? ''),
        });
      }
      setRoutineCleanings(map);
    } catch { /* keep current */ }
  }, [authFetch]);

  // Iniciar la limpieza de rutina de una cama ocupada (optimista + POST).
  const startRoutineCleaning = useCallback(async (bed: Bed) => {
    if (!bed?.label) return;
    const u = currentUser;
    const at = new Date().toISOString();
    setRoutineCleanings(prev => {
      const n = new Map(prev);
      n.set(bed.label, { id: prev.get(bed.label)?.id ?? '', by: u?.name ?? '', at, patientCode: bed.patientCode ?? '' });
      return n;
    });
    try {
      const r = await authFetch('/api/limpiezas-rutina', {
        method: 'POST',
        body: JSON.stringify({
          bedLabel: bed.label, bedCode: bed.bedCode ?? '', roomCode: bed.roomCode ?? '', area: bed.area ?? '',
          patientCode: bed.patientCode ?? '', patientName: bed.patientName ?? '',
          userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION,
        }),
      });
      if (r.ok) {
        const data = await r.json().catch(() => ({} as any));
        const rid = data?.rutina?.spItemId;
        if (rid) setRoutineCleanings(prev => {
          // Re-agrega el id real si un poll/realtime pisó la entrada optimista mientras el POST viajaba.
          const cur = prev.get(bed.label);
          const n = new Map(prev);
          n.set(bed.label, cur ? { ...cur, id: String(rid) } : { id: String(rid), by: u?.name ?? '', at, patientCode: bed.patientCode ?? '' });
          return n;
        });
      } else {
        setRoutineCleanings(prev => { const n = new Map(prev); n.delete(bed.label); return n; }); // rollback
      }
    } catch {
      setRoutineCleanings(prev => { const n = new Map(prev); n.delete(bed.label); return n; }); // rollback
    }
  }, [authFetch, currentUser]);

  // Finalizar la limpieza de rutina abierta de una cama (optimista + PATCH FINALIZAR).
  const finishRoutineCleaning = useCallback(async (bed: Bed) => {
    if (!bed?.label) return;
    const info = routineCleanings.get(bed.label);
    const u = currentUser;
    setRoutineCleanings(prev => { const n = new Map(prev); n.delete(bed.label); return n; });
    try {
      await authFetch('/api/limpiezas-rutina', {
        method: 'PATCH',
        body: JSON.stringify({ id: info?.id || undefined, bedLabel: bed.label, action: 'FINALIZAR', userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION }),
      });
    } catch { /* best-effort; el próximo poll/realtime reconcilia */ }
  }, [authFetch, currentUser, routineCleanings]);

  // "Cancelar" una limpieza de rutina (permiso limpieza_rutina_cancelar, observación obligatoria; 30/10/2026). Vale para
  // una abierta o una ya finalizada marcada por error. El server valida permiso, observación y estado.
  const cancelarRutina = useCallback(async (id: string, motivo: string): Promise<{ ok: boolean; error?: string }> => {
    if (!can(currentUser, 'limpieza_rutina_cancelar')) return { ok: false, error: 'Tu rol no tiene permiso para cancelar limpiezas de rutina.' };
    if (!motivo.trim()) return { ok: false, error: 'La observación es obligatoria para cancelar.' };
    const u = currentUser;
    try {
      const r = await authFetch('/api/limpiezas-rutina', {
        method: 'PATCH',
        body: JSON.stringify({ id, action: 'ANULAR', motivo: motivo.trim(), userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION }),
      });
      if (!r.ok) { const err = await r.json().catch(() => ({} as any)); return { ok: false, error: err?.error ?? `No se pudo cancelar (HTTP ${r.status}).` }; }
      fetchRoutineCleanings(); // si estaba abierta, sale del overlay del mapa
      return { ok: true };
    } catch (e: any) { return { ok: false, error: e?.message ?? 'Error de red.' }; }
  }, [authFetch, currentUser, fetchRoutineCleanings]);

  // ── MARCA "va a cirugía" (Admisión, pacientes NO quirúrgicos) ─────────────
  // Flag keyed por PACIENTE que habilita el circuito Cx en camas no-Q y sigue al paciente.
  const fetchCirugiaMarcas = useCallback(async () => {
    try {
      const r = await authFetch('/api/cirugia-marcas');
      if (!r.ok) return; // mantiene el estado actual ante fallo transitorio
      const data = await r.json();
      const map = new Map<string, CirugiaMarcaInfo>();
      for (const x of (data.marcas ?? []) as any[]) {
        if (!x.patientCode) continue;
        map.set(String(x.patientCode), {
          id: String(x.spItemId ?? ''), patientCode: String(x.patientCode ?? ''),
          patientName: String(x.patientName ?? ''), bedLabel: String(x.bedLabel ?? ''),
          area: String(x.area ?? ''), by: String(x.markedBy ?? ''), at: String(x.markedAt ?? ''),
        });
      }
      // Aplicar los intents optimistas en vuelo SOBRE la verdad del server: si el usuario acaba de
      // marcar/desmarcar y la base todavía no lo refleja, mantenemos su acción (no rebota). El intent
      // se suelta apenas el server coincide.
      for (const [code, intent] of pendingMarcasRef.current) {
        const serverHas = map.has(code);
        if (intent === null) {                          // DESMARCAR pendiente
          if (serverHas) map.delete(code);              //   server aún no anuló → mantener optimista
          else pendingMarcasRef.current.delete(code);   //   server al día → soltar intent
        } else {                                        // MARCAR pendiente
          if (serverHas) pendingMarcasRef.current.delete(code); // server al día → usar su info
          else map.set(code, intent);                   //   server aún no insertó → mantener optimista
        }
      }
      setCirugiaMarcas(map);
    } catch { /* keep current */ }
  }, [authFetch]);

  // Admisión prende el flag sobre un paciente NO quirúrgico (optimista + POST idempotente).
  const marcarVaCirugia = useCallback(async (bed: Bed): Promise<{ ok: boolean; error?: string }> => {
    const code = bed?.patientCode ?? '';
    if (!code) return { ok: false, error: 'El paciente no tiene código Gamma: el flag sigue al paciente por código, no se puede marcar.' };
    const u = currentUser;
    const at = new Date().toISOString();
    cirugiaMarcasWritingRef.current += 1;
    const optimista: CirugiaMarcaInfo = { id: cirugiaMarcas.get(code)?.id ?? 'temp', patientCode: code, patientName: bed.patientName ?? bed.mealsPatientName ?? '', bedLabel: bed.label, area: bed.area ?? '', by: u?.name ?? '', at };
    pendingMarcasRef.current.set(code, optimista); // intent MARCAR
    setCirugiaMarcas(prev => { const n = new Map(prev); n.set(code, optimista); return n; });
    try {
      const r = await authFetch('/api/cirugia-marcas', {
        method: 'POST',
        body: JSON.stringify({
          pacienteCodigo: code, pacienteNombre: bed.patientName ?? bed.mealsPatientName ?? '',
          camaLabel: bed.label, area: bed.area ?? '',
          userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION,
        }),
      });
      if (!r.ok) { pendingMarcasRef.current.delete(code); setCirugiaMarcas(prev => { const n = new Map(prev); n.delete(code); return n; }); return { ok: false, error: 'No se pudo marcar. Reintentá.' }; }
      await fetchCirugiaMarcas();
      return { ok: true };
    } catch {
      pendingMarcasRef.current.delete(code);
      setCirugiaMarcas(prev => { const n = new Map(prev); n.delete(code); return n; }); // rollback
      return { ok: false, error: 'Error de red al marcar.' };
    } finally {
      setTimeout(() => { cirugiaMarcasWritingRef.current = Math.max(0, cirugiaMarcasWritingRef.current - 1); }, 1000);
    }
  }, [authFetch, currentUser, fetchCirugiaMarcas]);

  // Admisión desmarca el flag antes de operar (optimista + PATCH ANULAR).
  const desmarcarVaCirugia = useCallback(async (patientCode: string): Promise<{ ok: boolean; error?: string }> => {
    const code = patientCode ?? '';
    if (!code) return { ok: false, error: 'Sin código de paciente.' };
    const u = currentUser;
    cirugiaMarcasWritingRef.current += 1;
    pendingMarcasRef.current.set(code, null); // intent DESMARCAR
    setCirugiaMarcas(prev => { const n = new Map(prev); n.delete(code); return n; }); // optimista
    try {
      const r = await authFetch('/api/cirugia-marcas', {
        method: 'PATCH',
        body: JSON.stringify({ pacienteCodigo: code, action: 'ANULAR', userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION }),
      });
      if (!r.ok) { pendingMarcasRef.current.delete(code); await fetchCirugiaMarcas(); return { ok: false, error: 'No se pudo desmarcar.' }; }
      await fetchCirugiaMarcas(); // reconcilia y suelta el intent apenas el server ya anuló
      return { ok: true };
    } catch {
      pendingMarcasRef.current.delete(code);
      await fetchCirugiaMarcas(); // reconcilia
      return { ok: false, error: 'Error de red al desmarcar.' };
    } finally {
      setTimeout(() => { cirugiaMarcasWritingRef.current = Math.max(0, cirugiaMarcasWritingRef.current - 1); }, 1000);
    }
  }, [authFetch, currentUser, fetchCirugiaMarcas]);

  // "Habitación Lista" deja constancia en el HISTORIAL de limpiezas: preparar la cama
  // destino para el ingreso también es trabajo de la azafata, aunque no pase por la marca
  // del mapa. La fila NACE cerrada (Status Inactivo, motivo TICKET → el histórico la
  // muestra como "Traslado"): no crea overlay 'cleaned' ni dispara la push ROOM_CLEANED —
  // eso es exclusivo de la marca manual. Best-effort y fire-and-forget: si falla, el
  // flujo del ticket ni se entera.
  const logRoomPreparedCleaning = useCallback((ticket: Ticket) => {
    if (!ticket.destination) return;
    const dest = rawBeds.find(b => b.label === ticket.destination);
    authFetch('/api/limpiezas', {
      method: 'POST',
      body: JSON.stringify({
        closed: true, reason: 'TICKET', version: APP_VERSION,
        bedLabel: ticket.destination,
        bedCode: dest?.bedCode ?? ticket.destinationBedCode ?? '',
        roomCode: dest?.roomCode ?? '',
        area: dest?.area ?? ticket.destinationSector ?? '',
        userId: currentUser?.id ?? '', userName: currentUser?.name ?? '', operador: getOperador(),
      }),
    }).catch(() => { /* best-effort */ });
  }, [authFetch, currentUser, rawBeds]);

  // ── Cargas de menú de Nutrición (overlay 15.CargasDieta) ──────────────────
  const fetchMeals = useCallback(async () => {
    try {
      const r = await authFetch('/api/dietas');
      if (!r.ok) return; // mantiene el estado actual ante fallo transitorio
      const data = await r.json();
      const map = new Map<string, MealsInfo>();
      for (const m of (data.meals ?? []) as any[]) {
        if (!m.bedLabel) continue;
        // `null` = turno desconocido (fila vieja o valor corrupto en SP) → se descarta.
        const slot = mealSlotFromSp(m.comida);
        if (!slot) continue;
        const k = mealKey(m.patientCode, String(m.bedLabel));
        const cur = map.get(k) ?? { patientCode: String(m.patientCode ?? ''), label: String(m.bedLabel), slots: {} };
        cur.patientCode = cur.patientCode || String(m.patientCode ?? '');
        cur.patientName = cur.patientName || String(m.patientName ?? '');
        const load: MealLoad = {
          tipo: m.tipo === 'OPCION' ? 'OPCION' : m.tipo === 'OTROS' ? 'OTROS' : 'MENU',
          detalle: String(m.detalle ?? ''),
          observaciones: String(m.observaciones ?? ''),
          by: String(m.by ?? ''), operador: String(m.operador ?? ''), at: String(m.at ?? ''), spItemId: String(m.spItemId ?? ''),
          comensal: m.comensal === 'ACOMPANANTE' ? 'ACOMPANANTE' : 'TITULAR',
          orden: Number(m.orden ?? 0) || 0,
          status: (m.status === COMANDA_STATUS.ENTREGADO ? COMANDA_STATUS.ENTREGADO : COMANDA_STATUS.PENDIENTE),
          closedAt: String(m.closedAt ?? ''),
        };
        const s = (cur.slots[slot] ??= emptySlot());
        if (load.comensal === 'ACOMPANANTE') s.acompanantes.push(load);
        else s.titular = load;
        map.set(k, cur);
      }
      // Orden estable de acompañantes: sin él los bloques BAILAN de posición entre polls
      // mientras alguien tipea. Por `orden` asc; desempate por spItemId (filas viejas sin orden).
      for (const info of map.values()) {
        for (const s of Object.values(info.slots)) {
          s?.acompanantes.sort((a, b) => (a.orden ?? 0) - (b.orden ?? 0) || String(a.spItemId).localeCompare(String(b.spItemId)));
        }
      }
      setMeals(map);
    } catch { /* keep current */ }
  }, [authFetch]);

  // Nutrición carga/actualiza el menú de una comida (optimista + POST upsert).
  const saveMealLoad = useCallback(async (
    bed: Bed, comida: MealSlot, tipo: 'MENU' | 'OPCION' | 'OTROS', detalle: string, observaciones: string,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!bed?.label) return { ok: false };
    const u = currentUser;
    const at = new Date().toISOString();
    mealsWritingRef.current += 1; // proteger el optimista del refetch Realtime en vuelo
    const k = mealKey(bed.patientCode, bed.label);
    setMeals(prev => {
      const n = new Map<string, MealsInfo>(prev);
      const cur = n.get(k) ?? { patientCode: bed.patientCode ?? '', patientName: bed.patientName ?? '', label: bed.label, slots: {} };
      cur.patientCode = bed.patientCode ?? cur.patientCode;
      // ⚠️ Merge, NO reemplazo del slot: `slots[comida] = {...}` pisaría el MealSlotLoad entero
      // y borraría los acompañantes (el poll los restauraría → "parpadean y vuelven", y en esa
      // ventana el usuario puede re-agregar duplicados).
      const s = cur.slots[comida] ?? emptySlot();
      cur.slots[comida] = {
        ...s,
        titular: { tipo, detalle, observaciones, by: u?.name ?? '', at, spItemId: s.titular?.spItemId ?? '', comensal: 'TITULAR', orden: 0 },
      };
      n.set(k, cur);
      return n;
    });
    try {
      const r = await authFetch('/api/dietas', {
        method: 'POST',
        body: JSON.stringify({
          bedLabel: bed.label, bedCode: bed.bedCode ?? '', roomCode: bed.roomCode ?? '', area: bed.area ?? '',
          patientName: bed.patientName ?? '', patientCode: bed.patientCode ?? '',
          comida: spFromMealSlot(comida), tipo, detalle, observaciones,
          userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(),
          // Evento del paciente: el backstop "sin dieta" resuelve la fila de 12.EnrichCamas
          // por EventKey (eventOrigin-eventNumber), IGUAL que la UI (api/beds.ts). Sin esto
          // el server elegía "la más reciente por UpdatedAt" y podía rechazar (409) una carga
          // que la UI habilitó, cuando el paciente tiene un evento viejo residual en la lista.
          eventOrigin: bed.eventOrigin ?? '', eventNumber: bed.eventNumber ?? '',
          version: APP_VERSION,
        }),
      });
      if (r.ok) {
        const data = await r.json().catch(() => ({} as any));
        if (data?.spItemId) setMeals(prev => {
          const n = new Map<string, MealsInfo>(prev);
          const cur = n.get(k);
          const t = cur?.slots[comida]?.titular;
          if (cur && t) {
            cur.slots[comida] = { ...cur.slots[comida]!, titular: { ...t, spItemId: String(data.spItemId) } };
            n.set(k, cur);
          }
          return n;
        });
        return { ok: true };
      }
      // ⚠️ NO tragar el error. Antes esto hacía `fetchMeals()` a secas: revertía el optimistic
      // update y el usuario veía "sale el cargando y no pasa nada", sin ninguna pista de por
      // qué. Devolvemos el mensaje del server (ej. el 409 de comanda ya entregada) para que la
      // tarjeta lo muestre.
      const err = await r.json().catch(() => ({} as any));
      fetchMeals(); // reconciliar contra la base ante fallo
      return { ok: false, error: err?.message ?? err?.error ?? `No se pudo guardar (HTTP ${r.status}).` };
    } catch (e: any) {
      fetchMeals();
      return { ok: false, error: `Error de red: ${e?.message ?? 'sin conexión'}` };
    } finally {
      setTimeout(() => { mealsWritingRef.current = Math.max(0, mealsWritingRef.current - 1); }, 1000);
    }
  }, [authFetch, currentUser, fetchMeals]);

  // Nutrición quita la carga del TITULAR (optimista + PATCH soft-delete).
  const clearMealLoad = useCallback(async (bed: Bed, comida: MealSlot, motivo?: string) => {
    if (!bed?.label) return;
    // La carga puede estar keyeada por una cama ANTERIOR (la comanda sigue al paciente):
    // se busca por paciente primero y por label como fallback, y el optimista se aplica
    // sobre la clave real (compuesta paciente+cama) — si operara sobre bed.label, quitar
    // desde la cama nueva no encontraría nada y el spItemId viajaría vacío (el server
    // fallaría en silencio). `ownerLabel` (la cama real de la fila) es lo que va al server;
    // `ownerKey` (la clave del map) es lo que se muta en el optimista.
    let ownerKey: string | undefined;
    let ownerLabel = bed.label;
    for (const [key, info] of meals) {
      const delPaciente = !!bed.patientCode && info.patientCode === bed.patientCode;
      if ((delPaciente || info.label === bed.label) && info.slots[comida]?.titular) {
        ownerKey = key; ownerLabel = info.label;
        if (delPaciente) break; // prioridad al match por paciente
      }
    }
    const spItemId = ownerKey ? meals.get(ownerKey)?.slots[comida]?.titular?.spItemId : undefined;
    mealsWritingRef.current += 1;
    if (ownerKey) setMeals(prev => {
      const n = new Map<string, MealsInfo>(prev);
      const cur = n.get(ownerKey!);
      if (!cur) return n;
      // ⚠️ Se borra SOLO el titular. `delete cur.slots[comida]` volaría el slot completo con sus
      // acompañantes: "Quitar" en el paciente le sacaría la bandeja al acompañante.
      const s = cur.slots[comida];
      if (s) {
        delete s.titular;
        // El slot sale solo si no queda nada; el bed sale solo si no queda ningún slot.
        if (s.acompanantes.length === 0) delete cur.slots[comida];
      }
      if (!MEAL_SLOTS.some(x => cur.slots[x.slot])) n.delete(ownerKey!); else n.set(ownerKey!, cur);
      return n;
    });
    try {
      const r = await authFetch('/api/dietas', {
        method: 'PATCH',
        // bedLabel = la cama REAL de la fila (puede ser la cama vieja): es el fallback del
        // server cuando no hay spItemId. `motivo` → motivo_anulacion (quitar = anular).
        body: JSON.stringify({ spItemId: spItemId || undefined, bedLabel: ownerLabel, comida: spFromMealSlot(comida), action: 'anular', motivo, version: APP_VERSION }),
      });
      // authFetch NO lanza ante 4xx/5xx → sin el poll de 60s hay que reconciliar también cuando el
      // server respondió error (p.ej. 500 transitorio o 409): la fila sigue viva en la DB y el
      // borrado optimista quedaría aplicado en la UI sin nada que lo revierta (no hay evento Realtime).
      if (!r.ok) fetchMeals();
    } catch {
      fetchMeals(); // error de red: mismo refetch para revertir el optimista
    } finally {
      setTimeout(() => { mealsWritingRef.current = Math.max(0, mealsWritingRef.current - 1); }, 1000);
    }
  }, [authFetch, meals, fetchMeals]);

  // ── Acompañantes ─────────────────────────────────────────────────────────
  // Alta SIN update optimista: el `orden` lo asigna el SERVER, así que el cliente no puede
  // construir la fila correcta; tendría que inventar un tempId y reconciliar. Con drafts en la
  // UI no hay nada que reconciliar: la fila entra al Map recién con la respuesta.
  const saveCompanionLoad = useCallback(async (
    bed: Bed, comida: MealSlot, data: { spItemId?: string; tipo: 'MENU' | 'OPCION' | 'OTROS'; detalle: string; observaciones: string },
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!bed?.label) return { ok: false };
    const u = currentUser;
    mealsWritingRef.current += 1;
    try {
      const r = await authFetch('/api/dietas', {
        method: 'POST',
        body: JSON.stringify({
          bedLabel: bed.label, bedCode: bed.bedCode ?? '', roomCode: bed.roomCode ?? '', area: bed.area ?? '',
          patientName: bed.patientName ?? '', patientCode: bed.patientCode ?? '',
          comida: spFromMealSlot(comida), comensal: 'ACOMPANANTE', spItemId: data.spItemId, version: APP_VERSION,
          tipo: data.tipo, detalle: data.detalle, observaciones: data.observaciones,
          userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(),
        }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({} as any));
        await fetchMeals();
        return { ok: false, error: err?.message ?? err?.error ?? `No se pudo guardar (HTTP ${r.status}).` };
      }
      const d = await r.json().catch(() => ({} as any));
      const at = new Date().toISOString();
      const mk = mealKey(bed.patientCode, bed.label);
      setMeals(prev => {
        const n = new Map<string, MealsInfo>(prev);
        const cur = n.get(mk) ?? { patientCode: bed.patientCode ?? '', patientName: bed.patientName ?? '', label: bed.label, slots: {} };
        const s = cur.slots[comida] ?? emptySlot();
        const load: MealLoad = {
          tipo: data.tipo, detalle: data.detalle, observaciones: data.observaciones,
          by: u?.name ?? '', at, spItemId: String(d.spItemId ?? data.spItemId ?? ''),
          comensal: 'ACOMPANANTE', orden: Number(d.orden ?? 0) || 0,
        };
        const i = s.acompanantes.findIndex(a => a.spItemId === load.spItemId);
        const acompanantes = i >= 0
          ? s.acompanantes.map((a, k) => (k === i ? load : a))
          : [...s.acompanantes, load].sort((a, b) => (a.orden ?? 0) - (b.orden ?? 0));
        cur.slots[comida] = { ...s, acompanantes };
        n.set(mk, cur);
        return n;
      });
      return { ok: true };
    } catch (e: any) { await fetchMeals(); return { ok: false, error: `Error de red: ${e?.message ?? 'sin conexión'}` }; }
    finally { setTimeout(() => { mealsWritingRef.current = Math.max(0, mealsWritingRef.current - 1); }, 1000); }
  }, [authFetch, currentUser, fetchMeals]);

  /**
   * Cambia el estado de una bandeja desde el panel de comandas: marcarla entregada, volverla a
   * pendiente (check tocado por error) o anularla.
   *
   * Sin update optimista: el panel deriva de `beds` (que sale del poll de 60s), así que no hay
   * un Map local que pisar — se hace el PATCH y se refresca. Devuelve ok para que la UI pueda
   * mostrar el error en vez de revertir mudo.
   */
  const setMealStatus = useCallback(async (
    spItemId: string, action: 'entregar' | 'pendiente' | 'anular', motivo?: string,
  ): Promise<{ ok: boolean }> => {
    if (!spItemId) return { ok: false };
    mealsWritingRef.current += 1;
    try {
      // `motivo` solo viaja al anular (queda como motivo_anulacion para el histórico).
      const r = await authFetch('/api/dietas', { method: 'PATCH', body: JSON.stringify({ spItemId, action, motivo, version: APP_VERSION }) });
      await fetchMeals();
      return { ok: r.ok };
    } catch { await fetchMeals(); return { ok: false }; }
    finally { setTimeout(() => { mealsWritingRef.current = Math.max(0, mealsWritingRef.current - 1); }, 1000); }
  }, [authFetch, fetchMeals]);

  const clearCompanionLoad = useCallback(async (bed: Bed, comida: MealSlot, spItemId: string, motivo?: string) => {
    if (!bed?.label || !spItemId) return;
    mealsWritingRef.current += 1;
    setMeals(prev => {
      const n = new Map<string, MealsInfo>(prev);
      // La fila puede estar keyeada por una cama anterior (la comanda sigue al paciente):
      // se ubica la entrada que CONTIENE este spItemId en vez de asumir bed.label.
      let ownerKey = bed.label;
      for (const [key, info] of n) {
        if (info.slots[comida]?.acompanantes.some(a => a.spItemId === spItemId)) { ownerKey = key; break; }
      }
      const cur = n.get(ownerKey);
      const s = cur?.slots[comida];
      if (!cur || !s) return n;
      // Los ordinales de los que quedan NO se renumeran: son identidad, no posición.
      cur.slots[comida] = { ...s, acompanantes: s.acompanantes.filter(a => a.spItemId !== spItemId) };
      if (!cur.slots[comida]!.titular && cur.slots[comida]!.acompanantes.length === 0) delete cur.slots[comida];
      if (!MEAL_SLOTS.some(x => cur.slots[x.slot])) n.delete(ownerKey); else n.set(ownerKey, cur);
      return n;
    });
    try {
      // action anular + motivo → motivo_anulacion (quitar un acompañante = anularlo).
      const r = await authFetch('/api/dietas', { method: 'PATCH', body: JSON.stringify({ spItemId, action: 'anular', motivo, version: APP_VERSION }) });
      // authFetch no lanza ante 4xx/5xx → reconciliar también si el server respondió error (la fila
      // sigue viva y sin evento Realtime, nada revertiría el borrado optimista).
      if (!r.ok) fetchMeals();
    } catch {
      fetchMeals(); // error de red: mismo refetch
    } finally {
      setTimeout(() => { mealsWritingRef.current = Math.max(0, mealsWritingRef.current - 1); }, 1000);
    }
  }, [authFetch, fetchMeals]);

  // ── Traslados a cirugía (overlay "Cx", máquina de estados propia) ─────────
  // Calca el patrón de limpiezas/comandas: Map keyed por uuid = cola viva; refetch full-replace;
  // mutaciones optimistas que estampan version=APP_VERSION y reconcilian con fetchCirugias ante
  // !ok. cirugiasWritingRef protege el optimista del refetch Realtime en vuelo. El overlay por
  // cama (pill + limbo) se deriva en `cirugiaByBed` y lo aplica mergeBeds.
  const fetchCirugias = useCallback(async () => {
    try {
      const r = await authFetch('/api/cirugia');
      if (!r.ok) return; // mantiene el estado actual ante fallo transitorio
      const data = await r.json();
      const map = new Map<string, CirugiaTraslado>();
      for (const c of (data.cirugias ?? []) as CirugiaTraslado[]) {
        if (!c?.id) continue;
        map.set(String(c.id), c);
      }
      setCirugias(map);
      // Completadas (paciente + internación) para la "Q" del mapa. Si el server es viejo y no las manda,
      // se conservan las que había.
      if (Array.isArray(data.completadas)) setCirugiasCompletadas(data.completadas as CirugiaCompletada[]);
    } catch { /* keep current */ }
  }, [authFetch]);

  // Alta = LISTO_PARA_CIRUGIA (la marca Enfermería desde la cama del Mapa). El idUnivoco lleva un
  // timestamp por alta (ddmmyyyyhhmmss, igual que el ID de traslado) para que CADA ronda sea única:
  // una cirugía nueva NO choca contra una vieja YA CERRADA en la misma cama (antes eso devolvía la
  // fila terminal y la operatoria nueva se perdía en silencio). El doble-click igual no duplica: el
  // server tiene el índice único de "una viva por cama_origen". Optimista con id provisional que se
  // reemplaza por el uuid real al responder.
  const marcarListoParaCirugia = useCallback(async (bed: Bed): Promise<{ ok: boolean; id?: string; error?: string }> => {
    if (!bed?.label) return { ok: false };
    const u = currentUser;
    const camaOrigen     = bed.label;
    const pacienteCodigo = bed.patientCode || undefined;
    const pacienteNombre = bed.patientName || bed.mealsPatientName || undefined;
    const area           = bed.area || undefined;
    const tipo           = bed.admissionType || undefined;   // "Tipo" de la solapa Internación (Quirúrgica/Trasplante/Hemodinamia/…)
    const stampDate      = new Date();
    const pad2           = (n: number) => String(n).padStart(2, '0');
    const stamp          = `${pad2(stampDate.getDate())}${pad2(stampDate.getMonth() + 1)}${stampDate.getFullYear()}${pad2(stampDate.getHours())}${pad2(stampDate.getMinutes())}${pad2(stampDate.getSeconds())}`;
    const idUnivoco      = `cx:${camaOrigen}:${pacienteCodigo ?? pacienteNombre ?? 'sp'}:${stamp}`;
    const tempId         = `temp-${idUnivoco}`;
    const now            = stampDate.toISOString();
    cirugiasWritingRef.current += 1;
    setCirugias(prev => {
      // No pisar si ESTE PACIENTE ya tiene una operatoria EN CURSO (idempotencia del lado cliente; el
      // candado es por paciente, migración 20261020140000). Sin código, por cama (respaldo). No cuentan
      // las terminales ni "Regreso de cirugía" (solo espera "Iniciar dieta").
      for (const c of prev.values()) {
        if (['TOLERANCIA_EVALUADA', 'CANCELADO', 'EN_DEVOLUCION'].includes(c.estado)) continue;
        const mismo = pacienteCodigo ? String(c.pacienteCodigo ?? '').trim() === String(pacienteCodigo).trim() : c.camaOrigen === camaOrigen;
        if (mismo) return prev;
      }
      const n = new Map(prev);
      n.set(tempId, {
        id: tempId, entorno: '', idUnivoco, pacienteCodigo, pacienteNombre,
        camaOrigen, area, tipo, estado: 'LISTO_PARA_CIRUGIA', version: APP_VERSION, createdAt: now, updatedAt: now,
      });
      return n;
    });
    try {
      const r = await authFetch('/api/cirugia', {
        method: 'POST',
        body: JSON.stringify({
          idUnivoco, pacienteCodigo, pacienteNombre, camaOrigen, area, tipo,
          admissionTypeCode: bed.admissionTypeCode, // 'Q' → el server valida el gate de consentimiento por cirugía
          eventKey: bedEventKey(bed),               // internación actual → acota ese gate (ver api/cirugia.ts)
          userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION,
        }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({} as any));
        setCirugias(prev => { const n = new Map(prev); n.delete(tempId); return n; }); // rollback
        return { ok: false, error: err?.error ?? err?.message ?? `No se pudo marcar (HTTP ${r.status}).` };
      }
      const respData = await r.json().catch(() => ({} as any));
      const realId   = respData?.id ? String(respData.id) : undefined;
      setCirugias(prev => {
        const cur = prev.get(tempId);
        const n = new Map(prev);
        n.delete(tempId);
        if (realId && cur) n.set(realId, { ...cur, id: realId });
        return n;
      });
      fetchCirugias(); // reconciliar contra la base (entorno/timestamps/idempotencia)
      return { ok: true, id: realId };
    } catch (e: any) {
      setCirugias(prev => { const n = new Map(prev); n.delete(tempId); return n; }); // rollback
      return { ok: false, error: `Error de red: ${e?.message ?? 'sin conexión'}` };
    } finally {
      setTimeout(() => { cirugiasWritingRef.current = Math.max(0, cirugiasWritingRef.current - 1); }, 1000);
    }
  }, [authFetch, currentUser, fetchCirugias]);

  // Transición genérica (PATCH, máquina de estados guardada server-side). `action` == estado
  // destino. Optimista sobre el Map keyed por id; las terminales (RECIBIDA/CANCELADO) salen de
  // las vivas (dropea cola + overlay). Reconcilia (fetchCirugias, reemplazo total) ante !ok.
  // Sector de la cama donde está HOY un paciente según el mapa crudo de Gamma (sin overlays).
  const areaActualDelPaciente = (codigo?: string): string | undefined => {
    const c = String(codigo ?? '').trim();
    if (!c) return undefined;
    return rawBedsRef.current.find(b => String(b.patientCode ?? '').trim() === c)?.area;
  };

  const transicionarCirugia = useCallback(async (
    id: string,
    action: Exclude<CirugiaEstado, 'LISTO_PARA_CIRUGIA'> | 'RETROCEDER',
    extra?: { motivoCancelacion?: string },
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!id) return { ok: false };
    const u = currentUser;
    const curCirugia = cirugias.get(id); // para el auto-cierre del flag "va a cirugía" al Iniciar dieta
    cirugiasWritingRef.current += 1;
    setCirugias(prev => {
      const cur = prev.get(id);
      if (!cur) return prev;
      const n = new Map(prev);
      // Terminales (salen de la cola): TOLERANCIA_EVALUADA ("Iniciar dieta", cierra) y CANCELADO.
      // El destino no se elige acá (lo detecta el cron desde PROGAL).
      // Volver atrás desde "Listo para cirugía" también la saca de la cola: se anula (29/10/2026).
      const goesTerminal = action === 'CANCELADO' || action === 'TOLERANCIA_EVALUADA' || (action === 'RETROCEDER' && cur.estado === 'LISTO_PARA_CIRUGIA');
      if (goesTerminal) {
        n.delete(id); // sale de la cola
      } else if (action === 'RETROCEDER') {
        // "Volver un paso": al estado anterior (el server lo valida y registra el RETROCESO).
        n.set(id, { ...cur, estado: CIRUGIA_ANTERIOR[cur.estado] ?? cur.estado });
      } else {
        n.set(id, { ...cur, estado: action });
      }
      return n;
    });
    try {
      const r = await authFetch('/api/cirugia', {
        method: 'PATCH',
        body: JSON.stringify({
          id, action,
          // "Volver un paso" es relativo: el server lo rechaza si la cirugía ya no está en este estado.
          desde: action === 'RETROCEDER' ? curCirugia?.estado : undefined,
          motivoCancelacion: extra?.motivoCancelacion,
          // Sector de la cama donde ESTÁ hoy el paciente (mapa de Gamma): la operatoria sigue al paciente,
          // así que el server lo acepta además del sector de origen (p. ej. ITR → 817, o piso → UTI).
          areaActual: areaActualDelPaciente(curCirugia?.pacienteCodigo),
          userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION,
        }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({} as any));
        await fetchCirugias(); // reconciliar (revierte el optimista contra la base)
        return { ok: false, error: err?.error ?? err?.message ?? `No se pudo actualizar (HTTP ${r.status}).` };
      }
      // Auto-cierre del flag "va a cirugía": al Iniciar dieta (paso final — el paciente ya volvió y la
      // enfermera cierra) cerramos la marca del paciente si existía. Idempotente y keyed por paciente
      // (cierra aunque haya vuelto a otra cama). Fire-and-forget: no bloquea la transición clínica.
      if (action === 'TOLERANCIA_EVALUADA') {
        const code = curCirugia?.pacienteCodigo ?? '';
        if (code) {
          cirugiaMarcasWritingRef.current += 1;
          pendingMarcasRef.current.set(code, null); // intent DESMARCAR (auto-cierre)
          setCirugiaMarcas(prev => { const n = new Map(prev); n.delete(code); return n; });
          authFetch('/api/cirugia-marcas', {
            method: 'PATCH',
            body: JSON.stringify({ pacienteCodigo: code, action: 'CERRAR', motivo: 'cirugia_finalizada', userId: u?.id ?? '', userName: u?.name ?? '', operador: getOperador(), version: APP_VERSION }),
          }).catch(() => {}).finally(() => { setTimeout(() => { cirugiaMarcasWritingRef.current = Math.max(0, cirugiaMarcasWritingRef.current - 1); }, 1000); });
        }
      }
      return { ok: true };
    } catch (e: any) {
      await fetchCirugias();
      return { ok: false, error: `Error de red: ${e?.message ?? 'sin conexión'}` };
    } finally {
      setTimeout(() => { cirugiasWritingRef.current = Math.max(0, cirugiasWritingRef.current - 1); }, 1000);
    }
  }, [authFetch, currentUser, fetchCirugias, cirugias]);

  // Wrappers finos por transición (quién marca cada una en el orden feliz).
  const cirugiaVanABuscar   = useCallback((id: string) => transicionarCirugia(id, 'VAN_A_BUSCAR'), [transicionarCirugia]);        // Cirugía
  const cirugiaEnTraslado   = useCallback((id: string) => transicionarCirugia(id, 'EN_TRASLADO'), [transicionarCirugia]);        // Enfermería (entrega al camillero)
  const cirugiaEnCirugia    = useCallback((id: string) => transicionarCirugia(id, 'EN_CIRUGIA'), [transicionarCirugia]);          // Cirugía
  const cirugiaEnDevolucion = useCallback((id: string) => transicionarCirugia(id, 'EN_DEVOLUCION'), [transicionarCirugia]);       // Cirugía (el paciente vuelve; sin elegir destino)
  const cirugiaRetroceder   = useCallback((id: string) => transicionarCirugia(id, 'RETROCEDER'), [transicionarCirugia]); // "Volver un paso" (corrige un paso marcado por error)

  // "Ya se operó (fuera de MediFlow)": registra una cirugía previa de ESTA internación → la "Q" deja de
  // mostrarse y una 2da cirugía necesita la marca de Admisión (ver TIPO_PREVIA en api/cirugia.ts).
  const registrarCirugiaPrevia = useCallback(async (bed: Bed): Promise<{ ok: boolean; error?: string }> => {
    if (!bed?.patientCode) return { ok: false, error: 'La cama no tiene código de paciente.' };
    try {
      const r = await authFetch('/api/cirugia', {
        method: 'POST',
        body: JSON.stringify({
          previa: true, pacienteCodigo: bed.patientCode, pacienteNombre: bed.patientName, camaOrigen: bed.label,
          area: bed.area, eventKey: bedEventKey(bed) || undefined,
          userId: currentUser?.id ?? '', userName: currentUser?.name ?? '', operador: getOperador(), version: APP_VERSION,
        }),
      });
      if (!r.ok) { const err = await r.json().catch(() => ({} as any)); return { ok: false, error: err?.error ?? `No se pudo registrar (HTTP ${r.status}).` }; }
      await fetchCirugias(); // refresca las completadas → la "Q" se va
      return { ok: true };
    } catch (e: any) { return { ok: false, error: e?.message ?? 'Error de red.' }; }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authFetch, currentUser, fetchCirugias]);

  const anularCirugiaPrevia = useCallback(async (id: string, bed?: Bed): Promise<{ ok: boolean; error?: string }> => {
    try {
      const r = await authFetch('/api/cirugia', {
        method: 'PATCH',
        body: JSON.stringify({ id, action: 'ANULAR_PREVIA', areaActual: bed?.area,
          userId: currentUser?.id ?? '', userName: currentUser?.name ?? '', operador: getOperador(), version: APP_VERSION }),
      });
      if (!r.ok) { const err = await r.json().catch(() => ({} as any)); return { ok: false, error: err?.error ?? `No se pudo anular (HTTP ${r.status}).` }; }
      await fetchCirugias();
      return { ok: true };
    } catch (e: any) { return { ok: false, error: e?.message ?? 'Error de red.' }; }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authFetch, currentUser, fetchCirugias]);

  const cirugiaTolerancia   = useCallback((id: string) => transicionarCirugia(id, 'TOLERANCIA_EVALUADA'), [transicionarCirugia]); // Enfermería del piso — inicia dieta y CIERRA (paso final)
  const cancelarCirugia     = useCallback((id: string, motivoCancelacion: string) => transicionarCirugia(id, 'CANCELADO', { motivoCancelacion }), [transicionarCirugia]);

  // ── On-demand bed enrichment (single bed) ─────────────────────────────────
  const enrichBed = useCallback(async (bed: Bed): Promise<Bed> => {
    if (!bed.patientCode) return bed;
    try {
      // El evento (diet/diagnóstico/ayunos/plan) ya viene en `bed` desde /api/beds
      // y vive en el shared cache server-side (60s). Acá solo necesitamos los datos
      // del paciente que NO están en /api/beds: DNI, edad, sexo (consultarpacientecodigo,
      // cacheado 10 min). Por eso NO pasamos fresh=1 — sería un re-fetch innecesario
      // del evento que ya tenemos fresco.
      const params = new URLSearchParams({ patientCode: bed.patientCode });
      if (bed.eventOrigin) params.set('eventOrigin', bed.eventOrigin);
      if (bed.eventNumber != null) params.set('eventNumber', String(bed.eventNumber));
      const r = await authFetch(`/api/bed-enrich?${params}`);
      if (!r.ok) return bed;
      const data = await r.json();
      return { ...bed, ...data };
    } catch {
      return bed;
    }
  }, [authFetch]);

  // Historial de traslados de UN paciente, on-demand (para el botón "Historial del paciente"
  // del mapa de camas). Trae TODOS sus tickets del entorno —incl. Consolidados/Cancelados— con
  // un fetch acotado por código, sin depender de tener toda la historia en memoria (`tickets`).
  const fetchPatientTickets = useCallback(async (patientCode?: string): Promise<Ticket[]> => {
    const code = patientCode?.trim();
    if (!code) return [];
    try {
      const r = await authFetch(`/api/tickets?patientCode=${encodeURIComponent(code)}`);
      if (!r.ok) return [];
      const data = await r.json();
      return Array.isArray(data.tickets) ? data.tickets : [];
    } catch { return []; }
  }, [authFetch]);

  // Búsqueda del Historial por nombre de paciente o ID, CROSS-fecha (el server ignora el rango y trae
  // los cerrados que matchean). Resuelve que el buscador solo veía el rango cargado (ej. buscar un
  // paciente cuyo traslado fue otro día y "no aparecía").
  const searchHistory = useCallback(async (term: string): Promise<Ticket[]> => {
    const t = term.trim();
    if (!t) return [];
    try {
      const r = await authFetch(`/api/tickets?search=${encodeURIComponent(t)}`);
      if (!r.ok) return [];
      const data = await r.json();
      return Array.isArray(data.tickets) ? data.tickets : [];
    } catch { return []; }
  }, [authFetch]);

  // Éxito/fallo del GET de traslados. Solo usan refs y setters (estables), así fetchTickets —un
  // useCallback con deps [authFetch]— puede llamarlos sin closures viejas.
  const ticketsLoadOk = () => {
    setTicketsError(null);
    const rt = ticketRetryRef.current;
    rt.attempt = 0;
    if (rt.timer) { clearTimeout(rt.timer); rt.timer = null; }
  };
  const ticketsLoadFailed = (reason: string) => {
    setTicketsError(reason);
    const rt = ticketRetryRef.current;
    if (rt.timer) return; // ya hay un reintento agendado
    const delay = TICKETS_RETRY_MS[Math.min(rt.attempt, TICKETS_RETRY_MS.length - 1)];
    rt.attempt++;
    rt.timer = setTimeout(() => {
      rt.timer = null;
      ticketsEtagRef.current = null;
      fetchTicketsRef.current();
    }, delay);
  };

  const fetchTickets = useCallback(async () => {
    if (writingRef.current) return; // skip poll while writing to SP
    try {
      const headers: Record<string, string> = {};
      if (ticketsEtagRef.current) headers['If-None-Match'] = ticketsEtagRef.current;
      // SIN ?all=1: el poll trae solo los traslados vivos (+ los cerrados dentro de la
      // ventana de gracia del server, ver api/tickets.ts). Antes pedía el historial COMPLETO
      // del entorno cada 15s: medido en producción, 1.143 filas / 779 KB / ~2,9s de
      // instancia viva por request, contra ~1 KB / ~0,5s de la vista activa. Y como el
      // historial solo crece, el costo crecía solo con él.
      // El histórico completo lo cargan Monitor e Historial bajo demanda (fetchAllTickets).
      const r = await authFetch('/api/tickets', { headers });
      if (r.status === 401) { handleLogout(); return; }
      if (r.status === 304) { ticketsLoadOk(); return; } // no changes
      if (!r.ok) { ticketsLoadFailed(`HTTP ${r.status}`); return; }
      const etag = r.headers.get('etag');
      if (etag) ticketsEtagRef.current = etag;
      const data: { tickets: Ticket[] } = await r.json();
      if (Array.isArray(data.tickets) && !writingRef.current) {
        // Dedup defensivo por id: si por una rara condición de carrera en SP llegaran dos
        // filas con el mismo IDUnivocoTraslado_T, evitamos renderizar duplicados / romper las
        // keys de React. Nos quedamos con la primera aparición.
        const seenIds = new Set<string>();
        const tickets = data.tickets.filter(t => seenIds.has(t.id) ? false : (seenIds.add(t.id), true));
        // On first API load, seed the snapshot so we don't fire notifications for existing tickets
        if (!initialLoadDoneRef.current) {
          prevTicketSnapshotRef.current = new Map(tickets.map(t => [t.id, t.status]));
          initialLoadDoneRef.current = true;
        }
        setTickets(tickets);
        setTicketsLoaded(true);
      }
      ticketsLoadOk();
    } catch (e: any) {
      ticketsLoadFailed(`NETWORK: ${e?.message ?? 'fallo de red'}`); // mantiene lo que había
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authFetch]);
  fetchTicketsRef.current = fetchTickets;

  // Histórico por RANGO, BAJO DEMANDA. Lo llaman Monitor e Historial al montarse, al cambiar las
  // fechas y el botón "Actualizar". Deliberadamente NO entra al setInterval: se mira de a ratos.
  // El endpoint filtra created_at SERVER-SIDE y pagina, así que el payload queda acotado al rango
  // (ya no trae el histórico entero de la época SharePoint).
  const fetchAllTickets = useCallback(async (force = false) => {
    const { from, to } = historyRangeRef.current;
    const key = `${from}|${to}`;
    // Anti-rebote POR RANGO: alternar Monitor ↔ Historial con el MISMO rango no re-dispara;
    // cambiar las fechas SÍ (key distinta). El botón "Actualizar" pasa force=true.
    if (!force && key === lastRangeKeyRef.current && Date.now() - allTicketsFetchedAtRef.current < 30_000) return;
    lastRangeKeyRef.current = key;
    allTicketsFetchedAtRef.current = Date.now();
    const seq = ++historySeqRef.current;
    setAllTicketsLoading(true);
    try {
      const qs = new URLSearchParams({ all: '1' });
      if (from) qs.set('from', from);
      if (to)   qs.set('to', to);
      const r = await authFetch(`/api/tickets?${qs.toString()}`);
      if (r.status === 401) { handleLogout(); return; }
      if (!r.ok) { allTicketsFetchedAtRef.current = 0; return; } // reintentar en la próxima
      const data: { tickets: Ticket[] } = await r.json();
      if (seq !== historySeqRef.current) return; // llegó una respuesta más nueva → descartar esta
      if (Array.isArray(data.tickets)) {
        const seen = new Set<string>();
        setAllTickets(data.tickets.filter(t => seen.has(t.id) ? false : (seen.add(t.id), true)));
        allTicketsLoadedRef.current = true;
      }
    } catch { allTicketsFetchedAtRef.current = 0; /* deja lo previo, reintenta después */ }
    finally { if (seq === historySeqRef.current) setAllTicketsLoading(false); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authFetch]);

  // Cambia el rango del histórico (lo llaman Monitor e Historial desde sus selectores de fecha).
  // Actualiza el espejo síncrono + el estado; el effect de abajo re-dispara el fetch acotado.
  const setHistoryRange = useCallback((from: string, to: string) => {
    if (historyRangeRef.current.from === from && historyRangeRef.current.to === to) return;
    historyRangeRef.current = { from, to };
    setHistoryRangeState({ from, to });
  }, []);

  // Vista "todo": histórico + lo que el poll trae vivo, con el poll ganando por id.
  //
  // El merge no es cosmético. El histórico se congela en el momento en que se pidió; sin
  // pisarlo con `tickets`, el Monitor mostraría el estado viejo de un traslado que se movió
  // hace 10 segundos. Con el merge, los contadores operativos siguen vivos aunque el
  // histórico tenga rato.
  //
  // Si el histórico todavía no se cargó devolvemos `tickets` tal cual: las vistas muestran
  // lo vivo mientras llega, en vez de parpadear en vacío.
  const mergedTickets = useMemo(() => {
    if (allTickets.length === 0) return tickets;
    const m = new Map(allTickets.map(t => [t.id, t]));
    for (const t of tickets) m.set(t.id, t);
    return [...m.values()];
  }, [allTickets, tickets]);

  // Carga del histórico al ENTRAR a Monitor (HOME) o Historial, y cada vez que cambia el RANGO
  // (el usuario mueve Desde/Hasta). Sin intervalo: se trae por entrada/cambio de rango (con el
  // anti-rebote por rango) y se refresca con el botón Actualizar.
  useEffect(() => {
    if (!token) return;
    if (currentView === 'HOME' || currentView === 'HISTORY') fetchAllTickets();
  }, [token, currentView, historyRange, fetchAllTickets]);

  // ── Polling + Realtime ──────────────────────────────────────────────────────────
  // Tickets, limpiezas y comandas: se reemplazó el poll por suscripciones Realtime
  // (public.traslados, public.limpiezas, public.comandas). Un cambio de fila dispara un refetch
  // DEBOUNCED (que ya lee de Supabase): el request corre SOLO cuando algo cambió, no en un
  // intervalo fijo por dispositivo (era el mayor costo de Vercel). El refetch completo reconcilia
  // todo el set → robusto ante eventos perdidos por desconexión. Beds sigue con su poll de 60s
  // (no se migró; el mapa de camas se sirve desde Gamma/SharePoint).
  //
  // Pestaña oculta (lib/visibilidad.ts): beds no pollea y los refetches de Realtime se anotan en
  // pendientesOcultaRef para el catch-up de la vuelta. Traslados NO: su refetch es el que hace sonar el
  // ding de un traslado nuevo, y tiene que sonar también en segundo plano.
  useEffect(() => {
    if (!token) return;
    fetchBeds();
    fetchTickets();
    fetchCleanings();
    fetchMeals();
    fetchCirugias();
    fetchRoutineCleanings();
    fetchCirugiaMarcas();
    const pararBedPoll = intervaloVisible(fetchBeds, POLL_BEDS_MS);
    const ticketSafetyPoll = setInterval(fetchTickets, POLL_TICKETS_SAFETY_MS);
    // true = la pestaña está oculta y el refetch quedó anotado para la vuelta.
    const diferirSiOculta = (recurso: RecursoDiferible) => {
      if (!pestanaOculta()) return false;
      pendientesOcultaRef.current.add(recurso);
      return true;
    };

    // Realtime traslados: un cambio → refetch debounced. Reseteamos el ETag antes del refetch
    // para no comernos un 304 justo cuando acabamos de saber que algo cambió.
    let ticketDebounce: ReturnType<typeof setTimeout> | null = null;
    const triggerTicketRefetch = () => {
      if (ticketDebounce) clearTimeout(ticketDebounce);
      ticketDebounce = setTimeout(() => { ticketsEtagRef.current = null; fetchTickets(); }, 300);
    };
    const ticketsChannel = supabase
      .channel('traslados-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'traslados' }, triggerTicketRefetch)
      // catch-up al (re)conectar: Realtime no reenvía eventos perdidos mientras el socket estuvo caído.
      .subscribe(status => { if (String(status) === 'SUBSCRIBED') { ticketsEtagRef.current = null; fetchTickets(); } });

    // Realtime limpiezas: un cambio en el overlay de camas limpias → refetch debounced.
    let cleaningDebounce: ReturnType<typeof setTimeout> | null = null;
    const triggerCleaningRefetch = () => {
      if (diferirSiOculta('limpiezas')) return;
      if (cleaningDebounce) clearTimeout(cleaningDebounce);
      cleaningDebounce = setTimeout(() => { fetchCleanings(); }, 300);
    };
    const limpiezasChannel = supabase
      .channel('limpiezas-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'limpiezas' }, triggerCleaningRefetch)
      .subscribe(status => { if (String(status) === 'SUBSCRIBED' && !diferirSiOculta('limpiezas')) fetchCleanings(); });

    // Realtime limpiezas de rutina: un cambio en limpiezas_rutina → refetch debounced.
    let routineDebounce: ReturnType<typeof setTimeout> | null = null;
    const triggerRoutineRefetch = () => {
      if (diferirSiOculta('rutina')) return;
      if (routineDebounce) clearTimeout(routineDebounce);
      routineDebounce = setTimeout(() => { fetchRoutineCleanings(); }, 300);
    };
    const routineChannel = supabase
      .channel('limpiezas-rutina-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'limpiezas_rutina' }, triggerRoutineRefetch)
      .subscribe(status => { if (String(status) === 'SUBSCRIBED' && !diferirSiOculta('rutina')) fetchRoutineCleanings(); });

    // Realtime comandas: un cambio en el overlay de meals → refetch debounced. Si hay una mutación
    // propia en vuelo (mealsWritingRef), se re-agenda para no pisar el update optimista (fetchMeals
    // hace REEMPLAZO TOTAL del Map, no merge).
    let mealsDebounce: ReturnType<typeof setTimeout> | null = null;
    const triggerMealRefetch = () => {
      if (diferirSiOculta('comandas')) return;
      if (mealsDebounce) clearTimeout(mealsDebounce);
      mealsDebounce = setTimeout(() => {
        if (mealsWritingRef.current > 0) { triggerMealRefetch(); return; }
        fetchMeals();
      }, 300);
    };
    const comandasChannel = supabase
      .channel('comandas-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'comandas' }, triggerMealRefetch)
      // catch-up al (re)conectar POR EL MISMO camino guardado: si hay una mutación propia en vuelo,
      // triggerMealRefetch se re-agenda en vez de pisar el optimista (a diferencia de un fetchMeals directo).
      .subscribe(status => { if (String(status) === 'SUBSCRIBED') triggerMealRefetch(); });

    // Realtime cirugía: un cambio en cirugia_traslados → refetch debounced. Mismo patrón que
    // comandas: si hay una mutación propia en vuelo (cirugiasWritingRef), se re-agenda para no
    // pisar el optimista (fetchCirugias hace REEMPLAZO TOTAL del Map, no merge).
    let cirugiaDebounce: ReturnType<typeof setTimeout> | null = null;
    const triggerCirugiaRefetch = () => {
      if (diferirSiOculta('cirugia')) return;
      if (cirugiaDebounce) clearTimeout(cirugiaDebounce);
      cirugiaDebounce = setTimeout(() => {
        if (cirugiasWritingRef.current > 0) { triggerCirugiaRefetch(); return; }
        fetchCirugias();
      }, 300);
    };
    const cirugiaChannel = supabase
      .channel('cirugia-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cirugia_traslados' }, triggerCirugiaRefetch)
      // catch-up al (re)conectar por el mismo camino guardado (re-agenda si hay optimista en vuelo).
      .subscribe(status => { if (String(status) === 'SUBSCRIBED') triggerCirugiaRefetch(); });

    // Realtime marcas "va a cirugía": un cambio en cirugia_marcas → refetch debounced. Mismo patrón
    // con guard de cirugiaMarcasWritingRef para no pisar el optimista (fetchCirugiaMarcas reemplaza).
    let marcasDebounce: ReturnType<typeof setTimeout> | null = null;
    const triggerMarcasRefetch = () => {
      if (diferirSiOculta('marcas')) return;
      if (marcasDebounce) clearTimeout(marcasDebounce);
      marcasDebounce = setTimeout(() => {
        if (cirugiaMarcasWritingRef.current > 0) { triggerMarcasRefetch(); return; }
        fetchCirugiaMarcas();
      }, 300);
    };
    const cirugiaMarcasChannel = supabase
      .channel('cirugia-marcas-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cirugia_marcas' }, triggerMarcasRefetch)
      .subscribe(status => { if (String(status) === 'SUBSCRIBED') triggerMarcasRefetch(); });

    return () => {
      pararBedPoll();
      clearInterval(ticketSafetyPoll);
      if (ticketRetryRef.current.timer) { clearTimeout(ticketRetryRef.current.timer); ticketRetryRef.current.timer = null; }
      ticketRetryRef.current.attempt = 0;
      if (ticketDebounce) clearTimeout(ticketDebounce);
      if (cleaningDebounce) clearTimeout(cleaningDebounce);
      if (mealsDebounce) clearTimeout(mealsDebounce);
      if (cirugiaDebounce) clearTimeout(cirugiaDebounce);
      if (routineDebounce) clearTimeout(routineDebounce);
      if (marcasDebounce) clearTimeout(marcasDebounce);
      supabase.removeChannel(ticketsChannel);
      supabase.removeChannel(limpiezasChannel);
      supabase.removeChannel(comandasChannel);
      supabase.removeChannel(cirugiaChannel);
      supabase.removeChannel(routineChannel);
      supabase.removeChannel(cirugiaMarcasChannel);
    };
  }, [token, fetchBeds, fetchTickets, fetchCleanings, fetchMeals, fetchCirugias, fetchRoutineCleanings, fetchCirugiaMarcas]);

  // ── Reconexión de Realtime al volver a FOREGROUND / recuperar red ────────────
  // En móvil, el SO congela el websocket al mandar la app a background; al volver, el socket puede
  // estar MUERTO y el cliente no lo detecta enseguida (su heartbeat estuvo congelado) → la grilla
  // deja de actualizarse hasta que el usuario refresca o re-loguea. Acá, en cada foreground (o al
  // recuperar red), hacemos DOS cosas: (1) un catch-up —refetch de todo— para que la data quede al
  // día al toque, sin importar el estado del socket; (2) un nudge de reconexión (realtime.connect()
  // es idempotente: reconecta si está caído, no-op si está vivo). Al reconectar, el cliente re-pide
  // el "pase" (getPase) → también refresca la auth que expira cada ~1h.
  //
  // Costos (13/11/2026): antes CADA foco o vuelta refetcheaba los 7 recursos. En desktop el foco salta
  // cada vez que se pasa de una ventana a otra, y la pestaña visible ya está al día por Realtime. Ahora:
  //   · vuelta tras una ausencia ≥ AUSENCIA_CATCHUP_MS, o recuperar red → catch-up completo (como antes);
  //   · vuelta más corta → solo lo que llegó por Realtime con la pestaña oculta (pendientesOcultaRef);
  //   · foco sin cambio de visibilidad → completo como mucho una vez cada FOCO_CATCHUP_MS.
  useEffect(() => {
    if (!token) return;
    let ocultaDesde = pestanaOculta() ? Date.now() : 0;
    let ultimoCompleto = Date.now(); // el efecto de polling acaba de traer todo
    let completoPendiente = false;   // se recuperó la red con la pestaña oculta
    const reconectarRealtime = () => {
      try {
        const rt: any = (supabase as any).realtime;
        if (rt && typeof rt.isConnected === 'function' && !rt.isConnected() && typeof rt.connect === 'function') rt.connect();
      } catch { /* best-effort */ }
    };
    const completo = () => {
      ultimoCompleto = Date.now();
      completoPendiente = false;
      pendientesOcultaRef.current.clear();
      ticketsEtagRef.current = null;
      fetchTickets(); fetchCleanings(); fetchMeals(); fetchCirugias(); fetchRoutineCleanings(); fetchCirugiaMarcas(); fetchBeds();
      reconectarRealtime();
    };
    const soloPendientes = () => {
      const pendientes = [...pendientesOcultaRef.current];
      pendientesOcultaRef.current.clear();
      for (const recurso of pendientes) {
        if (recurso === 'limpiezas') fetchCleanings();
        else if (recurso === 'comandas') fetchMeals();
        else if (recurso === 'cirugia') fetchCirugias();
        else if (recurso === 'rutina') fetchRoutineCleanings();
        else if (recurso === 'marcas') fetchCirugiaMarcas();
      }
      reconectarRealtime();
    };
    const onVis = () => {
      if (pestanaOculta()) { if (!ocultaDesde) ocultaDesde = Date.now(); return; }
      const ausencia = ocultaDesde ? Date.now() - ocultaDesde : 0;
      ocultaDesde = 0;
      if (completoPendiente || ausencia >= AUSENCIA_CATCHUP_MS) completo(); else soloPendientes();
    };
    // visibilitychange y focus disparan juntos al volver: el segundo encuentra ultimoCompleto recién
    // puesto y los pendientes vacíos, así que no repite nada.
    const onFocus = () => {
      if (pestanaOculta()) return;
      if (Date.now() - ultimoCompleto >= FOCO_CATCHUP_MS) completo(); else soloPendientes();
    };
    const onOnline = () => { if (pestanaOculta()) completoPendiente = true; else completo(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
    };
  }, [token, fetchBeds, fetchTickets, fetchCleanings, fetchMeals, fetchCirugias, fetchRoutineCleanings, fetchCirugiaMarcas]);

  // ── Resync de rol en caliente (para TODOS los usuarios) ──────────────────────
  // Los módulos/permisos sólo se hidratan en el login. Sin esto, cuando un admin edita
  // un rol, los usuarios con ese rol no ven el cambio en su navbar hasta re-loguear.
  // Lee la config vigente de /api/me (role-cache, 5 min) y actualiza la sesión si cambió.
  // Se dispara solo cada SYNC_ROL_MS (abajo) y también a mano desde el botón del sidebar.
  // Devuelve true si aplicó cambios (para dar feedback en el botón).
  const syncSessionRole = useCallback(async (): Promise<boolean> => {
    const roleName = currentUserRef.current?.roleName;
    if (!roleName) return false;
    try {
      const r = await authFetch(`/api/me?roleName=${encodeURIComponent(roleName)}`);
      if (!r.ok) return false;
      const { role, user } = await r.json();
      const prev = currentUserRef.current;
      if (!prev) return false;

      // Sectores del PROPIO usuario (no del rol). `user: null` = la lectura de SP falló → conservar
      // los actuales; vaciarlos por un hipo dejaría el dispositivo mudo, porque el heartbeat de push
      // regraba la suscripción con esta foto y una sub sin sectores no matchea nada. Ver api/me.ts.
      const nextAreas: Area[] = Array.isArray(user?.assignedAreas)
        ? (user.assignedAreas.map(String) as Area[])
        : (prev.assignedAreas ?? []);
      const areasChanged =
        JSON.stringify(prev.assignedAreas ?? []) !== JSON.stringify(nextAreas);

      // Rol borrado/renombrado: mantenemos la config vigente, pero los sectores igual se refrescan.
      if (!role) {
        if (!areasChanged) return false;
        const onlyAreas = { ...prev, assignedAreas: nextAreas };
        setCurrentUser(onlyAreas);
        localStorage.setItem(USER_KEY, JSON.stringify(onlyAreas));
        return true;
      }
      // NO bajar requiresIdentification a mitad de sesión si YA hay un operador identificado: el
      // cache de rol es per-lambda y puede devolver un valor viejo distinto al del login → un blip
      // apagaría el flag y haría desaparecer el operador + "Cambio de turno" del navbar (reaparecían
      // recién al recargar). Si el operador está seteado, la cuenta claramente usa identificación;
      // un apagado genuino se toma en el próximo login.
      const nextRequiresId = (operadorRef.current && (prev.requiresIdentification ?? false))
        ? true
        : !!role.requiresIdentification;
      const same =
        JSON.stringify(prev.modules ?? []) === JSON.stringify(role.modules ?? []) &&
        JSON.stringify(prev.permissions ?? []) === JSON.stringify(role.permissions ?? []) &&
        (prev.filterByFloors ?? false) === !!role.filterByFloors &&
        (prev.bypassLocationCheck ?? false) === !!role.bypassLocationCheck &&
        (prev.requiresIdentification ?? false) === nextRequiresId &&
        !areasChanged;
      if (same) return false; // sin cambios → no re-render
      const updated = {
        ...prev,
        modules: role.modules, permissions: role.permissions,
        filterByFloors: !!role.filterByFloors, bypassLocationCheck: !!role.bypassLocationCheck,
        requiresIdentification: nextRequiresId,
        assignedAreas: nextAreas,
      };
      setCurrentUser(updated);
      localStorage.setItem(USER_KEY, JSON.stringify(updated));
      return true;
    } catch { return false; /* mantiene la sesión actual */ }
  }, [authFetch]);

  useEffect(() => {
    if (!token || !currentUser?.roleName) return;
    syncSessionRole();
    // Corre también con la pestaña oculta (6 por hora): si un admin cambia los sectores de la cuenta,
    // la suscripción push de una PC en segundo plano tiene que enterarse igual.
    const id = setInterval(syncSessionRole, SYNC_ROL_MS);
    return () => clearInterval(id);
  }, [token, currentUser?.roleName, syncSessionRole]);

  // ── Auto-cierre de limpiezas (Opción B) ─────────────────────────────────────
  // Cierra las limpiezas que dejaron de aplicar cuando un traslado activo tomó la cama
  // (→ motivo TICKET). El cierre por PROGAL avanzado (→ motivo GAMMA) está DESACTIVADO por
  // pedido del negocio: consolidan a mano después de modificar PROGAL (ver el guard abajo).
  // Best-effort e idempotente (closedCleaningsRef evita repetir; el PATCH a Inactivo es
  // idempotente del lado server).
  useEffect(() => {
    if (cleanings.size === 0 || rawBeds.length === 0) return;
    // Toda la decisión (incluida la exención del limbo post-traslado) vive en
    // cleaningAutoCloseReason — función pura y testeada. Acá solo se ejecuta el cierre.
    const rawByLabel = new Map<string, Bed>(rawBeds.map(b => [b.label, b]));
    for (const [label, info] of cleanings) {
      if (!info.spItemId || closedCleaningsRef.current.has(info.spItemId)) continue;
      const reason = cleaningAutoCloseReason(rawByLabel.get(label)?.status, label, tickets);
      if (!reason) continue;
      // ⛔ Auto-cierre GAMMA DESACTIVADO (pedido del negocio, 2026-08-24).
      // GAMMA = "PROGAL avanzó la cama fuera de la app". Pero el flujo real es: el personal
      // MODIFICA PROGAL y RECIÉN DESPUÉS toca "Consolidar PROGAL" en la app. Como PROGAL siempre
      // cambia primero, este auto-cierre le ganaba de mano y cerraba la limpieza ANTES del paso
      // manual (y encima figuraba como "Traslado" en el historial). Ahora la marca de la azafata
      // se cierra SOLO por el consolidado manual (motivo CONSOLIDADO) o por un traslado REAL de la
      // app que tome la cama (motivo TICKET). La lógica de detección sigue viva e intacta en
      // cleaningAutoCloseReason → para RE-ACTIVAR: borrá este guard.
      // Seguridad visual: mergeBeds solo pinta "Limpia" sobre camas 'En preparación', así que una
      // cama ya Ocupada/Disponible NO se muestra limpia aunque la marca quede 'Activo' sin consolidar.
      // Tradeoff conocido: si la MISMA cama vuelve a 'En preparación' en un ciclo nuevo sin haberse
      // consolidado la marca vieja, esa marca podría reaparecer — antes GAMMA lo tapaba.
      // Excepción: la marca de "volvió a preparación" sí se cierra si PROGAL OCUPÓ la cama (internaron a alguien sin
      // pasar por la app): si no, cuando ese paciente se fuera y la consolidaran, la marca vieja la volvería a pintar sucia.
      if (reason === 'GAMMA' && !(info.sucia && rawByLabel.get(label)?.status === BedStatus.OCCUPIED)) continue;
      const spItemId = info.spItemId;
      closedCleaningsRef.current.add(spItemId); // evita disparos duplicados mientras el PATCH viaja
      setCleanings(prev => { const n = new Map(prev); n.delete(label); return n; });
      authFetch('/api/limpiezas', {
        method: 'PATCH',
        body: JSON.stringify({ spItemId, reason, version: APP_VERSION }),
      })
        // Si el cierre falla (HTTP no-ok o red), soltamos el candado para reintentar en el
        // próximo poll — sino la fila queda 'Activo' en SP y el overlay puede reaparecer falso.
        .then(r => { if (!r.ok) closedCleaningsRef.current.delete(spItemId); })
        .catch(() => { closedCleaningsRef.current.delete(spItemId); });
    }
  }, [rawBeds, tickets, cleanings, authFetch]);

  // ── Change detection — generate notifications from polling updates ───────────
  useEffect(() => {
    if (!currentUser || writingRef.current) return;

    // Snapshot key captures both status and destination so edits to destination
    // (without a status change) are detected and surfaced as "Modificación".
    const snapKey = (t: Ticket) => `${t.status}|${t.destination ?? ''}`;
    const prev = prevTicketSnapshotRef.current;
    const next = new Map(tickets.map(t => [t.id, snapKey(t)]));

    // Skip first load + suppress notifications for first 15 seconds after app start
    if (!initialLoadDoneRef.current || (Date.now() - appStartTimeRef.current < 15_000)) {
      prevTicketSnapshotRef.current = next;
      if (tickets.length > 0) initialLoadDoneRef.current = true;
      return;
    }

    // Helper to find bed area for a given label
    const areaOf = (label?: string | null) => label ? rawBeds.find(b => b.label === label)?.area : undefined;

    // Notif in-app relevante si:
    //   1) el rol tiene el permiso granular para ese tipo de notif (notif_new_ticket, etc.)
    //   2) si filtra por pisos, el área del ticket está en sus áreas asignadas.
    // El caso especial "Catering todo bloqueado" ya no hace falta: Catering simplemente
    // NO tiene los permisos notif_new_ticket / notif_status_update en su rol, así que
    // canReceiveNotif retorna false para esas notifs. Si en el futuro alguien le agrega
    // esos permisos en el ABM, Catering los recibe — comportamiento consistente.
    const isRelevant = (notif: Notification) => {
      if (!canReceiveNotif(currentUser, notif.type)) return false;
      if (!currentUser.filterByFloors) return true;
      if (!currentUser.assignedAreas?.length) return false;
      // Áreas efectivas: si un extremo es Sala de Espera (HRA) se remapea al piso real
      // del otro extremo, sino HRA (que todas las azafatas tienen) matchearía a todas.
      const { origin, dest } = effectiveHostessAreas(notif.originArea, notif.destinationArea);
      return Boolean(
        (origin && currentUser.assignedAreas.includes(origin)) ||
        (dest   && currentUser.assignedAreas.includes(dest))
      );
    };

    const newNotifs: Notification[] = [];

    for (const t of tickets) {
      const prevKey = prev.get(t.id);

      // No notificar sobre tickets ya cerrados que recién aparecen (ej: histórico al
      // cargar). Una TRANSICIÓN a cerrado (Consolidado/Cancelado) sí se notifica más
      // abajo — así admisión se entera de la finalización aunque el web-push falle.
      if ((t.status === TicketStatus.COMPLETED || t.status === TicketStatus.REJECTED) && prevKey === undefined) continue;

      // Pre-ticket (Presolicitud): la notif de "pedido de cama" a Admisión la maneja el webhook
      // (tipo PRE_TICKET). La detección local NO debe emitir "Nueva Solicitud" a las azafatas
      // mientras el pre-ticket no tenga destino; recién al convertirse (abajo) se trata como alta.
      //   Excepción: "Restablecer destino" (26/10/2026, también con la habitación lista). Un pedido VIVO vuelve a
      // Presolicitud y libera su cama: las azafatas del origen y del destino viejo lo tenían en la grilla (y quizás
      // el aviso "puede ser trasladado"). Se les avisa que ya no va. Quien restableció ya sembró el snapshot.
      if (t.status === TicketStatus.PRESOLICITUD) {
        const [prevStatus, prevDest] = (prevKey ?? '').split('|');
        if (prevStatus && prevStatus !== TicketStatus.PRESOLICITUD && prevDest) {
          newNotifs.push({
            id: `NOTIF-POLL-${t.id}-LIBERADO-${prevDest}`, isRead: false,
            timestamp: timestampOfTicketEvent(t),
            type: NotificationType.STATUS_UPDATE,
            title: 'Destino liberado',
            message: `${t.patientName}: ya no va a ${formatBedName(prevDest)}. Admisión liberó la cama; el pedido se vuelve a configurar.`,
            ticketId: t.id, sede: t.sede,
            originArea: areaOf(t.origin), destinationArea: areaOf(prevDest),
          });
        }
        continue;
      }

      // Urgencia / ingreso directo recién aparecida: nace "Por Consolidar" y NO hay nada que las azafatas
      // preparen (el paciente ya va a la cama). El aviso a Admisión lo manda el webhook (PRE_TICKET).
      // Sin esto, la detección local la mostraría como "Nueva Solicitud de Traslado" a los pisos.
      //   Y mientras es una urgencia, quien filtra por pisos (azafata) no recibe avisos de estado (cancelada /
      // consolidada) de un ticket que nunca vio: no pasó por su circuito.
      if (t.urgencia && (prevKey === undefined || currentUser?.filterByFloors)) continue;

      const originArea = areaOf(t.origin);
      const destArea   = areaOf(t.destination);

      if (prevKey === undefined) {
        // ── New ticket appeared ─────────────────────────────────────────
        // El creador ya recibió una notif local al crear; no duplicar vía polling.
        // (El skip aplica SOLO acá: para cambios de estado posteriores el creador —ej.
        // admisión— sí debe recibir notif, sino se pierde la finalización si falla el push.)
        if (t.createdById && String(t.createdById) === String(currentUser.id)) continue;
        const notif: Notification = {
          id: `NOTIF-POLL-${t.id}`, isRead: false,
          timestamp: timestampOfTicketEvent(t),
          type: NotificationType.NEW_TICKET,
          title: newTicketTitle(t.workflow),
          message: `${t.patientName}: ${t.origin} → ${t.destination ?? '?'}`,
          ticketId: t.id, sede: t.sede,
          originArea, destinationArea: destArea,
        };
        newNotifs.push(notif);
      } else if (prevKey !== snapKey(t)) {
        const [prevStatus, prevDestRaw] = prevKey.split('|');
        const prevDest = prevDestRaw || null;
        const destChanged = (prevDest ?? '') !== (t.destination ?? '');
        const statusChanged = prevStatus !== t.status;

        // Conversión de un pre-ticket (Presolicitud → estado vivo): Admisión configuró el destino.
        // NO es la edición de un traslado existente → es una solicitud que recién nace. Emitimos UNA
        // "Nueva Solicitud" y cortamos, sin el "Modificación de Solicitud / destino cambiado" (que
        // aparecía porque el destino pasó de vacío a la cama elegida).
        if (prevStatus === TicketStatus.PRESOLICITUD) {
          newNotifs.push({
            id: `NOTIF-POLL-${t.id}-CONV`, isRead: false,
            timestamp: timestampOfTicketEvent(t),
            type: NotificationType.NEW_TICKET,
            title: newTicketTitle(t.workflow),
            message: `${t.patientName}: ${t.origin} → ${t.destination ?? '?'}`,
            ticketId: t.id, sede: t.sede,
            originArea, destinationArea: destArea,
          });
          continue;
        }

        // A destination change always causes a status recalculation (WAITING_ROOM
        // ↔ IN_TRANSIT depending on whether the new bed was AVAILABLE or PREPARATION).
        // In that case the status-change notif ("Habitacion Lista", etc.) is misleading —
        // the real event is the edit, which is covered by the destination-change notifs
        // below. So: only emit a status-change notif when ONLY the status moved.
        if (statusChanged && !destChanged) {
          const label = statusChangeLabel(prevStatus, t.status);
          if (label) {
            newNotifs.push({
              id: `NOTIF-POLL-${t.id}-${t.status}`, isRead: false,
              timestamp: timestampOfTicketEvent(t),
              type: NotificationType.STATUS_UPDATE,
              title: label.title,
              message: `${t.patientName}: ${t.origin} → ${t.destination ?? '?'}`,
              ticketId: t.id, sede: t.sede,
              originArea, destinationArea: destArea,
            });
          }
        }

        if (destChanged) {
          // ── Destination edited (admin/admision modified the ticket) ──
          const prevDestArea = areaOf(prevDest);
          // Old destination area: traslado no viene más
          if (prevDestArea && prevDestArea !== destArea) {
            newNotifs.push({
              id: `NOTIF-POLL-${t.id}-CANCEL-${prevDest}`, isRead: false,
              timestamp: timestampOfTicketEvent(t),
              type: NotificationType.STATUS_UPDATE,
              title: 'Traslado Cancelado',
              message: `${t.patientName}: el traslado hacia ${prevDest} fue cancelado (destino modificado).`,
              ticketId: t.id, sede: t.sede,
              originArea: prevDestArea, destinationArea: prevDestArea,
            });
          }
          // New destination area: nueva solicitud llega
          if (destArea && destArea !== prevDestArea) {
            newNotifs.push({
              id: `NOTIF-POLL-${t.id}-NEW-${t.destination}`, isRead: false,
              timestamp: timestampOfTicketEvent(t),
              type: NotificationType.NEW_TICKET,
              title: newTicketTitle(t.workflow),
              message: `${t.patientName}: ${t.origin} → ${t.destination ?? '?'}`,
              ticketId: t.id, sede: t.sede,
              originArea, destinationArea: destArea,
            });
          }
          // Origin area: modificación de una solicitud existente
          if (originArea) {
            newNotifs.push({
              id: `NOTIF-POLL-${t.id}-MOD-${t.destination}`, isRead: false,
              timestamp: timestampOfTicketEvent(t),
              type: NotificationType.STATUS_UPDATE,
              title: 'Modificación de Solicitud',
              message: `${t.patientName}: destino cambiado a ${t.destination ?? '?'}.`,
              ticketId: t.id, sede: t.sede,
              originArea, destinationArea: destArea,
            });
          }
        }
      }
    }

    if (newNotifs.length > 0) {
      // La nueva reemplaza a una vieja con el mismo id (p. ej. un pre-ticket que se restableció y se volvió a
      // configurar repite NOTIF-POLL-<id>-CONV): sin esto quedaban keys de React duplicadas.
      const nuevosIds = new Set(newNotifs.map(x => x.id));
      setNotifications(n => [...newNotifs, ...n.filter(x => !nuevosIds.has(x.id))]);

      // Create toasts only for relevant notifications (filtered por permiso + área)
      const relevantToasts = newNotifs
        .filter(n => isRelevant(n))
        .map(n => ({ id: `TOAST-${n.id}`, notification: n }));
      if (relevantToasts.length > 0) {
        const toastIds = new Set(relevantToasts.map(x => x.id));
        setToasts(prev => [...relevantToasts, ...prev.filter(x => !toastIds.has(x.id))].slice(0, 5)); // max 5 toasts
        // Play sound once, with cooldown to avoid spam on reload
        if (!soundCooldownRef.current) {
          playNotificationSound();
          soundCooldownRef.current = true;
          setTimeout(() => { soundCooldownRef.current = false; }, 3000);
        }

        // NOTA: las notificaciones nativas del navegador/OS las emite EXCLUSIVAMENTE
        // el Service Worker vía Web Push (showNotification), que funciona con la
        // pestaña en foco, en segundo plano o cerrada. Antes acá también se disparaba
        // un `new window.Notification()` por cada notif relevante: en desktop se
        // sumaba al Web Push y al toast in-app para el MISMO evento (2-3 notifs casi
        // idénticas abajo a la derecha), sin tope ni dedupe → "lluvia" de notifs con
        // animación rota. Se eliminó ese canal de página; el toast in-app (arriba-
        // centro) cubre el foreground y el Web Push cubre el resto.
      }
    }

    prevTicketSnapshotRef.current = next;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tickets]);

  // ── SP write helpers ──────────────────────────────────────────────────────────
  // Both helpers can return a `conflict` when the server rejects with 409
  // (cama destino ya tomada por otro traslado activo). Callers must rollback the
  // optimistic update + alert in that case.
  type SpConflict = { error: string; conflictingTicketId?: string };

  const spCreate = async (ticket: Ticket): Promise<{ spItemId?: string; conflict?: SpConflict }> => {
    try {
      // Nombres de área reales (no labels de cama) para que el push de NEW_TICKET
      // filtre por área con la regla de HRA (Sala de Espera) igual que los cambios de estado.
      const originAreaName      = ticket.origin      ? rawBeds.find((b: Bed) => b.label === ticket.origin)?.area      : undefined;
      const destinationAreaName = ticket.destination ? rawBeds.find((b: Bed) => b.label === ticket.destination)?.area : undefined;
      const r = await authFetch('/api/tickets', {
        method: 'POST',
        body: JSON.stringify({ ...ticket, originAreaName, destinationAreaName, operador: getOperador(), version: APP_VERSION }),
      });
      if (r.status === 409) {
        const data = await r.json().catch(() => ({} as any));
        return { conflict: { error: data?.error ?? 'Cama destino ya asignada.', conflictingTicketId: data?.conflictingTicketId } };
      }
      if (!r.ok) return {};
      const { spItemId } = await r.json();
      return { spItemId: spItemId as string };
    } catch { return {}; }
  };

  const spUpdate = async (spItemId: string, updates: Partial<Ticket>, ticket?: Ticket): Promise<{ ok: boolean; conflict?: SpConflict }> => {
    try {
      // Include ticket context so push notifications have full info.
      // originArea / destinationArea are the real Gamma area names (not bed labels),
      // used server-side for precise subscriber filtering and for composing the
      // Catering-specific message (room + floor).
      const originArea      = ticket?.origin      ? rawBeds.find((b: Bed) => b.label === ticket.origin)?.area      : undefined;
      // El sector del destino es el de la cama que QUEDA: al editar el destino, `ticket` todavía trae la
      // cama vieja, y se guardaba el sector viejo (contra el que el servidor valida el piso de la azafata).
      const destLabel = updates.destination ?? ticket?.destination;
      const destinationArea = destLabel ? rawBeds.find((b: Bed) => b.label === destLabel)?.area : undefined;
      // SIN origin/destination: el servidor los escribía tal cual en cama_origen/cama_destino, y un
      // dispositivo con la lista atrasada devolvía el origen que el origen automático acababa de corregir
      // (QA del 20/10, v1.12.1). Cuando cambian, vienen en `updates`.
      const context = ticket ? {
        id: ticket.id,
        patientName: ticket.patientName,
        originArea,
        destinationArea,
        sede: ticket.sede,
      } : {};
      // Acción de azafata: el destino que estaba viendo. Si Admisión lo restableció/cambió, el server da 409.
      const expected = updates.intervenedByHostess === 'SI' && ticket?.destination ? { expectedDestination: ticket.destination } : {};
      const r = await authFetch('/api/tickets', {
        method: 'PATCH',
        body:   JSON.stringify({ spItemId, ...context, ...updates, ...expected, operador: getOperador(), version: APP_VERSION }),
      });
      if (r.status === 409) {
        const data = await r.json().catch(() => ({} as any));
        return { ok: false, conflict: { error: data?.error ?? 'Cama destino ya asignada.', conflictingTicketId: data?.conflictingTicketId } };
      }
      // Rechazos con motivo (permiso, piso, traslado inexistente, urgencia sin paciente): se muestra lo que
      // dice el servidor en vez de "error de conexión". Los callers ya revierten y avisan con `conflict.error`.
      if (r.status === 403 || r.status === 404 || r.status === 422) {
        const data = await r.json().catch(() => ({} as any));
        if (data?.error) return { ok: false, conflict: { error: String(data.error) } };
      }
      return { ok: r.ok };
    } catch { return { ok: false }; /* next poll will reconcile */ }
  };

  // Persiste un cambio optimista de ticket y, si el guardado en SP falla, REVIERTE el ticket
  // a su estado previo + avisa. Es la versión UPDATE del fix de creación: sin esto, un cambio
  // de estado que no persiste queda "fantasma" en la grilla y el poll de 8s lo borra sin avisar
  // (la azafata/admisión cree que la acción quedó y en realidad se perdió). Devuelve true si
  // persistió (o si no había spItemId que persistir), false si falló (ya hizo rollback + alert).
  const persistTicketUpdate = async (
    ticket: Ticket,
    updates: Partial<Ticket>,
    failMsg: string,
  ): Promise<boolean> => {
    if (!ticket.spItemId) return true;
    const snapshot: Ticket = { ...ticket };
    // Pre-seed el snapshot de change-detection con la clave optimista (igual que
    // handleEditTicket): así el effect de notificaciones no interpreta NUESTRO propio
    // cambio optimista como una transición entrante (el handler ya disparó su addNotification).
    prevTicketSnapshotRef.current.set(
      ticket.id,
      `${updates.status ?? ticket.status}|${updates.destination ?? ticket.destination ?? ''}`,
    );
    const { ok, conflict } = await spUpdate(ticket.spItemId, updates, ticket);
    if (ok) return true;
    // Rollback: re-seed el snapshot a la clave PREVIA ANTES del setTickets, para que el effect
    // no emita una notif espuria de "transición inversa" al revertir el cambio.
    prevTicketSnapshotRef.current.set(
      ticket.id,
      `${snapshot.status}|${snapshot.destination ?? ''}`,
    );
    setTickets(prev => prev.map(t => t.id === ticket.id ? snapshot : t));
    if (conflict) {
      const extra = conflict.conflictingTicketId ? ` (ticket ${conflict.conflictingTicketId})` : '';
      appAlert(`${conflict.error}${extra}`);
    } else {
      appAlert(failMsg);
    }
    return false;
  };

  const spLogEvent = async (ticketId: string, tipo: string): Promise<void> => {
    try {
      await authFetch('/api/ticket-events', {
        method: 'POST',
        body: JSON.stringify({
          ticketId,
          tipo,
          version: APP_VERSION,
          usuario: currentUser?.name ?? '',
          usuarioId: currentUser?.id ?? '',
          operador: getOperador(),
        }),
      });
    } catch { /* non-blocking */ }
  };

  // Registra una observación ligada al STATUS actual del ticket (lista 09.ObservacionesTraslados).
  // Sirve para que al auditar el historial se entienda por qué se demoró cada paso.
  const spLogObservation = async (ticketId: string, status: string, texto: string): Promise<boolean> => {
    try {
      const r = await authFetch('/api/ticket-observations', {
        method: 'POST',
        body: JSON.stringify({
          ticketId,
          status,
          texto,
          version: APP_VERSION,
          usuario: currentUser?.name ?? '',
          usuarioId: currentUser?.id ?? '',
          operador: getOperador(),
        }),
      });
      return r.ok;
    } catch { return false; }
  };

  // Las azafatas (u otros roles operativos) cargan observaciones en cualquier momento mientras
  // el ticket esté activo. La observación snapshotea el status del ticket en ese instante.
  const handleAddObservation = async (ticketId: string, texto: string): Promise<boolean> => {
    const clean = (texto ?? '').trim();
    if (!clean) return false;
    const ticket = tickets.find((t: Ticket) => t.id === ticketId);
    if (!ticket) return false;
    // Tickets ya cerrados (consolidados/cancelados): no se cargan desde Operativa; sus notas
    // post-cierre se agregan desde Historial → Auditar (path directo, no este handler).
    if (ticket.status === TicketStatus.COMPLETED || ticket.status === TicketStatus.REJECTED) return false;
    // La Azafata deja de cargar al llegar a "Por Consolidar": ya recibió al paciente, su parte
    // operativa terminó. Admisión/Admin sí pueden seguir anotando en esa etapa.
    if (currentUser?.role === Role.HOSTESS && ticket.status === TicketStatus.WAITING_CONSOLIDATION) return false;
    return spLogObservation(ticket.id, ticket.status, clean);
  };

  // ── Auth ──────────────────────────────────────────────────────────────────────
  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    setLoginLoading(true);
    try {
      const controller = new AbortController();
      const timeout    = setTimeout(() => controller.abort(), 10_000);
      let res: Response;
      try {
        res = await fetch('/api/auth', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ username: loginEmail, password: loginPass }),
          signal:  controller.signal,
        });
      } catch (fetchErr: any) {
        if (fetchErr?.name === 'AbortError') {
          setLoginError('Timeout: el servidor no respondió en 10 segundos. ¿Está corriendo "vercel dev --listen 3000"?');
        } else {
          setLoginError(`Error de red: ${fetchErr?.message ?? 'sin conexión al servidor'}`);
        }
        return;
      } finally {
        clearTimeout(timeout);
      }
      const data = await res.json();
      if (!res.ok) {
        // Rate limit (anti brute-force): el server devolvió 429 con retryAfterSeconds.
        if (res.status === 429) {
          const secs = Number(data?.retryAfterSeconds) || 900;
          const wait = secs < 60
            ? `${secs} segundo${secs === 1 ? '' : 's'}`
            : `${Math.ceil(secs / 60)} minuto${Math.ceil(secs / 60) === 1 ? '' : 's'}`;
          setLoginError(`Cuenta bloqueada por seguridad tras varios intentos fallidos. Probá de nuevo en ${wait}.`);
          return;
        }
        setLoginError(data.error ?? 'Credenciales incorrectas');
        return;
      }

      const user: User = data.user;

      // Si el rol filtra por pisos, las áreas asignadas vienen del campo PisosAzafata_u
      // de SP. Convertir el string semicolon-separated a array de Area en el frontend.
      // Sin esto, el filtro inicial de BedsView no se aplica y la suscripción push se
      // registra sin áreas → recibiría notifs de todo el hospital.
      if (user.filterByFloors && (data.user as any).assignedFloors) {
        const floorsStr = String((data.user as any).assignedFloors);
        const areaValues = Object.values(Area) as string[];
        user.assignedAreas = floorsStr
          .split(';')
          .map(s => s.trim())
          .filter(s => areaValues.includes(s)) as Area[];
      }

      // ── Location validation (skip for SUMAR superusers o roles con bypass) ──
      if (user.sede !== 'SUMAR' && !user.bypassLocationCheck) {
        const postValidateLogin = (coords: GeoCoords | null) =>
          fetch('/api/validate-location', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.token}` },
            body: JSON.stringify({ sede: user.sede, lat: coords?.lat, lng: coords?.lng }),
          }).then(r => r.json());

        try {
          // IP-first: reusamos la geo persistida (si vigente) o validamos sin geo, sin pedir
          // permiso. Solo pedimos GPS si la IP no alcanza y falta geo.
          let coords = geoNoPrompt(geoCacheRef);
          let locData = await postValidateLogin(coords);

          if (locData?.allowed === false && locData?.method === 'geo_unavailable' && !coords) {
            coords = await requestFreshGeo(geoCacheRef);
            if (coords) locData = await postValidateLogin(coords);
          }

          if (locData?.allowed === false) {
            setLoginError(locData.reason || 'Ubicación no autorizada para esta sede');
            return;
          }
        } catch {
          console.warn('[login] Location validation unavailable, proceeding');
        }
      }

      localStorage.setItem(TOKEN_KEY, data.token);
      localStorage.setItem('mediflow_version', APP_VERSION); // versión capturada en el login (para inspección/soporte)
      localStorage.setItem(USER_KEY,  JSON.stringify(user));
      setToken(data.token);
      setCurrentUser(user);
      setActiveRole(user.role as Role);
      // Landing view = primer módulo accesible (Acceso_RT del rol). Mapea a ViewMode.
      // Prioridad: Home → Operativa → Mapa de Camas → Historial. Default 'HOME' si el
      // rol no tiene `modules` (legacy / fail-open).
      const mods = (user.modules ?? []);
      const landingView: ViewMode =
        mods.includes('Home') ? 'HOME'
        : mods.includes('Operativa') ? 'REQUESTS'
        : mods.includes('Mapa de Camas') ? 'BEDS'
        : mods.includes('Historial') ? 'HISTORY'
        : mods.includes('Gestion Limpieza') ? 'REQUESTS'
        : mods.includes('Gestion Cirugia') ? 'REQUESTS'
        : mods.includes('Gestion Comandas') ? 'COMANDAS'
        : 'HOME';
      setCurrentView(landingView);
      // Si llegó a Operativa SOLO por tener Limpieza (o Cirugías, el Camillero), abrirle esa solapa: la
      // de Traslados no la puede ver y le quedaría una pantalla vacía. Al resto, Traslados: la solapa NO
      // se resetea al salir, y si antes en esta pestaña entró el Camillero, Admisión aterrizaba en Cirugías.
      if (!mods.includes('Operativa') && mods.includes('Gestion Limpieza')) setOperativaSubview('limpiezas');
      else if (!mods.includes('Operativa') && mods.includes('Gestion Cirugia')) setOperativaSubview('cirugias');
      else setOperativaSubview('traslados');

      // Pre-fetch beds + tickets so HOSTESS view has data immediately
      fetchBeds();
      fetchTickets();

      // Subscribe to Web Push notifications.
      // Si quedó en 'denied' el navegador ignora requestPermission(), así que acá no se puede
      // hacer nada más: se refleja en notificationPermission y el banner de App.tsx explica
      // cómo destrabarlo desde el candado. Antes esto fallaba mudo y el usuario nunca se enteraba.
      if ('Notification' in window) {
        if (window.Notification.permission === 'default') {
          await window.Notification.requestPermission();
        }
        setNotificationPermission(window.Notification.permission);
        if (window.Notification.permission === 'granted') {
          import('../lib/pushSubscription').then(({ subscribeToPush }) => {
            // Enviamos el NombreRol_RT (no el enum) para que el server-side pueda
            // hacer reverse-lookup contra 99.ABMRoles_Traslados.
            subscribeToPush(data.token, user.id, user.roleName ?? user.role, user.assignedAreas ?? [], user.sede);
          }).catch(() => {});
        }
      }
    } catch (err: any) {
      setLoginError(`Error inesperado: ${err?.message ?? String(err)}`);
    } finally {
      setLoginLoading(false);
    }
  };

  const handleLogout = useCallback(() => {
    // Baja de push de este dispositivo. Robusto a propósito:
    //  · NO depende del token (el DELETE ya no exige auth) → funciona también en el
    //    auto-logout por token vencido / revocación de ubicación.
    //  · `keepalive: true` → la request sobrevive si la PWA se cierra justo después.
    //  · Borra la fila en SP ANTES de `unsubscribe()` (mientras tenemos el endpoint).
    const t = localStorage.getItem(TOKEN_KEY);
    if ('serviceWorker' in navigator && 'PushManager' in window) {
      navigator.serviceWorker.ready
        .then(reg => reg.pushManager.getSubscription())
        .then(sub => {
          if (!sub) return;
          fetch('/api/push-subscribe', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) },
            body: JSON.stringify({ endpoint: sub.endpoint }),
            keepalive: true,
          }).catch(() => {});
          sub.unsubscribe().catch(() => {});
        })
        .catch(() => {});
    }

    // Reset refs de detección de cambios. Sin esto, al re-loguear en la misma pestaña
    // el detector de polling compara los tickets nuevos contra el snapshot del usuario
    // anterior y dispara notifs falsas para todos los tickets activos como si fueran
    // recién creados.
    initialLoadDoneRef.current    = false;
    appStartTimeRef.current       = Date.now();
    prevTicketSnapshotRef.current = new Map();
    soundCooldownRef.current      = false;
    ticketsEtagRef.current        = null;
    bedsEtagRef.current           = null;
    resetSupabasePase();          // invalida el pase cacheado → el próximo login lo re-mintea
    // El histórico es del usuario anterior (y ya viene recortado por SU sede/áreas):
    // si no se limpia, el próximo login lo ve por un instante antes del primer fetch.
    allTicketsFetchedAtRef.current = 0;
    allTicketsLoadedRef.current    = false;
    lastRangeKeyRef.current        = '';
    historySeqRef.current++;                 // invalida cualquier fetch en vuelo del user anterior
    { const d = isoTodayLocal(); historyRangeRef.current = { from: d, to: d }; setHistoryRangeState({ from: d, to: d }); }

    // Reset state in-memory para que el próximo login no arranque mostrando
    // dropdown/banner con datos del user anterior por un instante.
    setTickets([]);
    setTicketsLoaded(false);
    setTicketsError(null);
    setAllTickets([]);
    setNotifications([]);
    setToasts([]);
    setUnreadSpNotifications([]);
    setRawBeds([]);

    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(OPERADOR_KEY);
    setToken(null);
    setCurrentUser(null);
    setOperadorState(null);
    setExpirySoon(false);
    setMinutesLeft(0);
  }, []);

  // ── Filtered data ─────────────────────────────────────────────────────────────
  // Notificaciones del dropdown (in-app). Mismo criterio que el detector de polling:
  // permiso granular por tipo de notif + filtro por pisos si aplica.
  const filteredNotifications = useMemo<Notification[]>(() => {
    if (!currentUser) return [];
    return notifications.filter((n: Notification) => {
      if (!canReceiveNotif(currentUser, n.type)) return false;
      if (!currentUser.filterByFloors) return true;
      if (!currentUser.assignedAreas?.length) return false;
      // Áreas efectivas: HRA (Sala de Espera) se remapea al piso real del otro extremo.
      const { origin, dest } = effectiveHostessAreas(n.originArea, n.destinationArea);
      const isOrigin = origin && currentUser.assignedAreas?.includes(origin);
      const isDest   = dest   && currentUser.assignedAreas?.includes(dest);
      return Boolean(isOrigin || isDest);
    });
  }, [notifications, currentUser]);

  // Campanita: historial 24h de SP (persistente, sobrevive refresh) + notis en vivo de
  // la sesión que todavía no estén en SP (dedup por ticketId+type → SP gana porque trae
  // el id real para marcar leída). Sin tope de cantidad: se muestran todas las de 24h
  // (el panel ya es scrolleable por max-h, así que no se expande infinito).
  const bellNotifications = useMemo<Notification[]>(() => {
    const seen = new Set(
      notificationHistory.filter(n => n.ticketId).map(n => `${n.ticketId}|${n.type}`),
    );
    const liveExtra = filteredNotifications.filter(
      n => !(n.ticketId && seen.has(`${n.ticketId}|${n.type}`)),
    );
    const history = currentUser
      ? notificationHistory.filter(n => canReceiveNotif(currentUser, n.type)) // defensivo si cambió el rol
      : notificationHistory;
    // Defensa en profundidad: colapsar filas duplicadas que el fanout por suscripción
    // (un POST a 10.Notificaciones por endpoint) pudo haber dejado en SP. Key por evento:
    // ticketId|type|minuto, con fallback type|title|message|minuto para DIET/FASTING
    // (que no llevan ticketId). El "minuto" sale del timestamp ya truncado a minuto por
    // formatDateTime ("DD/MM/YY HH:mm"), así que duplicados con idéntico Fecha_N colapsan.
    // Conserva el id REAL de SP (para marcar-como-leída) y queda no-leída si CUALQUIER
    // duplicada está no-leída. Ambas listas vienen newest-first → se conserva la más nueva.
    const dedupKey = (n: Notification) =>
      n.ticketId
        ? `${n.ticketId}|${n.type}|${n.timestamp}`
        : `${n.type}|${n.title}|${n.message}|${n.timestamp}`;
    const merged = new Map<string, Notification>();
    for (const n of [...liveExtra, ...history]) {
      const k = dedupKey(n);
      const prev = merged.get(k);
      if (!prev) { merged.set(k, n); continue; }
      const keepId = !prev.id.startsWith('NOTIF-') ? prev.id
                   : (!n.id.startsWith('NOTIF-') ? n.id : prev.id);
      merged.set(k, { ...prev, id: keepId, isRead: prev.isRead && n.isRead });
    }
    return [...merged.values()];
  }, [notificationHistory, filteredNotifications, currentUser]);

  // El recorte por sede + áreas del rol se aplica IGUAL a la lista viva y al histórico, así
  // que vive en un helper en vez de duplicarse. Antes había una sola lista y esto era el
  // cuerpo del useMemo.
  const scopeTickets = useCallback((input: Ticket[]) => {
    let result = input;
    if (currentUser?.sede !== SedeType.SUMAR)
      result = result.filter(t => t.sede === currentUser?.sede);

    // Si el rol filtra por pisos, restringir tickets a sus sectores. La regla (incluido "lo que creó no lo
    // pierde" y el fallo ABIERTO cuando el mapa de camas no permite ubicar el ticket) vive en
    // lib/ticketFilters.ts → makeAreaScope, y es la ÚNICA: RequestsView ya no vuelve a filtrar por área.
    if (currentUser?.filterByFloors && currentUser.assignedAreas?.length) {
      result = result.filter(makeAreaScope(currentUser, beds));
    }
    return result;
  }, [currentUser, beds]);

  const filteredTickets = useMemo(() => {
    let result = scopeTickets(tickets);

    // Base para Historial y Monitor: sale del MERGE (histórico + vivo), no del poll.
    // El poll ya no trae los cerrados viejos — si esto siguiera saliendo de `tickets`,
    // las dos vistas quedarían vacías.
    const baseFiltered = scopeTickets(mergedTickets);

    if (requestsSearchTerm) {
      const term = requestsSearchTerm.toLowerCase();
      // También por ID ("TSL-…"): el buscador de Operativa dice "Paciente o ID" y el filtro de RequestsView
      // (que sí mira el id) corre DESPUÉS de este, así que sin esto la búsqueda por ID nunca encontraba nada.
      result = result.filter(t =>
        t.id.toLowerCase().includes(term) ||
        t.patientName.toLowerCase().includes(term) ||
        t.origin.toLowerCase().includes(term) ||
        t.destination?.toLowerCase().includes(term),
      );
    }

    return { sorted: [...result].sort((a, b) => {
      const valA = a[sortConfig.key] || '';
      const valB = b[sortConfig.key] || '';
      if (valA < valB) return sortConfig.direction === 'asc' ? -1 : 1;
      if (valA > valB) return sortConfig.direction === 'asc' ?  1 : -1;
      return 0;
    }), baseFiltered };
  }, [tickets, mergedTickets, scopeTickets, requestsSearchTerm, sortConfig]);

  // ── Ticket actions ────────────────────────────────────────────────────────────
  const addNotification = (params: {
    type: NotificationType; title: string; message: string;
    ticketId?: string; sede: SedeType; originArea?: Area; destinationArea?: Area;
  }) => {
    setNotifications(prev => [{
      id: `NOTIF-${Date.now()}`, isRead: false,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      ...params,
    }, ...prev]);
  };

  // Aviso del bloqueo "un solo traslado/pre-ticket activo por cama de origen" (texto en lib/originBed.ts).
  // Nombra al paciente del ticket que bloquea; si es OTRO que el que hoy ocupa la cama, el ticket quedó
  // huérfano y se indica cancelarlo desde Operativa (caso real 14/10/2026 en ITR).
  const alertOriginBedBusy = (existing: Ticket) => {
    const { title, message } = describeOriginBedBusy(existing, rawBeds);
    appAlert(message, { title });
  };

  const handleCreateTicket = async (data: Partial<Ticket> & { reason?: string }) => {
    if (!can(currentUser, 'crear_ticket')) {
      appAlert('Tu rol no tiene permiso para crear solicitudes.'); return;
    }
    // Traslado Interno requiere siempre un motivo (fusión con cambio de habitación).
    if (data.workflow === WorkflowType.INTERNAL && !(data.reason || data.changeReason)) {
      appAlert('Debe seleccionar un motivo para el Traslado Interno.'); return;
    }
    setTicketActionLoading(true);
    writingRef.current = true;

    // Los aislamientos ya NO se cargan desde la app: la fuente única es PROGAL (vienen
    // en el enrich de la cama). El traslado solo crea el ticket.

    try { await _createTicket(data); } finally {
      // wait a beat then unlock polling and sync
      setTimeout(async () => {
        writingRef.current = false;
        ticketsEtagRef.current = null; // invalidate ETag to force fresh fetch
        await fetchTickets();
        setTicketActionLoading(false);
      }, 1000);
      // Segundo refetch diferido: SharePoint tiene latencia de read-after-write, así que el
      // fetch a 1s puede no traer el ticket recién creado y el optimista parpadearía hasta el
      // poll de 8s. Reintentamos a ~4.5s (mismo patrón que handleEditTicket/handleConsolidate).
      setTimeout(() => { ticketsEtagRef.current = null; fetchTickets(); }, 4500);
    }
  };

  const _createTicket = async (data: Partial<Ticket>) => {
    if (!can(currentUser, 'crear_ticket')) return;

    // Block duplicate: no two active transfers for the same origin bed
    const existingActive = tickets.find(t => t.origin === data.origin && isActiveTicket(t));
    if (existingActive) { alertOriginBedBusy(existingActive); return; }

    const sourceBed = beds.find(b => b.label === data.origin);
    const targetBed = beds.find(b => b.label === data.destination);
    if (!sourceBed || sourceBed.status !== BedStatus.OCCUPIED) { appAlert('La cama de origen debe estar OCUPADA.'); return; }
    if (!targetBed || (targetBed.status !== BedStatus.AVAILABLE && targetBed.status !== BedStatus.PREPARATION)) { appAlert('La cama de destino debe estar DISPONIBLE o EN PREPARACIÓN.'); return; }

    // ID format: TSL-(UserID)-ddmmyyyyhhmmss
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const ticketId = `TSL-${currentUser?.id ?? '0'}-${pad(now.getDate())}${pad(now.getMonth() + 1)}${now.getFullYear()}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

    // Dest available → "Habitacion Lista" + dest "Asignada"
    // Dest preparation → "Esperando Habitacion" + dest keeps "En preparación"
    // Dest available PERO habitación compartida con la cama contigua ocupada → también "Esperando
    // Habitacion": una cama en verde no garantiza que esté armada (ver lib/roomCheck.ts), así que la
    // azafata tiene que confirmarla antes de que Coordinación mande al paciente.
    const roomCheck = roomCheckFor(beds, data.destination, data.origin, undefined);
    const destState = destinationState(targetBed.status, roomCheck);
    const isDestAvailable = destState.isDestAvailable;

    const newTicket: Ticket = {
      id:                      ticketId,
      sede:                    currentUser?.sede || SedeType.HPR,
      patientName:             data.patientName || sourceBed.patientName || 'Paciente',
      patientCode:             sourceBed.patientCode,
      origin:                  data.origin!,
      originBedCode:           sourceBed.bedCode,
      originBedStatus:         BedStatus.OCCUPIED,
      destination:             data.destination!,
      destinationBedCode:      targetBed.bedCode,
      destinationBedStatus:    destState.destinationBedStatus,
      workflow:                data.workflow || WorkflowType.INTERNAL,
      status:                  destState.status,
      createdAt:               now.toISOString(),
      date:                    now.toISOString().split('T')[0],
      isBedClean:              false,
      isReasonValidated:       true,
      targetBedOriginalStatus: targetBed.status,
      financier:               data.itrSource || sourceBed.institution,
      createdBy:               currentUser?.name,
      createdById:             currentUser?.id,
      itrSource:               data.itrSource,
      // Both NewRequestModal y EditRequestModal mandan el motivo como `reason` en el payload;
      // aceptamos también `changeReason` por compatibilidad con llamadas internas.
      changeReason:            (data as any).reason ?? data.changeReason,
      observations:            data.observations,
      // Snapshot del tipo de internación del paciente (admissionTypeCode: 'Q' quirúrgica, etc.). Lo usa
      // notify-push para el aviso de ingreso quirúrgico a Enfermería (workflow ITR_TO_FLOOR + 'Q').
      tipoInternacion:         sourceBed.admissionTypeCode,
      habCompartida:           roomCheck.shared,
      intervenedByHostess:     'NO',
    };

    setTickets(prev => [newTicket, ...prev]);
    addNotification({
      type:            NotificationType.NEW_TICKET,
      title:           targetBed.status === BedStatus.PREPARATION ? 'Traslado en Preparación' : 'Solicitud de Traslado',
      message:         targetBed.status === BedStatus.PREPARATION
        ? `${newTicket.patientName}: ${newTicket.origin} → ${newTicket.destination} (En Preparación)`
        : `Confirmar disponibilidad de ${newTicket.destination} para ${newTicket.patientName}${roomCheck.required ? ` (${describeRoomCheck(roomCheck)})` : ''}`,
      ticketId: newTicket.id, sede: newTicket.sede,
      originArea: sourceBed.area, destinationArea: targetBed.area,
    });
    setCurrentView('REQUESTS');

    const { spItemId, conflict } = await spCreate(newTicket);
    if (conflict) {
      // Rollback the optimistic insert — another admin grabbed the bed first.
      setTickets((prev: Ticket[]) => prev.filter((t: Ticket) => t.id !== newTicket.id));
      const extra = conflict.conflictingTicketId ? ` (ticket ${conflict.conflictingTicketId})` : '';
      appAlert(`${conflict.error}${extra}`);
      return;
    }
    if (!spItemId) {
      // El POST falló y NO fue conflicto (error de red, throttle agotado o 5xx tras los
      // reintentos del server). Sin esto, el ticket optimista quedaba "fantasma" en la
      // grilla y el poll de 8s lo borraba SIN avisar → el bug de traslados que
      // "se cargan y desaparecen". Hacemos rollback + aviso para que la usuaria se entere.
      setTickets((prev: Ticket[]) => prev.filter((t: Ticket) => t.id !== newTicket.id));
      appAlert('No pudimos confirmar el guardado del traslado. Esperá unos segundos: si aparece en la grilla, ya quedó cargado; si NO aparece, volvé a cargarlo.');
      return;
    }
    setTickets(prev => prev.map(t => t.id === newTicket.id ? { ...t, spItemId } : t));
    spLogEvent(newTicket.id, 'Solicitud Creada');
  };

  // ── Pre-ticket (Coordinadora) ────────────────────────────────────────────────
  // La observación del traslado = los requisitos tildados (lo que ve/edita Admisión). Se guardan
  // ADEMÁS estructurados en requisitosCama para medir. Ver docs/planes/pre-ticket.md.
  const composeRequisitosObs = (requisitos: string[], freeText?: string): string => {
    const reqs = (requisitos ?? []).filter(Boolean);
    const reqPart = reqs.length ? `Requisitos: ${reqs.join(', ')}` : '';
    const free = (freeText ?? '').trim();
    return [reqPart, free].filter(Boolean).join(' — ');
  };

  // ── Urgencia / ingreso directo (Coordinadora) ────────────────────────────────
  // El paciente va DIRECTO a la cama, sin pasar por Admisión, y por lo general todavía no está internado
  // en PROGAL. Coordinación tipea nombre y apellido (campo libre) + destino; el ticket nace "Por
  // Consolidar" (Admisión tiene que ingresarlo en PROGAL) con el flag `urgencia`, SIN código de paciente.
  // Para consolidar, Admisión lo VINCULA a un paciente real (handleConsolidate + gate del servidor): sino la
  // trayectoria quedaría flotando, asociada a un nombre libre.
  // Variante INTERNADO (06/10/2026): el paciente ya está en el mapa (p. ej. se descompensa en el piso y va a
  // UTI). Se elige su cama → el ticket sale de esa cama con código + evento reales, sin nombre declarado;
  // en el mapa y al consolidar se comporta como un traslado normal "Por Consolidar" (el origen pasa a
  // En preparación). Ver isUrgenciaSinOrigen.
  const createUrgenciaTicket = async (data: { urgenciaPaciente?: 'INTERNADO' | 'NO_INTERNADO'; originBedLabel?: string; pacienteNombre?: string; destinoBedLabel?: string; observations?: string; requisitos?: string[] }) => {
    const internado = data.urgenciaPaciente === 'INTERNADO';
    const sourceBed = internado ? beds.find(b => b.label === data.originBedLabel) : undefined;
    if (internado) {
      if (!sourceBed || sourceBed.status !== BedStatus.OCCUPIED || !sourceBed.patientName) {
        appAlert('Seleccioná un paciente internado.'); return;
      }
      // Un solo traslado/pre-ticket activo por cama de origen (mismo criterio que el pre-ticket).
      const existingActive = tickets.find(t => t.origin === sourceBed.label && isActiveTicket(t));
      if (existingActive) { alertOriginBedBusy(existingActive); return; }
    }
    const nombre = internado ? (sourceBed!.patientName || '') : (data.pacienteNombre ?? '').trim().replace(/\s+/g, ' ');
    if (!internado && nombre.length < 3) { appAlert('Cargá nombre y apellido del paciente.'); return; }
    const targetBed = beds.find(b => b.label === data.destinoBedLabel);
    if (!targetBed || (targetBed.status !== BedStatus.AVAILABLE && targetBed.status !== BedStatus.PREPARATION)) {
      appAlert('La cama destino debe estar DISPONIBLE o EN PREPARACIÓN.'); return;
    }
    if (isHitArea(targetBed.area) || isHraArea(targetBed.area)) {
      appAlert('La cama destino no puede estar en ITR ni en la Sala de Espera.'); return;
    }

    setTicketActionLoading(true);
    writingRef.current = true;

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const ticketId = `TSL-${currentUser?.id ?? '0'}-${pad(now.getDate())}${pad(now.getMonth() + 1)}${now.getFullYear()}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

    const newTicket: Ticket = {
      id:                      ticketId,
      sede:                    currentUser?.sede || SedeType.HPR,
      patientName:             nombre,
      // No internado: se vincula al consolidar. Internado: ya viene con el paciente real de su cama.
      patientCode:             sourceBed?.patientCode,
      origin:                  sourceBed ? sourceBed.label : ORIGEN_URGENCIA,
      originBedCode:           sourceBed?.bedCode,
      originBedStatus:         sourceBed ? BedStatus.OCCUPIED : undefined,
      financier:               sourceBed?.institution,
      eventoInternacion:       sourceBed ? (bedEventKey(sourceBed) || undefined) : undefined,
      destination:             targetBed.label,
      destinationBedCode:      targetBed.bedCode,
      destinationBedStatus:    BedStatus.OCCUPIED,
      workflow:                WorkflowType.PRE_TICKET,
      status:                  TicketStatus.WAITING_CONSOLIDATION,
      createdAt:               now.toISOString(),
      date:                    now.toISOString().split('T')[0],
      isBedClean:              false,
      isReasonValidated:       true,
      targetBedOriginalStatus: targetBed.status,
      createdBy:               currentUser?.name,
      createdById:             currentUser?.id,
      changeReason:            MOVIMIENTO_URGENCIA,
      // Los requisitos se guardan igual que en un pre-ticket (texto para Admisión + snapshot estructurado).
      observations:            composeRequisitosObs(data.requisitos ?? [], data.observations) || undefined,
      requisitosCama:          (data.requisitos ?? []).filter(Boolean),
      urgencia:                true,
      pacienteDeclarado:       sourceBed ? undefined : nombre,
      intervenedByHostess:     'NO',
    };

    setTickets(prev => [newTicket, ...prev]);
    setCurrentView('REQUESTS');
    try {
      const { spItemId, conflict } = await spCreate(newTicket);
      if (conflict || !spItemId) {
        setTickets(prev => prev.filter(t => t.id !== newTicket.id)); // rollback del optimista
        appAlert(conflict?.error ?? 'No pudimos confirmar el guardado de la urgencia. Volvé a intentarlo.');
        return;
      }
      setTickets(prev => prev.map(t => t.id === newTicket.id ? { ...t, spItemId } : t));
      spLogEvent(newTicket.id, sourceBed ? `Ingreso por urgencia (paciente internado en ${sourceBed.label})` : 'Ingreso por urgencia');
    } finally {
      setTimeout(async () => { writingRef.current = false; ticketsEtagRef.current = null; await fetchTickets(); setTicketActionLoading(false); }, 1000);
      setTimeout(() => { ticketsEtagRef.current = null; fetchTickets(); }, 4500);
    }
  };

  // La Coordinadora crea un pre-ticket: elige un paciente (por su cama ocupada), un movimiento y los
  // requisitos. NO tiene destino — status 'Presolicitud', workflow PRE_TICKET. Admisión lo completa
  // después ("Configurar destino") y lo convierte en un traslado vivo.
  const createPreTicket = async (data: {
    originBedLabel: string; movimiento: string; requisitos: string[]; observations?: string;
    urgencia?: boolean; urgenciaPaciente?: 'INTERNADO' | 'NO_INTERNADO'; pacienteNombre?: string; destinoBedLabel?: string;
  }) => {
    if (!can(currentUser, 'crear_pre_ticket')) { appAlert('Tu rol no tiene permiso para crear pre-tickets.'); return; }
    if (data.urgencia) { await createUrgenciaTicket(data); return; }
    if (!data.originBedLabel || !data.movimiento) { appAlert('Seleccioná el paciente y el movimiento.'); return; }
    const sourceBed = beds.find(b => b.label === data.originBedLabel);
    if (!sourceBed) { appAlert('No se encontró la cama del paciente seleccionado.'); return; }

    // Evitar duplicados: un solo traslado/pre-ticket activo por cama de origen.
    const existingActive = tickets.find(t => t.origin === data.originBedLabel && isActiveTicket(t));
    if (existingActive) { alertOriginBedBusy(existingActive); return; }

    setTicketActionLoading(true);
    writingRef.current = true;

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const ticketId = `TSL-${currentUser?.id ?? '0'}-${pad(now.getDate())}${pad(now.getMonth() + 1)}${now.getFullYear()}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

    const newTicket: Ticket = {
      id:                  ticketId,
      sede:                currentUser?.sede || SedeType.HPR,
      patientName:         sourceBed.patientName || 'Paciente',
      patientCode:         sourceBed.patientCode,
      origin:              data.originBedLabel,
      originBedCode:       sourceBed.bedCode,
      originBedStatus:     BedStatus.OCCUPIED,
      destination:         null,
      workflow:            WorkflowType.PRE_TICKET,
      status:              TicketStatus.PRESOLICITUD,
      createdAt:           now.toISOString(),
      date:                now.toISOString().split('T')[0],
      isBedClean:          false,
      isReasonValidated:   true,
      financier:           sourceBed.institution,
      createdBy:           currentUser?.name,
      createdById:         currentUser?.id,
      changeReason:        data.movimiento, // el "motivo" = el movimiento elegido
      observations:        composeRequisitosObs(data.requisitos, data.observations) || undefined,
      requisitosCama:      (data.requisitos ?? []).filter(Boolean),
      intervenedByHostess: 'NO',
    };

    setTickets(prev => [newTicket, ...prev]);
    setCurrentView('REQUESTS');
    try {
      const { spItemId, conflict } = await spCreate(newTicket);
      if (conflict || !spItemId) {
        setTickets(prev => prev.filter(t => t.id !== newTicket.id));
        appAlert(conflict?.error ?? 'No pudimos confirmar el guardado del pre-ticket. Volvé a intentarlo.');
        return;
      }
      setTickets(prev => prev.map(t => t.id === newTicket.id ? { ...t, spItemId } : t));
      spLogEvent(newTicket.id, 'Pre-ticket creado');
    } finally {
      setTimeout(async () => { writingRef.current = false; ticketsEtagRef.current = null; await fetchTickets(); setTicketActionLoading(false); }, 1000);
      setTimeout(() => { ticketsEtagRef.current = null; fetchTickets(); }, 4500);
    }
  };

  // Admisión "Configura destino": elige la cama destino (+ ajusta la observación) y CONVIERTE el
  // pre-ticket en traslado vivo. El workflow queda PRE_TICKET (badge "Pre-Ticket"); solo cambia el
  // status (Presolicitud → Habitacion Lista / Esperando Habitacion). Ver docs/planes/pre-ticket.md.
  const completePreTicket = async (ticketId: string, data: { destination: string; observations?: string }) => {
    if (!can(currentUser, 'completar_pre_ticket')) { appAlert('Tu rol no tiene permiso para configurar destinos.'); return; }
    const pre = tickets.find(t => t.id === ticketId);
    if (!pre || pre.status !== TicketStatus.PRESOLICITUD) { appAlert('El pre-ticket ya no está disponible.'); return; }
    if (!pre.spItemId) { appAlert('El pre-ticket todavía no terminó de guardarse. Esperá unos segundos.'); return; }
    const targetBed = beds.find(b => b.label === data.destination);
    if (!targetBed || (targetBed.status !== BedStatus.AVAILABLE && targetBed.status !== BedStatus.PREPARATION)) {
      appAlert('El destino debe estar DISPONIBLE o EN PREPARACIÓN.'); return;
    }

    setTicketActionLoading(true);
    writingRef.current = true;
    // Los requisitos del pre-ticket (colchón, autólisis…) y una habitación compartida con la cama
    // contigua ocupada obligan a que la azafata confirme "Habitación Lista" aunque la cama esté verde.
    const roomCheck = roomCheckFor(beds, data.destination, pre.origin, pre.requisitosCama);
    const destState = destinationState(targetBed.status, roomCheck);
    const updates: Partial<Ticket> = {
      status:               destState.status,
      destination:          data.destination,
      destinationBedCode:   targetBed.bedCode,
      destinationBedStatus: destState.destinationBedStatus,
      habCompartida:        roomCheck.shared,
      observations:         data.observations ?? pre.observations,
    };
    const updatedTicket: Ticket = { ...pre, ...updates, targetBedOriginalStatus: targetBed.status };
    setTickets(prev => prev.map(t => t.id === ticketId ? updatedTicket : t));
    try {
      const { ok, conflict } = await spUpdate(pre.spItemId, updates, updatedTicket);
      if (!ok) {
        setTickets(prev => prev.map(t => t.id === ticketId ? pre : t)); // rollback
        const extra = conflict?.conflictingTicketId ? ` (ticket ${conflict.conflictingTicketId})` : '';
        appAlert(`${conflict?.error ?? 'No pudimos configurar el destino. Volvé a intentarlo.'}${extra}`);
        return;
      }
      spLogEvent(ticketId, 'Destino configurado');
    } finally {
      setTimeout(async () => { writingRef.current = false; ticketsEtagRef.current = null; await fetchTickets(); setTicketActionLoading(false); }, 1000);
      setTimeout(() => { ticketsEtagRef.current = null; fetchTickets(); }, 4500);
    }
  };

  // "Restablecer destino" (20/10/2026): el pre-ticket configurado vuelve a "Presolicitud" y libera la cama
  // destino — le dieron esa cama a un paciente más urgente y antes había que cancelar y volver a cargar.
  // Hasta que arranca el traslado (también con la habitación lista). El servidor fija los campos (validarRestablecerDestino).
  // `destinoVisto`: la cama que tenía el pedido cuando se abrió la confirmación (si cambió, no se libera otra).
  const restablecerDestinoPreTicket = async (ticketId: string, motivo?: string, destinoVisto?: string | null): Promise<boolean> => {
    if (!can(currentUser, 'completar_pre_ticket')) { appAlert('Tu rol no tiene permiso para configurar destinos.'); return false; }
    const t = tickets.find(x => x.id === ticketId);
    if (!t || !puedeRestablecerDestino(t)) { appAlert('Este pre-ticket ya no se puede restablecer: el traslado ya empezó o cambió de estado.'); return false; }
    if (!t.spItemId) { appAlert('El pre-ticket todavía no terminó de guardarse. Esperá unos segundos.'); return false; }
    if (destinoVisto && destinoVisto !== t.destination) { appAlert('El destino de este pre-ticket cambió mientras confirmabas. Revisalo y volvé a intentar.'); return false; }
    writingRef.current = true;
    prevTicketSnapshotRef.current.set(t.id, `${TicketStatus.PRESOLICITUD}|`);
    const reset: Ticket = { ...t, status: TicketStatus.PRESOLICITUD, destination: null, destinationBedCode: undefined,
      destinationBedStatus: undefined, targetBedOriginalStatus: undefined, habCompartida: false,
      intervenedByHostess: 'NO', canCancel: true }; // la intervención era sobre la cama liberada (el server la reinicia)
    setTickets(prev => prev.map(x => x.id === t.id ? reset : x));
    try {
      const r = await authFetch('/api/tickets', {
        method: 'PATCH',
        body: JSON.stringify({ id: t.id, restablecerDestino: true, destino: t.destination, motivo: (motivo ?? '').trim(),
          usuario: currentUser?.name ?? '', usuarioId: currentUser?.id ?? '', operador: getOperador(), version: APP_VERSION }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({} as any));
        setTickets(prev => prev.map(x => x.id === t.id ? t : x)); // rollback
        prevTicketSnapshotRef.current.set(t.id, `${t.status}|${t.destination ?? ''}`);
        appAlert(err?.error ?? 'No se pudo restablecer el destino. Volvé a intentarlo.');
        return false;
      }
      return true; // el evento de la trayectoria lo deja el servidor
    } catch {
      setTickets(prev => prev.map(x => x.id === t.id ? t : x));
      prevTicketSnapshotRef.current.set(t.id, `${t.status}|${t.destination ?? ''}`);
      appAlert('No se pudo restablecer el destino (sin conexión).');
      return false;
    } finally {
      setTimeout(() => { writingRef.current = false; ticketsEtagRef.current = null; fetchTickets(); }, 1000);
    }
  };

  // ── Origen automático (20/10/2026) ──────────────────────────────────────────
  // PROGAL cambió al paciente de cama (407.1 → 407.2) con el pedido abierto: el pedido pasa a salir de la
  // cama nueva y la vieja queda libre para otro paciente (antes quedaba trabada, caso 14/10 en ITR). Lo
  // hace el dispositivo de quien opera traslados, con un mapa más nuevo que el último cambio del pedido;
  // el servidor valida y deja el evento (una sola vez aunque lo detecten varios). Hasta 3 intentos por
  // pedido y cama, cada 2 min.
  const puedeReubicarOrigen = !!currentUser && (['crear_ticket', 'crear_pre_ticket', 'editar_ticket', 'completar_pre_ticket'] as Permission[])
    .some(p => can(currentUser, p));
  const reubicarIntentosRef = React.useRef(new Map<string, { n: number; at: number }>());
  useEffect(() => {
    if (!puedeReubicarOrigen || !rawBedsAtRef.current) return;
    // Con la pestaña oculta el mapa no se refresca (lib/visibilidad.ts) pero los traslados siguen llegando por
    // Realtime: sin esto se mandaban PATCH con un mapa que el servidor rechaza por viejo (MAPA_EDAD_MAX_MS de
    // api/ticket-origen.ts) y se quemaban los 3 intentos. Al volver, el catch-up trae mapa y traslados y esto
    // vuelve a correr.
    if (pestanaOculta() || Date.now() - rawBedsAtRef.current > MAPA_ORIGEN_MAX_MS) return;
    for (const m of findOriginMoves(tickets, rawBeds)) {
      const t = tickets.find(x => x.id === m.ticketId);
      if (!t?.spItemId) continue;
      if (Date.parse(t.createdAt) > rawBedsAtRef.current) continue; // el mapa es anterior al pedido
      const key = `${m.ticketId}|${m.to}`;
      const prev = reubicarIntentosRef.current.get(key);
      if (prev && (prev.n >= 3 || Date.now() - prev.at < 120_000)) continue;
      reubicarIntentosRef.current.set(key, { n: (prev?.n ?? 0) + 1, at: Date.now() });
      void reubicarOrigen(m);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tickets, rawBeds, puedeReubicarOrigen]);

  const reubicarOrigen = async (m: OriginMove) => {
    try {
      const r = await authFetch('/api/tickets', {
        method: 'PATCH',
        body: JSON.stringify({
          id: m.ticketId,
          reubicarOrigen: { from: m.from, to: m.to, toCode: m.toCode, toArea: m.toArea, patientCode: m.patientCode,
            mapaEdadMs: Math.max(0, Date.now() - rawBedsAtRef.current) },
          usuario: currentUser?.name ?? '', usuarioId: currentUser?.id ?? '', operador: getOperador(), version: APP_VERSION,
        }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({} as any));
        console.warn(`[origen-auto] ${m.ticketId} ${m.from} → ${m.to}: HTTP ${r.status} ${err?.error ?? ''}`);
        return;
      }
      // Optimista hasta que llegue el cambio por Realtime.
      setTickets(prev => prev.map(x => x.id === m.ticketId && x.origin === m.from
        ? { ...x, origin: m.to, originBedCode: m.toCode ?? x.originBedCode } : x));
      console.info(`[origen-auto] ${m.ticketId}: origen ${m.from} → ${m.to} (PROGAL)`);
    } catch { /* lo reintenta el próximo ciclo */ }
  };

  const handleRoomReady = (ticketId: string) => runTicketAction(ticketId, async () => {
    const ticket = tickets.find(t => t.id === ticketId);
    if (!ticket?.destination || ticket.status === TicketStatus.IN_TRANSIT) return;
    writingRef.current = true; // block polls durante la escritura a SP (mismo ciclo que create/edit)
    try {
      const now     = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const updates = { status: TicketStatus.IN_TRANSIT, cleaningDoneAt: now, destinationBedStatus: BedStatus.ASSIGNED, intervenedByHostess: 'SI' } as const;
      setTickets(prev => prev.map(t => t.id === ticketId ? { ...t, ...updates } : t));
      addNotification({ type: NotificationType.STATUS_UPDATE, title: 'Habitación Lista',
        message: `La habitación ${ticket.destination} está lista. ${ticket.patientName} puede ser trasladado.`,
        ticketId: ticket.id, sede: ticket.sede,
        originArea: rawBeds.find(b => b.label === ticket.origin)?.area,
        destinationArea: rawBeds.find(b => b.label === ticket.destination)?.area,
      });
      if (await persistTicketUpdate(ticket, updates, 'No se pudo guardar "Habitación Lista" (error de conexión o del servidor). Reintentá.')) {
        spLogEvent(ticket.id, 'Habitacion Preparada');
        logRoomPreparedCleaning(ticket); // constancia en el historial de limpiezas (nace cerrada → "Traslado")
      }
    } finally {
      // Liberación diferida SIEMPRE (try/finally) — si persistTicketUpdate lanza, writingRef
      // debe volver a false o se congela todo el polling de la sesión.
      setTimeout(() => { writingRef.current = false; }, 1000);
    }
  });

  const handleStartTransport = (ticketId: string) => runTicketAction(ticketId, async () => {
    const ticket = tickets.find(t => t.id === ticketId);
    if (!ticket || ticket.status === TicketStatus.IN_TRANSPORT) return;
    writingRef.current = true; // block polls durante la escritura a SP (mismo ciclo que create/edit)
    try {
      const now     = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      // originBedStatus → "En preparación": al iniciar el traslado el paciente sale de la
      // cama origen (coherente con mergeBeds). Persistimos el cambio en SP para auditoría.
      const updates = { status: TicketStatus.IN_TRANSPORT, transportStartedAt: now, originBedStatus: BedStatus.PREPARATION, intervenedByHostess: 'SI' } as const;
      setTickets(prev => prev.map(t => t.id === ticketId ? { ...t, ...updates } : t));
      addNotification({ type: NotificationType.STATUS_UPDATE, title: 'Traslado en Curso',
        message: `${ticket.patientName} está en camino hacia ${ticket.destination}.`,
        ticketId: ticket.id, sede: ticket.sede,
        originArea: rawBeds.find(b => b.label === ticket.origin)?.area,
        destinationArea: rawBeds.find(b => b.label === ticket.destination)?.area,
      });
      if (await persistTicketUpdate(ticket, updates, 'No se pudo guardar "Iniciar Traslado" (error de conexión o del servidor). Reintentá.')) {
        spLogEvent(ticket.id, 'Inicio Traslado');
      }
    } finally {
      // Liberación diferida SIEMPRE (try/finally) — sino writingRef quedaría en true y
      // congelaría el polling de la sesión si persistTicketUpdate lanzara.
      setTimeout(() => { writingRef.current = false; }, 1000);
    }
  });

  // Las bandejas PENDIENTES siguen al paciente también EN SP (no solo en el overlay del
  // mapa): al confirmarse el traslado se les pisa la cama, así Gestión de Comandas y el
  // PDF de despacho muestran la habitación real sin depender de que alguien edite la
  // comanda. Solo pendientes — las entregadas son historia y no se tocan. Best-effort e
  // idempotente: se dispara en la recepción y de nuevo en la consolidación como red (si
  // ya migraron, el server no cambia nada).
  const migratePendingMeals = useCallback((ticket: Ticket) => {
    if (!ticket.patientCode || !ticket.destination) return;
    const dest = rawBeds.find(b => b.label === ticket.destination);
    authFetch('/api/dietas', {
      method: 'PATCH',
      body: JSON.stringify({
        action: 'reubicar', patientCode: ticket.patientCode, version: APP_VERSION,
        bedLabel: ticket.destination,
        bedCode: dest?.bedCode ?? ticket.destinationBedCode ?? '',
        roomCode: dest?.roomCode ?? '', area: dest?.area ?? '',
      }),
    })
      .then(r => { if (r.ok) fetchMeals(); }) // re-fetch: el Map local re-keyea a la cama nueva
      .catch(() => { /* best-effort — la migración por edición sigue cubriendo */ });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawBeds, authFetch, fetchMeals]);

  const handleConfirmReception = (ticketId: string) => runTicketAction(ticketId, async () => {
    const ticket = tickets.find(t => t.id === ticketId);
    if (!ticket?.destination) return;
    if (ticket.status !== TicketStatus.IN_TRANSPORT && ticket.status !== TicketStatus.IN_TRANSIT) return;
    writingRef.current = true; // block polls durante la escritura a SP (mismo ciclo que create/edit)
    try {
      const now     = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const updates = { status: TicketStatus.WAITING_CONSOLIDATION, receptionConfirmedAt: now, destinationBedStatus: BedStatus.OCCUPIED, intervenedByHostess: 'SI' } as const;
      setTickets(prev => prev.map(t => t.id === ticketId ? { ...t, ...updates } : t));
      addNotification({ type: NotificationType.STATUS_UPDATE, title: 'Paciente en habitación',
        message: `${ticket.patientName} ha sido recibido en ${ticket.destination}. Pendiente consolidar en PROGAL.`,
        ticketId: ticket.id, sede: ticket.sede,
        originArea: rawBeds.find(b => b.label === ticket.origin)?.area,
        destinationArea: rawBeds.find(b => b.label === ticket.destination)?.area,
      });
      if (await persistTicketUpdate(ticket, updates, 'No se pudo guardar "Recepción confirmada" (error de conexión o del servidor). Reintentá.')) {
        spLogEvent(ticket.id, 'Paciente Recibido');
        migratePendingMeals(ticket); // las bandejas pendientes se mudan con el paciente
      }
    } finally {
      // Liberación diferida SIEMPRE (try/finally) — sino writingRef quedaría en true y
      // congelaría el polling de la sesión si persistTicketUpdate lanzara.
      setTimeout(() => { writingRef.current = false; }, 1000);
    }
  });

  // `link` sólo aplica a una URGENCIA: el paciente REAL de PROGAL al que Admisión la vincula. Una urgencia
  // no se puede consolidar sin él (sino la trayectoria queda flotando, asociada a un nombre libre);
  // el servidor lo vuelve a exigir (api/tickets.ts → 422), esto es el corte cómodo en la UI.
  const handleConsolidate = (ticketId: string, link?: UrgenciaLink) => runTicketAction(ticketId, async () => {
    if (!can(currentUser, 'consolidar')) {
      appAlert('Tu rol no tiene permiso para consolidar.'); return;
    }
    const ticket = tickets.find(t => t.id === ticketId);
    if (!ticket || ticket.status === TicketStatus.COMPLETED) return;
    const urgSinOrigen = isUrgenciaSinOrigen(ticket);
    if (ticket.urgencia && !link?.patientCode && !ticket.patientCode) {
      appAlert('Una urgencia necesita un paciente vinculado de PROGAL para consolidarse.'); return;
    }
    writingRef.current = true; // block polls durante la escritura a SP (mismo ciclo que create/edit)
    try {
      const updates: Partial<Ticket> = urgSinOrigen
        // Urgencia de un NO internado: no hay cama de origen que pasar a "En preparación"; se graba el paciente
        // real. La de un internado sale de su cama → se consolida como un traslado normal (rama de abajo).
        ? {
            status: TicketStatus.COMPLETED, completedAt: new Date().toISOString(),
            ...(link ? { patientName: link.patientName, patientCode: link.patientCode, eventoInternacion: link.eventKey || undefined } : {}),
          }
        : { status: TicketStatus.COMPLETED, completedAt: new Date().toISOString(), originBedStatus: BedStatus.PREPARATION };
      setTickets(prev => prev.map(t => t.id === ticketId ? { ...t, ...updates } : t));
      // Isolation follows the patient automatically (derived from patientCode + beds)
      addNotification({ type: NotificationType.STATUS_UPDATE, title: 'Traslado Finalizado',
        message: `El traslado de ${updates.patientName ?? ticket.patientName} ha sido consolidado en PROGAL.`,
        ticketId: ticket.id, sede: ticket.sede,
        originArea: rawBeds.find(b => b.label === ticket.origin)?.area,
        destinationArea: rawBeds.find(b => b.label === ticket.destination)?.area,
      });
      if (ticket.spItemId && !(await persistTicketUpdate(ticket, updates, 'No se pudo consolidar el traslado (error de conexión o del servidor). Reintentá.'))) return;
      if (ticket.urgencia && link) {
        spLogEvent(ticket.id, `Paciente vinculado: ${link.patientName} (código ${link.patientCode}${link.eventKey ? `, evento ${link.eventKey}` : ''})`);
      }
      spLogEvent(ticket.id, 'Consolidado Progal');
      migratePendingMeals({ ...ticket, ...updates }); // red idempotente: por si la migración de la recepción falló
      // Refrescamos camas para el mapa. El refetch de tickets va SOLO diferido (~5s, cuando
      // writingRef ya se liberó y SP ya confirmó): un fetchTickets inmediato corre contra la
      // latencia read-after-write de SP y podría re-leer el ticket como activo → snapshot
      // corrupto + notif espuria de transición inversa (ver statusChangeLabel).
      fetchBeds();
      setTimeout(() => { ticketsEtagRef.current = null; fetchBeds(); fetchTickets(); }, 5000);
    } finally {
      // Liberación diferida SIEMPRE (try/finally) — sino writingRef quedaría en true y
      // congelaría el polling de la sesión si persistTicketUpdate lanzara.
      setTimeout(() => { writingRef.current = false; }, 1000);
    }
  });

  const handleRejectTicket = (ticketId: string, reason: string) => runTicketAction(ticketId, async () => {
    const ticket = tickets.find(t => t.id === ticketId);
    if (!ticket || ticket.status === TicketStatus.REJECTED || ticket.status === TicketStatus.COMPLETED) return;
    const isPreTicket = ticket.status === TicketStatus.PRESOLICITUD;

    // Autorización. Pre-ticket (Presolicitud): permiso CONFIGURABLE por ABM (cancelar_pre_ticket) —
    // se lo asigna a la Coordinadora, Admisión o quien corresponda; sin rol fijo. Traslado normal:
    // rol fijo Admisión/Admin + cancelar_ticket (cinturón de seguridad sobre la config de SP).
    if (isPreTicket) {
      if (!can(currentUser, 'cancelar_pre_ticket')) {
        appAlert('Tu rol no tiene permiso para cancelar pre-tickets.'); return;
      }
    } else {
      // Traslado normal: gatea por PERMISO (cancelar_ticket), no por rol fijo — respeta la config del
      // ABM (un rol custom con el permiso puede cancelar; el server igual enforça áreas/authz).
      // Una urgencia también la cancela quien tiene cancelar_pre_ticket (Coordinación la cargó).
      if (!can(currentUser, 'cancelar_ticket') && !(ticket.urgencia && can(currentUser, 'cancelar_pre_ticket'))) {
        appAlert('Tu rol no tiene permiso para cancelar traslados.'); return;
      }
    }
    if (!reason || !reason.trim()) {
      appAlert('La observación es obligatoria para cancelar.'); return;
    }
    writingRef.current = true; // block polls durante la escritura a SP (mismo ciclo que create/edit)
    try {
      const updates = { status: TicketStatus.REJECTED, rejectionReason: reason, completedAt: new Date().toISOString() };
      setTickets(prev => prev.map(t => t.id === ticketId ? { ...t, ...updates } : t));
      // El pre-ticket solo lo ven Admisión/Coordinadora y todavía no tiene destino → NO se emite
      // notificación de área (evita un push "cancelado" a azafatas que nunca vieron el pre-ticket).
      if (!isPreTicket) {
        addNotification({ type: NotificationType.STATUS_UPDATE, title: 'Traslado Cancelado',
          message: `El traslado de ${ticket.patientName} ha sido cancelado. Motivo: ${reason}`,
          ticketId: ticket.id, sede: ticket.sede,
          originArea: rawBeds.find(b => b.label === ticket.origin)?.area,
          destinationArea: rawBeds.find(b => b.label === ticket.destination)?.area,
        });
      }
      if (ticket.spItemId && !(await persistTicketUpdate(ticket, updates, 'No se pudo cancelar el traslado (error de conexión o del servidor). Reintentá.'))) return;
      spLogEvent(ticket.id, `Cancelado: ${reason}`);
    } finally {
      // Liberación diferida SIEMPRE (try/finally) — sino writingRef quedaría en true y
      // congelaría el polling de la sesión si persistTicketUpdate lanzara.
      setTimeout(() => { writingRef.current = false; }, 1000);
    }
  });

  // ── Edit ticket (Admission/Admin, only while no hostess intervention) ───────
  //
  // Bed liberation is implicit: `mergeBeds()` rebuilds bed state from active tickets
  // every render, so removing a ticket's overlay from the old destination automatically
  // returns that bed to its Gamma-level status (AVAILABLE or PREPARATION).
  //
  // Notifications:
  //   · If destination changed across areas:
  //       old-dest area → "Traslado Cancelado" (the ticket is no longer coming)
  //       new-dest area → "Nueva Solicitud"
  //       origin area   → "Modificación de Solicitud"
  //   · Otherwise, a single "Modificación de Solicitud" goes to origin + destination areas.
  const handleEditTicket = async (payload: {
    ticketId: string;
    destination: string;
    workflow: WorkflowType;
    reason?: string;
    itrSource?: string;
    observations?: string;
    modificationReason: string;
  }) => {
    if (!can(currentUser, 'editar_ticket')) {
      appAlert('Tu rol no tiene permiso para editar traslados.'); return;
    }
    const ticket = tickets.find((t: Ticket) => t.id === payload.ticketId);
    if (!ticket) return;
    if (ticket.canCancel === false) {
      appAlert('No se puede editar: la azafata ya intervino en este traslado.'); return;
    }
    // Una urgencia nace "Por Consolidar": editar el destino la recalcularía como traslado normal
    // (Esperando Habitación / Habitación Lista) y la sacaría de su circuito. Si hay un error se cancela y se recarga.
    if (ticket.urgencia) {
      appAlert('Las urgencias no se editan: cancelá el ticket y volvé a cargarlo.'); return;
    }
    if (!payload.modificationReason.trim()) {
      appAlert('El motivo de la modificación es obligatorio.'); return;
    }

    const changes: string[] = [];
    const updates: Partial<Ticket> = {};

    // ── Workflow ────────────────────────────────────────────────────────────
    if (payload.workflow !== ticket.workflow) {
      changes.push(`Escenario: ${ticket.workflow} → ${payload.workflow}`);
      updates.workflow = payload.workflow;
    }

    // ── Motivo del traslado (aplica al workflow INTERNAL — fusionado con ROOM_CHANGE) ──
    const normalizedReason = payload.workflow === WorkflowType.INTERNAL ? (payload.reason ?? '') : '';
    if ((ticket.changeReason ?? '') !== normalizedReason) {
      changes.push(`Motivo: "${ticket.changeReason ?? '—'}" → "${normalizedReason || '—'}"`);
      updates.changeReason = normalizedReason;
    }

    // ── ITR source / financier (only applies if workflow is ITR_TO_FLOOR) ───
    const normalizedItr = payload.workflow === WorkflowType.ITR_TO_FLOOR ? (payload.itrSource ?? '') : '';
    if ((ticket.itrSource ?? '') !== normalizedItr) {
      changes.push(`Financiador: "${ticket.itrSource ?? '—'}" → "${normalizedItr || '—'}"`);
      updates.itrSource = normalizedItr;
      updates.financier = normalizedItr || ticket.financier;
    }

    // ── Observations ────────────────────────────────────────────────────────
    const normalizedObs = payload.observations ?? '';
    if ((ticket.observations ?? '') !== normalizedObs) {
      changes.push(`Observaciones: "${ticket.observations ?? '—'}" → "${normalizedObs || '—'}"`);
      updates.observations = normalizedObs;
    }

    // ── Destination (most complex — bed state inferred from rawBeds) ────────
    const destChanged = payload.destination !== (ticket.destination ?? '');
    let newDestArea: Area | undefined;
    const oldDestArea: Area | undefined = ticket.destination
      ? (rawBeds.find((b: Bed) => b.label === ticket.destination)?.area as Area | undefined)
      : undefined;

    if (destChanged) {
      // Validate against merged beds (excludes beds assigned to other active tickets)
      const newDestBed = beds.find((b: Bed) => b.label === payload.destination);
      if (!newDestBed) {
        appAlert(`La cama ${payload.destination} no existe.`); return;
      }
      if (newDestBed.status !== BedStatus.AVAILABLE && newDestBed.status !== BedStatus.PREPARATION) {
        appAlert(`La cama ${payload.destination} ya no está disponible (estado: ${newDestBed.status}).`); return;
      }

      // Gamma-level status (without overlay) drives the new ticket status
      const rawDest = rawBeds.find((b: Bed) => b.label === payload.destination);
      const rawStatus = (rawDest?.status ?? newDestBed.status) as BedStatus;
      // Misma regla que el alta: habitación compartida con vecino ocupado o requisitos del pedido
      // (pre-ticket) → la azafata confirma la habitación aunque la cama esté Disponible.
      const roomCheck = roomCheckFor(beds, payload.destination, ticket.origin, ticket.requisitosCama);
      const destState = destinationState(rawStatus, roomCheck);

      updates.destination            = payload.destination;
      updates.destinationBedCode     = newDestBed.bedCode;
      updates.destinationBedStatus   = destState.destinationBedStatus;
      updates.targetBedOriginalStatus = rawStatus;
      updates.status                 = destState.status;
      updates.habCompartida          = roomCheck.shared;

      newDestArea = newDestBed.area as Area | undefined;
      changes.push(`Destino: ${ticket.destination ?? '—'} → ${payload.destination}`);
    }

    // Los aislamientos ya NO se editan desde la app (fuente única: PROGAL). Editar el
    // ticket solo cambia destino/workflow/observaciones.

    if (changes.length === 0) {
      appAlert('No hay cambios para guardar.'); return;
    }

    // ── Optimistic update + persist ─────────────────────────────────────────
    writingRef.current = true;

    // Pre-seed snapshot BEFORE the state update so the change-detection useEffect
    // never sees a transient diff when it runs for the optimistic update.
    const postKey = `${updates.status ?? ticket.status}|${updates.destination ?? ticket.destination ?? ''}`;
    prevTicketSnapshotRef.current.set(ticket.id, postKey);

    // Snapshot the original ticket so we can rollback if the server rejects the change (409).
    const ticketSnapshot: Ticket = { ...ticket };
    setTickets(prev => prev.map(t => t.id === ticket.id ? { ...t, ...updates } : t));

    // ── Local notifications for the editor ──────────────────────────────────
    const originArea = rawBeds.find((b: Bed) => b.label === ticket.origin)?.area as Area | undefined;

    if (destChanged && oldDestArea && oldDestArea !== newDestArea) {
      addNotification({
        type: NotificationType.STATUS_UPDATE, title: 'Traslado Cancelado',
        message: `${ticket.patientName}: el traslado hacia ${ticket.destination} fue cancelado (destino modificado).`,
        ticketId: ticket.id, sede: ticket.sede,
        originArea: oldDestArea, destinationArea: oldDestArea,
      });
    }
    if (destChanged && newDestArea && newDestArea !== oldDestArea) {
      addNotification({
        type: NotificationType.NEW_TICKET, title: newTicketTitle(ticket.workflow),
        message: `${ticket.patientName}: ${ticket.origin} → ${payload.destination}`,
        ticketId: ticket.id, sede: ticket.sede,
        originArea, destinationArea: newDestArea,
      });
    }
    addNotification({
      type: NotificationType.STATUS_UPDATE, title: 'Modificación de Solicitud',
      message: `${ticket.patientName}: ${changes.join(' · ')}`,
      ticketId: ticket.id, sede: ticket.sede,
      originArea, destinationArea: newDestArea ?? oldDestArea,
    });

    // Persist ticket changes to SP
    if (ticket.spItemId) {
      try {
        const result = await spUpdate(ticket.spItemId, updates, ticket);
        if (result.conflict) {
          // Rollback the optimistic update — another admin grabbed the bed first.
          setTickets((prev: Ticket[]) => prev.map((t: Ticket) => t.id === ticket.id ? ticketSnapshot : t));
          prevTicketSnapshotRef.current.set(
            ticket.id,
            `${ticketSnapshot.status}|${ticketSnapshot.destination ?? ''}`,
          );
          const extra = result.conflict.conflictingTicketId ? ` (ticket ${result.conflict.conflictingTicketId})` : '';
          appAlert(`${result.conflict.error}${extra}`);
          return;
        }
        if (!result.ok) {
          // Falla no-conflicto (red / 5xx tras los reintentos del server): rollback + aviso.
          // Sin esto, el poll recargaba el ticket viejo y la edición se revertía en silencio.
          setTickets((prev: Ticket[]) => prev.map((t: Ticket) => t.id === ticket.id ? ticketSnapshot : t));
          prevTicketSnapshotRef.current.set(
            ticket.id,
            `${ticketSnapshot.status}|${ticketSnapshot.destination ?? ''}`,
          );
          appAlert('No se pudo guardar la modificación (error de conexión o del servidor). Revisá la grilla en unos segundos.');
          return;
        }
      } finally {
        setTimeout(() => {
          writingRef.current = false;
          ticketsEtagRef.current = null;
          fetchTickets();
        }, 1000);
        // Segundo refetch diferido: SharePoint tiene latencia de read-after-write, así
        // que el fetch a 1s puede leer el ticket viejo. Reintentamos a ~4.5s (mismo
        // patrón que handleConsolidate) y refrescamos camas para recomputar el mapa.
        setTimeout(() => {
          ticketsEtagRef.current = null;
          fetchTickets();
          fetchBeds();
        }, 4500);
      }
    } else {
      writingRef.current = false;
    }

    // Log a single audit event summarising all changes + the user-entered reason
    spLogEvent(
      ticket.id,
      `Modificacion - ${changes.join(' | ')} - Motivo: ${payload.modificationReason}`,
    );
  };

  const handleUpdateUserAreas = (areas: Area[]) => {
    if (!currentUser) return;
    const updatedUser = { ...currentUser, assignedAreas: areas };
    setCurrentUser(updatedUser);
    localStorage.setItem(USER_KEY, JSON.stringify(updatedUser));
  };

  // Refresca módulos/permisos de la sesión en caliente cuando el admin edita SU PROPIO rol
  // desde Configuración → Roles. Sin esto, `modules`/`permissions` sólo se hidratan en el
  // login (auth.ts) y quedan stale en localStorage hasta re-loguear — el módulo recién
  // habilitado no aparece en el sidebar. No-op si el rol editado no es el del usuario actual.
  const refreshSessionRole = (role: {
    name: string; modules: RoleModule[]; permissions: Permission[];
    filterByFloors: boolean; bypassLocationCheck: boolean; requiresIdentification: boolean;
  }) => {
    if (!currentUser) return;
    if ((currentUser.roleName ?? '').trim().toLowerCase() !== role.name.trim().toLowerCase()) return;
    const updatedUser = {
      ...currentUser,
      modules: role.modules, permissions: role.permissions,
      filterByFloors: role.filterByFloors, bypassLocationCheck: role.bypassLocationCheck,
      requiresIdentification: role.requiresIdentification,
    };
    setCurrentUser(updatedUser);
    localStorage.setItem(USER_KEY, JSON.stringify(updatedUser));
  };

  // Manual full refresh — invalidates caches and refetches everything.
  // Los aislamientos vienen dentro de /api/beds (enrich), así que refrescar camas alcanza.
  const refreshAll = useCallback(async () => {
    bedsEtagRef.current = null;
    ticketsEtagRef.current = null;
    // El histórico solo se re-pide si ya estaba cargado (o sea, si el usuario está parado en
    // Monitor/Historial). Para el resto de las vistas es un request caro que nadie va a mirar.
    const jobs: Promise<unknown>[] = [fetchBeds(true), fetchTickets(), fetchCleanings(), fetchMeals(), fetchCirugias(), fetchRoutineCleanings(), fetchCirugiaMarcas()];
    if (allTicketsLoadedRef.current) { jobs.push(fetchAllTickets(true)); } // fuerza el rango activo
    await Promise.all(jobs);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchBeds, fetchTickets, fetchCleanings, fetchMeals, fetchAllTickets]);

  // El server ahora filtra Status_N='Enviada' (no es necesario filtrar en cliente).
  // Solo se aplica el corte por "más de 20 minutos" para decidir qué entra al banner.
  const checkUnreadNotifications = useCallback(async () => {
    try {
      const r = await authFetch('/api/notifications');
      if (!r.ok) return;
      const data = await r.json();
      const twentyMinAgo = Date.now() - 20 * 60 * 1000;
      const old = (data.notifications ?? [])
        // Defensivo: el server ya filtra Status_N='Enviada', pero si el filtro fallara
        // (lista grande / columna no indexada) igual descartamos las ya leídas en cliente.
        .filter((n: any) => n.status === 'Enviada' && new Date(n.fecha).getTime() < twentyMinAgo);
      setUnreadSpNotifications(old);
    } catch (err) {
      console.error('[notifications] check failed:', err);
    }
  }, [authFetch]);

  // Historial 24h desde SP (10.Notificaciones) para la campanita. Persiste tras refresh,
  // a diferencia de las notis en vivo (generadas por polling, se pierden al recargar).
  const fetchNotificationHistory = useCallback(async () => {
    try {
      const r = await authFetch('/api/notifications?window=24h');
      if (!r.ok) return;
      const data = await r.json();
      const mapped: Notification[] = (data.notifications ?? []).map((n: any) => ({
        id: String(n.id),
        type: (n.type || NotificationType.SYSTEM) as NotificationType,
        title: String(n.title ?? ''),
        message: String(n.message ?? ''),
        timestamp: formatDateTime(String(n.fecha ?? '')),
        isRead: String(n.status) === 'Leida',
        ticketId: n.ticketId ? String(n.ticketId) : undefined,
        sede: (currentUser?.sede ?? SedeType.HPR) as SedeType,
      }));
      setNotificationHistory(mapped);
    } catch (err) {
      console.error('[notifications] history fetch failed:', err);
    }
  }, [authFetch, currentUser?.sede]);

  // Local notification IDs are prefixed with "NOTIF-" (generated client-side).
  // SharePoint notifications carry the SP item ID (numeric string).
  // Only SP IDs should hit the PATCH endpoint; local-only ones just flip state.
  const isSpNotificationId = (id: string) => !!id && !id.startsWith('NOTIF-');

  // Le pide al service worker que cierre las notifs del SO (lock screen / bandeja)
  // del ticket. Sin ticketId → cierra todas (caso "marcar todas como leídas").
  // Estilo WhatsApp: leer el hilo limpia sus notifs del celular.
  const closeOsNotifications = useCallback((ticketId?: string) => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready
      .then(reg => reg.active?.postMessage({
        type: 'CLOSE_NOTIFICATIONS',
        ticketId: ticketId ?? '',
      }))
      .catch(() => {});
  }, []);

  // Marca una notif SP por (ticketId, type) — sin necesidad de conocer el spItemId.
  // Útil para:
  //   · click en notif local del dropdown (que tiene ticketId+type pero id local)
  //   · tap en push notification (el SW pasa ticketId+type al cliente)
  const markNotificationByEvent = useCallback(async (ticketId: string, type: string) => {
    if (!ticketId || !type) return;
    try {
      const r = await authFetch('/api/notifications', {
        method: 'PATCH',
        body: JSON.stringify({ ticketId, type }),
      });
      if (!r.ok) {
        console.error('[notifications] mark-by-event failed', r.status, await r.text().catch(() => ''));
      }
      // Refrescar el banner: si la marcamos OK, desaparece; si falló, sigue como estaba.
      checkUnreadNotifications();
    } catch (err) {
      console.error('[notifications] mark-by-event error', err);
    }
    // Cerrar la(s) notif(s) del SO de este ticket aunque el PATCH haya fallado:
    // el objetivo acá es limpiar el lock screen, independiente del estado en SP.
    closeOsNotifications(ticketId);
  }, [authFetch, checkUnreadNotifications, closeOsNotifications]);

  // Marca una notif individual. Acepta:
  //   · Notification completa (con id, ticketId, type) — preferido
  //   · string (id) — backwards-compatible
  // Optimistic update local; si el PATCH a SP falla, refetch para restaurar.
  const handleMarkNotificationRead = async (notifOrId: Notification | string) => {
    const isObject = typeof notifOrId !== 'string';
    const id = isObject ? notifOrId.id : notifOrId;

    setNotifications(prev => prev.map(n => n.id === id ? { ...n, isRead: true } : n));
    setNotificationHistory(prev => prev.map(n => n.id === id ? { ...n, isRead: true } : n));

    if (isSpNotificationId(id)) {
      // Camino legacy: marcar por id explícito (notifs del banner SP).
      setUnreadSpNotifications(prev => prev.filter(n => n.id !== id));
      try {
        const r = await authFetch('/api/notifications', {
          method: 'PATCH',
          body: JSON.stringify({ notificationId: id }),
        });
        if (!r.ok) {
          console.error('[notifications] PATCH failed', r.status, await r.text().catch(() => ''));
          checkUnreadNotifications();
        }
      } catch (err) {
        console.error('[notifications] PATCH error:', err);
        checkUnreadNotifications();
      }
      // Cerrar la notif del SO de este ticket.
      if (isObject && notifOrId.ticketId) {
        closeOsNotifications(notifOrId.ticketId);
      }
      return;
    }

    // Notif local (NOTIF-*): linkear con su contrapartida SP por (ticketId, type).
    // Requiere que el caller pase el objeto completo — si solo pasó id, no hay forma.
    if (isObject && notifOrId.ticketId && notifOrId.type) {
      markNotificationByEvent(notifOrId.ticketId, notifOrId.type);
    }
  };

  // Marca TODAS las notifs Enviada del user en SP (no solo el top-50 visible del
  // banner) — sino, con backlog grande (típico del Admin que recibe todo) el banner
  // nunca se vaciaba. El server hace lookup paginado + PATCH masivo; si quedó backlog
  // (`remaining`), repetimos. Optimistic local; refetch final para sincronizar.
  const handleMarkAllNotificationsRead = async () => {
    setNotifications(prev => prev.map(n => ({ ...n, isRead: true })));
    setNotificationHistory(prev => prev.map(n => ({ ...n, isRead: true })));
    // Limpiar TODAS las notifs del SO (lock screen / bandeja).
    closeOsNotifications();
    // Optimistic: limpiamos el banner. Si falla, el refetch lo restaura.
    setUnreadSpNotifications([]);

    try {
      // El backlog puede superar el tope por llamada → repetir mientras queden.
      for (let i = 0; i < 5; i++) {
        const r = await authFetch('/api/notifications', {
          method: 'PATCH',
          body: JSON.stringify({ markAllForUser: true }),
        });
        if (!r.ok) {
          console.error(`[notifications] markAll failed: ${r.status} ${await r.text().catch(() => '')}`);
          break;
        }
        const data = await r.json().catch(() => ({} as any));
        if (!data?.remaining) break; // no quedó backlog
      }
    } catch (err) {
      console.error('[notifications] markAll error:', err);
    } finally {
      // Sincronizar el banner con la verdad de SP (lo que sí se marcó desaparece).
      checkUnreadNotifications();
    }
  };

  // Al abrir la campanita: refrescar el historial 24h y marcar todo como leído.
  // El badge se limpia, pero los ítems quedan visibles (en gris) en el historial.
  const handleOpenNotifications = async () => {
    await fetchNotificationHistory();
    handleMarkAllNotificationsRead();
  };

  const handleDismissToast = (id: string) => {
    // Find the notification associated with this toast and mark it as read.
    // Pasamos el objeto completo para que mark-by-event funcione en notifs locales.
    const toast = toasts.find(t => t.id === id);
    if (toast?.notification) {
      handleMarkNotificationRead(toast.notification);
    }
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  // ── Unread SP notifications check (for banner) ────────────────────────────
  const [unreadSpNotifications, setUnreadSpNotifications] = useState<{ id: string; title: string; message: string; fecha: string }[]>([]);

  // Campanita por Realtime (tabla public.notificaciones: RLS por sub + entorno del pase, replica identity
  // full). Antes era un poll de 2 GET cada 30 s por dispositivo, también con la pestaña oculta: el 33% de
  // los requests de Vercel (revisión de costos 13/11/2026), y el 90% respondía "sin cambios". Ahora un
  // cambio en una fila del usuario dispara el refetch (debounced: "marcar todas" toca N filas de una).
  // Respaldo: cada NOTIF_RESPALDO_MS solo a la vista, por si el socket perdió algo. Con la pestaña oculta
  // el cambio queda anotado y se refresca al volver (los avisos en segundo plano son los del push).
  // El banner de no leídas >20 min puede tardar hasta un respaldo en aparecer: ninguna fila cambia al
  // cumplir los 20 minutos.
  useEffect(() => {
    if (!token || !currentUser?.id) return;
    let ultimo = 0;
    let pendiente = false;
    const refrescar = () => {
      ultimo = Date.now();
      pendiente = false;
      checkUnreadNotifications();
      fetchNotificationHistory();
    };
    refrescar();
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const alCambiar = () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        if (pestanaOculta()) { pendiente = true; return; }
        refrescar();
      }, 500);
    };
    const canal = supabase
      .channel('notificaciones-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'notificaciones' }, alCambiar)
      // Al (re)conectar: Realtime no reenvía lo que pasó con el socket caído. También el PRIMER SUBSCRIBED:
      // una notif que entró entre el refrescar() de arriba y la suscripción no generó evento.
      .subscribe(status => { if (String(status) === 'SUBSCRIBED') alCambiar(); });
    const pararRespaldo = intervaloVisible(refrescar, NOTIF_RESPALDO_MS);
    const alVolver = () => {
      if (pestanaOculta()) return;
      if (pendiente || Date.now() - ultimo >= NOTIF_RESPALDO_MS) refrescar();
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => {
      if (debounce) clearTimeout(debounce);
      pararRespaldo();
      document.removeEventListener('visibilitychange', alVolver);
      supabase.removeChannel(canal);
    };
  // currentUser?.id y no currentUser: el objeto cambia con cada resync de rol y eso recreaba el canal.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, currentUser?.id, checkUnreadNotifications, fetchNotificationHistory]);

  // ── Revalidación periódica de ubicación (cada 1 min) ─────────────────────────
  // Reemplaza la validación per-request (que generaba kicks por flake de
  // IP/multi-WAN/geo). El contrato sigue: usuario que se va del hospital es
  // expulsado, con ventana de máximo ~2 min (60s cache server + 60s interval).
  //
  // Triggers:
  //   · mount inicial (no esperar el primer tick del interval)
  //   · cada 60s CON LA PESTAÑA A LA VISTA (intervaloVisible)
  //   · al volver a primer plano, si pasó al menos un intervalo desde el último chequeo
  //
  // Pestaña oculta (costos, 13/11/2026): no se valida. Una pestaña oculta no se puede operar, así que
  // la garantía es casi la misma: al volver se valida en el acto. Si ese chequeo da negativo, el 2º va a los
  // 10 s y el que decide a los 65 s (ver VENTANA_KICK_MS): quien se llevó la sesión afuera queda expulsado en
  // ~1 min, y la histéresis (3 negativos seguidos) sigue tolerando el flake de una IP o del cache de reglas.
  //
  // Por qué la vuelta no dispara un prompt de geo (la razón original para no usar `visibilitychange`:
  // en móvil salta con el teclado, el scroll, etc.): el chequeo es IP-first con la geo cacheada, solo
  // pide GPS si el permiso YA está concedido (silencioso) y no corre más de una vez por intervalo.
  //
  // Cache cliente (geoCacheRef): la posición se reusa por 30 min sin volver a
  // llamar a navigator.geolocation, así no acumulamos prompts de permiso en mobile.
  //
  // Fail-open en errores de red: solo patea cuando el server responde
  // explícitamente allowed:false.
  useEffect(() => {
    if (!token || !currentUser || currentUser.sede === 'SUMAR' || currentUser.bypassLocationCheck) return;

    let cancelled = false;
    const REVALIDATE_MS = 60 * 1000;

    // Histéresis: NO patear al primer allowed:false. Exigimos N ciclos consecutivos denegados
    // (~3 min con el interval de 60s) para tolerar flakes transitorios (IP que rota entre WANs,
    // geo ruidosa, cache server de 60s, o una instancia fría que devolvió mal el bypass). Se
    // resetea ante cualquier allowed:true. Mantiene el contrato "usuario que se fue es expulsado".
    let consecutiveFails = 0;
    const KICK_AFTER_FAILS = 3;

    // Vuelta a primer plano (ver arriba): tras un negativo, el 2º chequeo va a los RAPIDO_MS. Para expulsar,
    // además de 3 negativos seguidos, tienen que cubrir VENTANA_KICK_MS: más que el cache de reglas del
    // server (RULES_TTL de 60 s en api/location-check.ts), así una lectura mala de SharePoint que quedó
    // cacheada no suma ella sola los 3 negativos. Quien volvió desde afuera queda expulsado en ~65 s.
    const RAPIDO_MS = 10_000;
    const VENTANA_KICK_MS = 65_000;
    // Un fetch colgado (conexión half-open al despertar la PC) no puede dejar `enCurso` trabado para siempre.
    const CORTE_VALIDACION_MS = 15_000;
    let ultimo = 0;
    let rapido = false;
    let enCurso = false;
    let primerFallo = 0;
    let seguimiento: ReturnType<typeof setTimeout> | null = null;

    const postValidate = (coords: GeoCoords | null) => {
      const ctrl = new AbortController();
      const corte = setTimeout(() => ctrl.abort(), CORTE_VALIDACION_MS);
      return fetch('/api/validate-location', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sede: currentUser.sede, lat: coords?.lat, lng: coords?.lng }),
        signal: ctrl.signal,
      }).then(r => r.json().catch(() => ({} as any))).finally(() => clearTimeout(corte));
    };

    const revalidate = async () => {
      if (enCurso || cancelled) return;
      enCurso = true;
      if (seguimiento) { clearTimeout(seguimiento); seguimiento = null; }
      ultimo = Date.now();
      try {
        // IP-first: validamos con la geo cacheada (o sin geo) SIN pedir permiso.
        let coords = geoNoPrompt(geoCacheRef);
        let data = await postValidate(coords);
        if (cancelled) return;

        // Solo si la IP no alcanzó y falta geo → pedimos GPS una vez y reintentamos,
        // PERO solo si el permiso ya está concedido (getCurrentPosition es silencioso).
        // Si está en 'prompt'/'denied'/'unknown', NO disparamos un prompt sorpresa estando
        // en background: fail-open (no expulsamos). La validación estricta ya ocurrió en el
        // login; acá esperamos a que el user interactúe o a que la IP vuelva a alcanzar.
        if (data?.allowed === false && data?.method === 'geo_unavailable' && !coords) {
          const perm = await geoPermissionState();
          if (cancelled) return;
          if (perm !== 'granted') { rapido = false; return; } // no prompt en background, no logout
          coords = await requestFreshGeo(geoCacheRef);
          if (cancelled) return;
          if (coords) { data = await postValidate(coords); if (cancelled) return; }
        }

        if (data?.allowed === false) {
          // Re-chequeo: si el bypass del rol ya sanó en la sesión (syncSessionRole), no patear.
          if (currentUserRef.current?.bypassLocationCheck) { consecutiveFails = 0; rapido = false; return; }
          if (consecutiveFails === 0) primerFallo = Date.now();
          consecutiveFails++;
          const ventana = Date.now() - primerFallo;
          // Histéresis: N negativos seguidos que cubran VENTANA_KICK_MS. Con la cadencia de 60 s el 3º llega a
          // los 120 s (como siempre); en la vuelta: 0 s, 10 s y el que decide a los 65 s.
          if (consecutiveFails < KICK_AFTER_FAILS || ventana < VENTANA_KICK_MS) {
            if (rapido && !cancelled) {
              const espera = consecutiveFails < KICK_AFTER_FAILS - 1
                ? RAPIDO_MS
                : Math.max(RAPIDO_MS, VENTANA_KICK_MS - ventana);
              seguimiento = setTimeout(() => { void revalidate(); }, espera);
            }
            return;
          }
          setLoginError(data?.reason ?? 'Ubicación no autorizada — re-ingresá desde una red autorizada.');
          handleLogout();
        } else {
          consecutiveFails = 0; // cualquier allowed (o respuesta no-false) resetea la cuenta
          rapido = false;
        }
      } catch {
        // Fail-open: errores de red (y el corte de CORTE_VALIDACION_MS) NO patean al usuario.
        rapido = false;
      } finally {
        enCurso = false;
      }
    };

    revalidate(); // chequeo inmediato al mount

    const pararIntervalo = intervaloVisible(() => { void revalidate(); }, REVALIDATE_MS);
    const alVolver = () => {
      if (pestanaOculta() || Date.now() - ultimo < REVALIDATE_MS) return;
      // Los negativos de antes de ocultarse (hace minutos u horas) no cuentan: la histéresis arranca de nuevo.
      consecutiveFails = 0;
      rapido = true;
      void revalidate();
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => {
      cancelled = true;
      pararIntervalo();
      if (seguimiento) clearTimeout(seguimiento);
      document.removeEventListener('visibilitychange', alVolver);
    };
  }, [token, currentUser?.id, currentUser?.sede, currentUser?.bypassLocationCheck, handleLogout]);

  // ── Heartbeat de la suscripción push ─────────────────────────────────────────
  // Refresca el `last_seen_at` de la sub mientras la sesión está activa: al montar, al volver a
  // foreground (como mucho una vez por hora) y cada 6h. El server-side saltea las subs no refrescadas
  // en >90 días (STALE_SUB_MS de push-utils / notify-push) → un dispositivo abandonado deja de recibir push.
  // Solo "toca" si ya hay suscripción (no pide permiso ni crea una nueva).
  useEffect(() => {
    if (!token || !currentUser) return;
    let cancelled = false;
    const touch = () => {
      import('../lib/pushSubscription').then(({ touchPushSubscription }) => {
        if (cancelled) return;
        // El usuario VIGENTE (ref), no el capturado al crear el efecto: este efecto no se recrea cuando
        // syncSessionRole cambia los sectores, y el heartbeat regrababa la suscripción con los viejos.
        const u = currentUserRef.current ?? currentUser;
        touchPushSubscription(
          token, u.id, u.roleName ?? u.role,
          u.assignedAreas ?? [], u.sede,
        );
      }).catch(() => {});
    };
    let ultimoTouch = Date.now();
    touch(); // al montar / loguear
    // Al volver a primer plano, como mucho uno por hora: antes era en CADA vuelta (~1.800 POST por día)
    // y la sub recién se descarta tras 90 días sin tocar (STALE_SUB_MS de notify-push).
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || Date.now() - ultimoTouch < TOUCH_PUSH_MIN_MS) return;
      ultimoTouch = Date.now();
      touch();
    };
    document.addEventListener('visibilitychange', onVisible);
    const id = setInterval(touch, 6 * 60 * 60 * 1000); // cada 6h mientras esté abierta
    return () => { cancelled = true; document.removeEventListener('visibilitychange', onVisible); clearInterval(id); };
  }, [token, currentUser?.id]);

  // ── Push tap handling: marca como leída la notif SP correspondiente ──────────
  // El SW dispara dos rutas según si la app estaba abierta:
  //   1) Abierta → postMessage {kind:'notification-clicked', ticketId, type}
  //   2) Cerrada → openWindow('/?notifTicketId=X&notifType=Y')
  // Ambas terminan en markNotificationByEvent.
  useEffect(() => {
    if (!currentUser || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const d = event.data;
      if (!d || d.kind !== 'notification-clicked') return;
      const ticketId = String(d.ticketId ?? '');
      const type     = String(d.type ?? '');
      if (ticketId && type) markNotificationByEvent(ticketId, type);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [currentUser, markNotificationByEvent]);

  // Si la app se abrió desde una push (cliente estaba cerrado), los query params
  // notifTicketId / notifType disparan el mark-by-event una sola vez y se limpian
  // de la URL para que no se re-disparen al refrescar.
  useEffect(() => {
    if (!currentUser || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const ticketId = params.get('notifTicketId');
    const type     = params.get('notifType');
    if (!ticketId || !type) return;
    markNotificationByEvent(ticketId, type);
    params.delete('notifTicketId');
    params.delete('notifType');
    const rest = params.toString();
    window.history.replaceState(null, '', rest ? `${window.location.pathname}?${rest}` : window.location.pathname);
  }, [currentUser, markNotificationByEvent]);

  return {
    state: {
      currentUser, operador, currentView, activeRole, sortConfig, requestsSearchTerm,
      operativaSubview,
      notifications, filteredNotifications, bellNotifications, toasts, tickets,
      filteredTickets: filteredTickets.sorted,
      historyTickets: filteredTickets.baseFiltered,
      allTicketsLoading,
      historyRange,
      loginEmail, loginPass, loginError, loginLoading, bedsLoading, bedsError, ticketActionLoading, beds,
      activeTicketByOrigin, orphanTickets,
      // Mapa CRUDO de PROGAL (sin overlays de mergeBeds): para "dónde está hoy el paciente" (Trayectoria).
      rawBeds,
      ticketsLoaded, ticketsError,
      tokenExpirySoon, tokenMinutesLeft,
      isolatedBeds,
      unreadSpNotifications,
      notificationPermission,
      cirugias,
    },
    actions: {
      setCurrentUser, setCurrentView, setActiveRole, setSortConfig, setRequestsSearchTerm,
      setLoginEmail, setLoginPass,
      handleLogin, handleLogout, enableNotifications,
      setOperador, cambioTurno,
      handleCreateTicket, createPreTicket, completePreTicket, restablecerDestinoPreTicket, handleRoomReady, handleConfirmReception, handleConsolidate,
      fetchBeds, enrichBed, fetchPatientTickets, searchHistory, refreshAll, fetchAllTickets, setHistoryRange,
      markBedClean, undoBedClean, revertirLimpieza, cancelarRutina, cancelarLimpieza,
      startRoutineCleaning, finishRoutineCleaning, fetchRoutineCleanings,
      saveMealLoad, clearMealLoad, saveCompanionLoad, clearCompanionLoad, setMealStatus,
      fetchCirugias, marcarListoParaCirugia, transicionarCirugia,
      cirugiaVanABuscar, cirugiaEnTraslado, cirugiaEnCirugia, cirugiaEnDevolucion, cirugiaTolerancia, cancelarCirugia,
      cirugiaRetroceder, registrarCirugiaPrevia, anularCirugiaPrevia,
      marcarVaCirugia, desmarcarVaCirugia, fetchCirugiaMarcas,
      setOperativaSubview,
      handleUpdateUserAreas, refreshSessionRole, syncSessionRole, handleMarkNotificationRead, handleMarkAllNotificationsRead, handleOpenNotifications, handleDismissToast,
      handleStartTransport,
      handleRejectTicket,
      handleEditTicket,
      handleAddObservation,
      handleValidateTicket:    (_id: string) => {},
      handleAssignBedAction:   (_id: string, _bed: string) => {},
      handleHousekeepingAction:(_id: string) => {},
      handleCompleteTransport: (_id: string) => {},
    },
  };
};
