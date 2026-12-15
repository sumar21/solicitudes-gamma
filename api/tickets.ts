/**
 * Vercel serverless function — CRUD de traslados. FUENTE: Supabase public.traslados
 * (migrado de la lista SP 07.Traslados).
 *
 * GET  /api/tickets          → activos (+ cerrados en la ventana de gracia de 30min)
 * GET  /api/tickets?all=1    → histórico completo del entorno
 * GET  /api/tickets?patientCode=X → historial de UN paciente (todos sus tickets)
 * POST /api/tickets          → crear ticket  { ...Ticket, originAreaName, destinationAreaName }
 * PATCH /api/tickets         → actualizar    { id|spItemId, ...campos, originArea, destinationArea }
 *
 * AUTORIZACIÓN (15/12/2026): cada alta y cada cambio exige en el SERVIDOR el permiso de esa acción
 * (crear_ticket, confirmar_limpieza, iniciar_traslado, confirmar_recepcion, consolidar, cancelar_ticket,
 * editar_ticket, *_pre_ticket) y valida la transición contra el estado GUARDADO del traslado — no contra
 * flags del body. Ver `clasificarCambio` más abajo. Antes solo lo gateaba la UI.
 *
 * Escribe con el cliente admin (service_role). El push YA NO sale de acá: lo dispara un Database
 * Webhook sobre public.traslados → Edge Function notify-push (Fase D). El cliente lee por Realtime;
 * este GET queda para ?all=1 (Monitor/Historial) y ?patientCode= (historia por cama), on-demand.
 */
import { requireAuth } from './jwt.js';
import { Ticket, TicketStatus, WorkflowType, SedeType, BedStatus, ORIGEN_URGENCIA, MOVIMIENTO_URGENCIA } from '../types.js';
import { effectiveAreaNames } from './push-utils.js';
import { getSupabaseAdmin } from './supabase-admin.js';
import { authzPreTicket } from './pre-ticket-authz.js';
import { resolverRol, decidirPermiso, exigirPermiso, fijarActor } from './authz.js';
import { alcanceDe, exigirModulo, trasladoEnAlcance, anonimizarTraslado, pacienteEnAlcance } from './alcance.js';
import { SIN_SALIR, validarReubicarOrigen, validarRestablecerDestino } from './ticket-origen.js';

const ENTORNO = (process.env.ENTORNO ?? 'TESTING').trim();

/** DJB2 string hash — para el ETag del GET (no crypto). */
function simpleHash(str: string): string {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) hash = ((hash << 5) + hash + str.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

// ── fila public.traslados → Ticket ────────────────────────────────────────────
function rowToTicket(r: Record<string, any>): Ticket {
  // Cancelable hasta que interviene una azafata (intervino_azafata pasa de 'NO' a 'SI').
  const intervenedByHostess: 'SI' | 'NO' = String(r.intervino_azafata ?? '').trim().toUpperCase() === 'SI' ? 'SI' : 'NO';
  return {
    // DECISIÓN de la migración: spItemId = id_univoco (el cliente lo trata opaco; persistTicketUpdate
    // sigue keyando por spItemId, que ahora coincide con id). Se elimina el item-id de SharePoint.
    spItemId:               String(r.id_univoco ?? ''),
    id:                     String(r.id_univoco ?? ''),
    sede:                   SedeType.HPR,
    patientName:            String(r.paciente ?? ''),
    patientCode:            r.codigo_paciente ? String(r.codigo_paciente) : undefined,
    origin:                 String(r.cama_origen ?? ''),
    originBedCode:          r.cama_origen_codigo ? String(r.cama_origen_codigo) : undefined,
    originBedStatus:        r.cama_origen_status ? String(r.cama_origen_status) : undefined,
    destination:            r.cama_destino ? String(r.cama_destino) : null,
    destinationBedCode:     r.cama_destino_codigo ? String(r.cama_destino_codigo) : undefined,
    destinationBedStatus:   r.cama_destino_status ? String(r.cama_destino_status) : undefined,
    workflow:               (r.workflow as WorkflowType) ?? WorkflowType.INTERNAL,
    status:                 (r.status as TicketStatus) ?? TicketStatus.WAITING_ROOM,
    createdAt:              String(r.created_at ?? ''),
    completedAt:            r.completed_at ? String(r.completed_at) : undefined,
    financier:              r.financiador ? String(r.financiador) : undefined,
    createdBy:              r.created_by ? String(r.created_by) : undefined,
    createdById:            r.created_by_id != null ? String(r.created_by_id) : undefined,
    operador:               r.operador ? String(r.operador) : undefined,
    date:                   r.created_at ? String(r.created_at) : undefined,
    isBedClean:             false,
    isReasonValidated:      true,
    changeReason:           r.motivo_cambio ? String(r.motivo_cambio) : undefined,
    rejectionReason:        r.motivo_cancelacion ? String(r.motivo_cancelacion) : undefined,
    observations:           r.observaciones ? String(r.observaciones) : undefined,
    // Pre-ticket: requisitos de cama tildados por la Coordinadora (snapshot estructurado, para medir).
    requisitosCama:         Array.isArray(r.requisitos_cama) ? r.requisitos_cama.map((x: any) => String(x)) : undefined,
    tipoInternacion:        r.tipo_internacion ? String(r.tipo_internacion) : undefined,
    // "Solicitar limpieza OK" (habitación compartida) y urgencia / ingreso directo. Ver types.ts.
    habCompartida:          r.hab_compartida === true,
    urgencia:               r.urgencia === true,
    pacienteDeclarado:      r.paciente_declarado ? String(r.paciente_declarado) : undefined,
    eventoInternacion:      r.evento_internacion ? String(r.evento_internacion) : undefined,
    porConsolidarAt:        r.por_consolidar_at ? String(r.por_consolidar_at) : undefined,
    targetBedOriginalStatus: r.cama_destino_status ? (r.cama_destino_status as BedStatus) : undefined,
    intervenedByHostess,
    canCancel:              intervenedByHostess === 'NO',
    originSector:           r.cama_origen_area ? String(r.cama_origen_area) : undefined,
    destinationSector:      r.cama_destino_area ? String(r.cama_destino_area) : undefined,
  };
}

// ── Ticket → columnas public.traslados (solo claves definidas → safe para PATCH) ──
function ticketToRow(t: Partial<Ticket>): Record<string, unknown> {
  const map: [keyof Ticket, string][] = [
    ['id',                   'id_univoco'],
    ['patientName',          'paciente'],
    ['patientCode',          'codigo_paciente'],
    ['origin',               'cama_origen'],
    ['originBedCode',        'cama_origen_codigo'],
    ['originBedStatus',      'cama_origen_status'],
    ['destination',          'cama_destino'],
    ['destinationBedCode',   'cama_destino_codigo'],
    ['destinationBedStatus', 'cama_destino_status'],
    ['workflow',             'workflow'],
    ['status',               'status'],
    ['financier',            'financiador'],
    ['createdAt',            'created_at'],
    ['completedAt',          'completed_at'],
    ['createdBy',            'created_by'],
    ['createdById',          'created_by_id'],
    ['changeReason',         'motivo_cambio'],
    ['rejectionReason',      'motivo_cancelacion'],
    ['observations',         'observaciones'],
    ['requisitosCama',       'requisitos_cama'],
    ['tipoInternacion',      'tipo_internacion'],
    ['habCompartida',        'hab_compartida'],
    ['urgencia',             'urgencia'],
    ['pacienteDeclarado',    'paciente_declarado'],
    ['eventoInternacion',    'evento_internacion'],
    ['intervenedByHostess',  'intervino_azafata'],
    // `por_consolidar_at` NO se mapea: lo setea el trigger de la base al entrar a "Por Consolidar".
  ];
  const row = Object.fromEntries(
    map.filter(([key]) => t[key] !== undefined).map(([key, col]) => [col, t[key]]),
  ) as Record<string, unknown>;
  if (row.created_by_id !== undefined) row.created_by_id = Number(row.created_by_id);
  return row;
}

// Busca el traslado ACTIVO que ya tiene esa cama destino (para el 409). El índice único parcial
// (WHERE status NOT IN Consolidado/Cancelado) es la fuente de verdad; esto solo resuelve el id.
async function findDestinationConflict(
  supa: ReturnType<typeof getSupabaseAdmin>,
  destination: string,
  excludeIdUnivoco?: string,
): Promise<string | undefined> {
  let q = supa.from('traslados').select('id_univoco')
    .eq('entorno', ENTORNO).eq('cama_destino', destination)
    .not('status', 'in', `(${TicketStatus.COMPLETED},${TicketStatus.REJECTED})`)
    .limit(1);
  if (excludeIdUnivoco) q = q.neq('id_univoco', excludeIdUnivoco);
  const { data } = await q;
  return data?.[0]?.id_univoco ? String(data[0].id_univoco) : undefined;
}

// ── Clasificación de un PATCH genérico ────────────────────────────────────────
// Qué ACCIÓN es un cambio se decide con el estado guardado (`cur`) y el estado pedido — nunca con flags
// del body. Cada tipo tiene su permiso y su lista de columnas escribibles. Puro y exportado para testearlo.
type FilaActual = { status?: string | null; urgencia?: boolean | null; intervino_azafata?: string | null; cama_destino?: string | null };
export type Cambio =
  | { tipo: 'sin_cambio' }
  | { tipo: 'invalido'; status: number; error: string }
  | { tipo: 'azafata'; permisos: string[]; extremo: 'origin' | 'dest'; cambiaDestino: false }
  | { tipo: 'consolidar' | 'cancelar'; permisos: string[]; cambiaDestino: false }
  | { tipo: 'editar' | 'completar'; permisos: string[]; cambiaDestino: boolean };

const CAMBIO_ESTADO = { status: 409, error: 'El traslado cambió de estado; recargá.' } as const;

export function clasificarCambio(cur: FilaActual, updates: Partial<Ticket>): Cambio {
  const actual = String(cur.status ?? '');
  const nuevo = updates.status != null ? String(updates.status) : '';
  const cerrado = actual === TicketStatus.COMPLETED || actual === TicketStatus.REJECTED;
  const cambiaDestino = updates.destination != null && String(updates.destination) !== String(cur.cama_destino ?? '');

  if (cerrado) {
    // Reintento de un cierre que ya quedó (se cortó la respuesta): no es un error.
    if (nuevo === actual) return { tipo: 'sin_cambio' };
    return { tipo: 'invalido', status: 409, error: 'El traslado ya está cerrado; recargá.' };
  }
  if (nuevo === TicketStatus.PRESOLICITUD && actual !== TicketStatus.PRESOLICITUD) {
    return { tipo: 'invalido', status: 400, error: 'Para volver a pre-ticket usá "Restablecer destino".' };
  }

  if (nuevo === TicketStatus.REJECTED) {
    // Pre-ticket: permiso configurable (Coordinadora, Admisión…). Urgencia: también quien la cargó.
    const permisos = actual === TicketStatus.PRESOLICITUD ? ['cancelar_pre_ticket']
      : cur.urgencia === true ? ['cancelar_ticket', 'cancelar_pre_ticket'] : ['cancelar_ticket'];
    return { tipo: 'cancelar', permisos, cambiaDestino: false };
  }
  if (nuevo === TicketStatus.COMPLETED) {
    if (actual !== TicketStatus.WAITING_CONSOLIDATION) return { tipo: 'invalido', ...CAMBIO_ESTADO };
    return { tipo: 'consolidar', permisos: ['consolidar'], cambiaDestino: false };
  }

  // Pasos de la azafata (sin elegir otra cama): cada uno desde su estado anterior.
  if (!cambiaDestino && nuevo && nuevo !== actual) {
    if (nuevo === TicketStatus.IN_TRANSIT && actual === TicketStatus.WAITING_ROOM) {
      return { tipo: 'azafata', permisos: ['confirmar_limpieza'], extremo: 'dest', cambiaDestino: false };
    }
    if (nuevo === TicketStatus.IN_TRANSPORT) {
      if (actual !== TicketStatus.IN_TRANSIT) return { tipo: 'invalido', ...CAMBIO_ESTADO };
      return { tipo: 'azafata', permisos: ['iniciar_traslado'], extremo: 'origin', cambiaDestino: false };
    }
    if (nuevo === TicketStatus.WAITING_CONSOLIDATION) {
      if (actual !== TicketStatus.IN_TRANSPORT && actual !== TicketStatus.IN_TRANSIT) return { tipo: 'invalido', ...CAMBIO_ESTADO };
      return { tipo: 'azafata', permisos: ['confirmar_recepcion'], extremo: 'dest', cambiaDestino: false };
    }
  }
  // Doble toque / reintento de un paso de azafata que ya quedó: nada que hacer.
  if (!cambiaDestino && nuevo && nuevo === actual && String(updates.intervenedByHostess ?? '') === 'SI') return { tipo: 'sin_cambio' };

  // Lo que queda es configurar el destino de un pre-ticket o editar el traslado (Admisión).
  const estadosDeDestino: string[] = [TicketStatus.WAITING_ROOM, TicketStatus.IN_TRANSIT];
  if (nuevo && nuevo !== actual && !(cambiaDestino && estadosDeDestino.includes(nuevo))) {
    return { tipo: 'invalido', ...CAMBIO_ESTADO };
  }
  if (actual === TicketStatus.PRESOLICITUD) {
    // Con destino + estado es la conversión a traslado (completar_pre_ticket). Sin destino, una edición de sus datos.
    return cambiaDestino
      ? (nuevo ? { tipo: 'completar', permisos: ['completar_pre_ticket'], cambiaDestino: true }
               : { tipo: 'invalido', status: 400, error: 'Configurar el destino necesita el estado del traslado.' })
      : { tipo: 'editar', permisos: ['editar_ticket', 'completar_pre_ticket'], cambiaDestino: false };
  }
  if (cur.urgencia === true) return { tipo: 'invalido', status: 409, error: 'Las urgencias no se editan: cancelá el ticket y volvé a cargarlo.' };
  if (String(cur.intervino_azafata ?? '').trim().toUpperCase() === 'SI') {
    return { tipo: 'invalido', status: 409, error: 'No se puede editar: la azafata ya intervino en este traslado.' };
  }
  if (actual !== TicketStatus.WAITING_ROOM && actual !== TicketStatus.IN_TRANSIT) return { tipo: 'invalido', ...CAMBIO_ESTADO };
  return { tipo: 'editar', permisos: ['editar_ticket'], cambiaDestino };
}

// Columnas que cada tipo de cambio puede escribir. Nunca: id_univoco, autoría (created_*), created_at,
// urgencia / paciente_declarado (se deciden al crear), cama de origen (la mueve "origen automático").
const COLS_DESTINO = ['cama_destino', 'cama_destino_codigo', 'cama_destino_status', 'hab_compartida', 'status', 'observaciones'];
const COLUMNAS_POR_CAMBIO: Record<Exclude<Cambio['tipo'], 'sin_cambio' | 'invalido'>, string[]> = {
  azafata:    ['status', 'cama_destino_status', 'cama_origen_status'],
  consolidar: ['status', 'cama_origen_status'],
  cancelar:   ['status', 'motivo_cancelacion'],
  completar:  COLS_DESTINO,
  editar:     [...COLS_DESTINO, 'workflow', 'motivo_cambio', 'financiador'],
};

// ── Handler ──────────────────────────────────────────────────────────────────
async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  fijarActor(req); // autoría de los eventos = usuario del token (api/authz.ts)

  let supa: ReturnType<typeof getSupabaseAdmin>;
  try { supa = getSupabaseAdmin(); }
  catch (e: any) { console.error('[tickets]', e?.message ?? e); return res.status(503).json({ error: 'Supabase no configurado' }); }

  try {
    // ── GET ────────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      const fetchAll = req.query?.all === '1';
      const patientCode = typeof req.query?.patientCode === 'string' ? req.query.patientCode.trim() : '';
      const search = typeof req.query?.search === 'string' ? req.query.search.trim() : '';
      // Rango de fechas ART (opcional): el cliente (Historial/Monitor) manda from/to y el filtro va
      // SERVER-SIDE por created_at. Antes se traía TODO y se filtraba en el front (parche de la época
      // SharePoint); con la tabla acumulada chocaba con el cap de filas de Supabase → no traía nada.
      const isDay = (s: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? ''));
      const from = isDay(req.query?.from) ? String(req.query.from) : '';
      const to   = isDay(req.query?.to)   ? String(req.query.to)   : '';

      // Alcance de lectura (api/alcance.ts): el histórico y la búsqueda son de Monitor / Historial / Operativa.
      const alc = await alcanceDe(req);
      if (search || fetchAll) {
        const denegado = exigirModulo(alc, 'Home', 'Historial', 'Operativa');
        if (denegado) return res.status(denegado.status).json({ error: denegado.error });
      }

      let data: Record<string, any>[] | null = null;
      let error: { message: string } | null = null;

      if (search) {
        // Búsqueda del Historial por nombre de paciente o ID, CROSS-fecha (ignora el rango): trae los
        // traslados cerrados (Consolidado/Cancelado) que matchean, así el buscador encuentra al paciente
        // aunque su traslado sea de otro día. Se sanitiza el término (chars que romperían el filtro .or de
        // PostgREST) y se limita el resultado.
        const safe = search.replace(/[,()%*\\]/g, ' ').trim();
        if (safe) {
          const like = `%${safe}%`;
          const resS = await supa.from('traslados').select('*').eq('entorno', ENTORNO)
            .in('status', [TicketStatus.COMPLETED, TicketStatus.REJECTED])
            .or(`paciente.ilike.${like},id_univoco.ilike.${like}`)
            .order('created_at', { ascending: false })
            .limit(300);
          data = resS.data; error = resS.error;
        } else {
          data = [];
        }
      } else if (fetchAll) {
        // Histórico por RANGO (Monitor/Historial). Se pagina server-side: PostgREST corta cada
        // request en db-max-rows (histórico ~1000 en el proyecto), así que una sola query se
        // truncaba en silencio y el filtro por fecha del front no encontraba nada. Acá pedimos
        // páginas con .range() avanzando por la cantidad REALMENTE recibida y cortamos SOLO en la
        // página vacía → el rango completo llega siempre, sin importar el cap del proyecto.
        // Orden estable (created_at, id_univoco) para que la paginación no salte ni duplique filas.
        const PAGE = 1000;
        const HARD_CAP = 100_000; // backstop anti-loop (nunca debería alcanzarse con un rango real)
        const acc: Record<string, any>[] = [];
        while (acc.length < HARD_CAP) {
          let pageQ = supa.from('traslados').select('*').eq('entorno', ENTORNO);
          if (from) pageQ = pageQ.gte('created_at', `${from}T00:00:00-03:00`);
          if (to)   pageQ = pageQ.lte('created_at', `${to}T23:59:59-03:00`);
          pageQ = pageQ
            .order('created_at', { ascending: false })
            .order('id_univoco', { ascending: false })
            .range(acc.length, acc.length + PAGE - 1);
          const res = await pageQ;
          if (res.error) { error = res.error; break; }
          const rows = res.data ?? [];
          acc.push(...rows);
          if (rows.length === 0) break; // no hay más filas en el rango
        }
        data = acc;
      } else {
        let q = supa.from('traslados').select('*').eq('entorno', ENTORNO);
        if (patientCode) {
          q = q.eq('codigo_paciente', patientCode);
        } else {
          // Vista viva: activos + cerrados en la ventana de gracia. La ventana existe para que el
          // detector de cambios del cliente vea la transición a Consolidado/Cancelado antes de que el
          // ticket se caiga del payload (misma razón que en la versión SP).
          // Cancelados (Cancelado) con ventana de 1h: las azafatas los siguen viendo en Operativa un
          // rato (admisión a veces carga y cancela, y creían que se "borraron"). Consolidados quedan
          // en 30min. Se discrimina por status con and() anidado dentro del or().
          const graceCutoff  = new Date(Date.now() - 30 * 60 * 1000).toISOString(); // Consolidado: 30min
          const cancelCutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // Cancelado: 1h
          q = q.or(`status.not.in.(${TicketStatus.COMPLETED},${TicketStatus.REJECTED}),and(status.eq.${TicketStatus.COMPLETED},completed_at.gte.${graceCutoff}),and(status.eq.${TicketStatus.REJECTED},completed_at.gte.${cancelCutoff})`);
        }
        const res = await q;
        data = res.data; error = res.error;
      }
      if (error) throw new Error(`Supabase GET failed: ${error.message}`);

      let tickets: Ticket[];
      if (!alc.areas) tickets = (data ?? []).map(rowToTicket);
      else if (search || fetchAll) tickets = (data ?? []).filter(r => trasladoEnAlcance(alc, r)).map(rowToTicket);
      else if (patientCode) {
        // Trayectoria de un paciente: completa si es (o fue) de sus sectores.
        const ok = (data ?? []).some(r => trasladoEnAlcance(alc, r)) || await pacienteEnAlcance(alc, patientCode);
        tickets = ok ? (data ?? []).map(rowToTicket) : [];
      } else {
        // Lista viva: los de otros sectores van sin identificar (hacen falta para saber qué camas están tomadas).
        tickets = (data ?? []).map(r => trasladoEnAlcance(alc, r) ? rowToTicket(r) : anonimizarTraslado(rowToTicket(r)));
      }

      // ETag: hash de ids + campos editables/estado. Una edición de destino/observación (sin
      // mover el status) igual invalida el cache. Útil para ?all=1 on-demand.
      const etag = `"${simpleHash(tickets.map(t => `${t.id}:${t.status}:${t.destination ?? ''}:${t.destinationBedStatus ?? ''}:${t.observations ?? ''}:${t.changeReason ?? ''}:${t.workflow ?? ''}:${t.financier ?? ''}:${t.intervenedByHostess ?? ''}:${t.patientCode ?? ''}:${t.habCompartida ? 1 : 0}:${t.urgencia ? 1 : 0}`).join('|') + (alc.areas ? `#${[...alc.areas].sort().join(',')}` : ''))}"`;
      res.setHeader('ETag', etag);
      if (req.headers?.['if-none-match'] === etag) return res.status(304).end();

      return res.status(200).json({ tickets });
    }

    // ── POST — crear ─────────────────────────────────────────────────────────
    if (req.method === 'POST') {
      const { originAreaName, destinationAreaName } = req.body ?? {};
      const row = ticketToRow(req.body ?? {});
      // Flags booleanos ESTRICTOS: PostgREST castea 't'/'yes'/'1' a true, así que un `urgencia: "t"` se saltearía
      // la rama de validación de abajo (`=== true`) y quedaría urgente sin permiso ni chequeos. Cualquier cosa
      // que no sea el booleano true se trata como false.
      if ('urgencia' in row) row.urgencia = row.urgencia === true;
      if ('hab_compartida' in row) row.hab_compartida = row.hab_compartida === true;
      // Pre-ticket (status 'Presolicitud'): exige el permiso crear_pre_ticket (la Coordinadora).
      if (String(row.status) === TicketStatus.PRESOLICITUD) {
        const denied = await authzPreTicket(req, 'crear_pre_ticket');
        if (denied) return res.status(denied.status).json({ error: denied.error });
      } else if (row.urgencia !== true) {
        // Traslado normal: exige crear_ticket (antes solo lo gateaba la UI) y solo puede nacer en los dos
        // estados que calcula el alta según la cama destino. "Por Consolidar" sin `urgencia` se salteaba
        // el circuito entero (y el gate de urgencia de abajo); "Consolidado" / "Cancelado" inventaban historia.
        const denied = await exigirPermiso(req, 'crear_ticket');
        if (denied) return res.status(denied.status).json({ error: denied.error });
        if (String(row.status) !== TicketStatus.WAITING_ROOM && String(row.status) !== TicketStatus.IN_TRANSIT) {
          return res.status(400).json({ error: 'Estado inicial inválido para un traslado.' });
        }
        if (!row.cama_origen || !row.cama_destino) return res.status(400).json({ error: 'El traslado necesita cama de origen y de destino.' });
      }
      // Autoría y tiempos los pone el SERVIDOR: quién creó sale del token (no del body, que permitía cargar
      // un traslado a nombre de otro) y la hora es la de la base (la del cliente movía los KPIs del Monitor).
      // `operador` (persona identificada en una cuenta compartida) sí viene del cliente: es autodeclarado.
      row.created_by = req.user?.name ? String(req.user.name) : (row.created_by ?? null);
      row.created_by_id = Number(req.user?.id) || null;
      delete row.created_at;   // default now() de la tabla
      delete row.completed_at; // un traslado no nace cerrado
      row.intervino_azafata = 'NO';
      // Urgencia / ingreso directo: el paciente va directo a la cama y todavía no está internado. El ticket
      // nace en "Por Consolidar", con nombre libre y SIN código de paciente (se vincula al consolidar).
      // Se exige el mismo permiso que el pre-ticket (la Coordinadora) y se fuerzan los campos que el
      // cliente no debería poder elegir (origen sentinela, sin código, workflow PRE_TICKET).
      // Variante INTERNADO (06/10/2026): el paciente ya está en una cama del mapa → viene con cama de origen
      // REAL + código de PROGAL y se conservan (se consolida como un traslado normal). Sin las dos cosas,
      // es un NO internado y se fuerza el camino de siempre.
      if (row.urgencia === true) {
        const denied = await authzPreTicket(req, 'crear_pre_ticket');
        if (denied) return res.status(denied.status).json({ error: denied.error });
        const nombre = String(row.paciente ?? '').trim();
        if (nombre.length < 3) return res.status(400).json({ error: 'La urgencia necesita nombre y apellido del paciente.' });
        if (!row.cama_destino) return res.status(400).json({ error: 'La urgencia necesita una cama destino.' });
        if (String(row.status) !== TicketStatus.WAITING_CONSOLIDATION) {
          return res.status(400).json({ error: 'La urgencia debe crearse "Por Consolidar".' });
        }
        row.paciente = nombre;
        const origenReal = String(row.cama_origen ?? '').trim();
        const codigo = String(row.codigo_paciente ?? '').trim();
        const internado = !!origenReal && origenReal !== ORIGEN_URGENCIA && !!codigo;
        if (internado) {
          row.cama_origen = origenReal;
          row.codigo_paciente = codigo;
          row.paciente_declarado = null;
          if (origenReal === String(row.cama_destino)) return res.status(400).json({ error: 'La cama destino no puede ser la misma en la que está el paciente.' });
        } else {
          row.paciente_declarado = nombre;
          row.codigo_paciente = null;
          row.evento_internacion = null;
          row.cama_origen = ORIGEN_URGENCIA;
          row.cama_origen_codigo = null;
        }
        row.workflow = WorkflowType.PRE_TICKET;
        if (!row.motivo_cambio) row.motivo_cambio = MOVIMIENTO_URGENCIA;
      }
      row.entorno = ENTORNO;
      row.version = String(req.body?.version ?? ''); // versión del build del cliente que creó el ticket
      // Responsable (operador de sesión / cuenta compartida) que creó el traslado.
      (row as any).operador = req.body?.operador != null && req.body.operador !== '' ? String(req.body.operador) : null;
      // Nombres de área reales (para que el webhook filtre por piso). No están en Ticket.
      if (originAreaName !== undefined) row.cama_origen_area = originAreaName ? String(originAreaName) : null;
      if (destinationAreaName !== undefined) row.cama_destino_area = destinationAreaName ? String(destinationAreaName) : null;

      // upsert(onConflict id_univoco,entorno, ignoreDuplicates) = idempotencia nativa (reemplaza
      // createTicketIdempotent). Un conflicto del ÍNDICE DE CAMA DESTINO (otro índice) NO lo tapa
      // el onConflict → sale como 23505 y lo traducimos a 409.
      const { error } = await supa.from('traslados')
        .upsert(row, { onConflict: 'id_univoco,entorno', ignoreDuplicates: true });
      if (error) {
        if (error.code === '23505') {
          const conflictingTicketId = row.cama_destino
            ? await findDestinationConflict(supa, String(row.cama_destino))
            : undefined;
          return res.status(409).json({ error: 'Cama destino ya asignada a otro traslado activo.', conflictingTicketId });
        }
        console.error('[tickets] POST failed:', error.message);
        return res.status(500).json({ error: 'Failed to create ticket' });
      }
      return res.status(201).json({ spItemId: String(req.body?.id ?? '') });
    }

    // ── PATCH — actualizar ─────────────────────────────────────────────────────
    if (req.method === 'PATCH') {
      const { spItemId, originArea, destinationArea, ...updates } = req.body as Partial<Ticket> & {
        spItemId?: string; originArea?: string; destinationArea?: string;
      };
      const idUnivoco = String(updates.id ?? spItemId ?? '');
      if (!idUnivoco) return res.status(400).json({ error: 'id/spItemId required' });

      // ── Origen automático: PROGAL movió al paciente de cama con el pedido abierto (ver ticket-origen.ts) ──
      // Lo pide el cliente de quien opera traslados al detectarlo en el mapa. CAS por el origen leído:
      // si dos dispositivos lo detectan a la vez, uno reubica (y deja el evento) y el otro recibe noop.
      if (req.body?.reubicarOrigen) {
        const ro = req.body.reubicarOrigen ?? {};
        const denegados = await Promise.all(['crear_ticket', 'crear_pre_ticket', 'editar_ticket', 'completar_pre_ticket']
          .map(p => authzPreTicket(req, p)));
        if (denegados.every(Boolean)) return res.status(403).json({ error: 'No tenés permiso para modificar traslados.' });
        const { data: cur } = await supa.from('traslados')
          .select('status, cama_origen, cama_destino, codigo_paciente, updated_at')
          .eq('id_univoco', idUnivoco).eq('entorno', ENTORNO).limit(1).maybeSingle();
        const v = validarReubicarOrigen(cur, ro, Date.now());
        if (!v.ok) return res.status(v.status ?? 409).json({ error: v.error });
        if (v.noop) return res.status(200).json({ ok: true, unchanged: true });
        const from = String(ro.from).trim(), to = String(ro.to).trim();
        const { data: upd, error } = await supa.from('traslados').update({
          cama_origen: to,
          cama_origen_codigo: ro.toCode ? String(ro.toCode) : null,
          cama_origen_area: ro.toArea ? String(ro.toArea) : null,
          last_actor_id: Number(req.user?.id) || null,
          version: String(req.body?.version ?? ''),
        }).eq('id_univoco', idUnivoco).eq('entorno', ENTORNO).eq('cama_origen', from).in('status', SIN_SALIR).select('id_univoco');
        if (error) { console.error('[tickets] reubicar origen failed:', error.message); return res.status(500).json({ error: 'No se pudo actualizar el origen.' }); }
        if (!upd?.length) return res.status(409).json({ error: 'El traslado cambió; recargá.' });
        // Mismo formato que las ediciones de Admisión → la auditoría y la trayectoria lo muestran como modificación.
        const usuarioId = Number(req.body?.usuarioId);
        await supa.from('traslado_eventos').insert({
          traslado_id: idUnivoco,
          entorno: ENTORNO,
          tipo: `Modificacion - Origen: ${from} → ${to} - Motivo: Cambio de cama en PROGAL (automático)`,
          usuario: req.body?.usuario ? String(req.body.usuario) : null,
          usuario_id: Number.isFinite(usuarioId) && req.body?.usuarioId ? usuarioId : null,
          operador: req.body?.operador ? String(req.body.operador) : null,
          version: String(req.body?.version ?? ''),
        });
        console.log(`[tickets] origen reubicado ${idUnivoco}: "${from}" → "${to}" (PROGAL)`);
        return res.status(200).json({ ok: true });
      }

      // ── Restablecer destino de un pre-ticket configurado (vuelve a Presolicitud y libera la cama) ──
      // Los campos los fija el servidor (no el body). Vale también con "Habitación lista" marcada por la
      // azafata (26/10/2026); CAS por estado: si justo inició el traslado, 409. La intervención de la azafata
      // era sobre la cama liberada, así que se reinicia (el pre-ticket vuelve a ser editable al reconfigurarlo).
      if (req.body?.restablecerDestino === true) {
        const denied = await authzPreTicket(req, 'completar_pre_ticket');
        if (denied) return res.status(denied.status).json({ error: denied.error });
        const { data: cur } = await supa.from('traslados')
          .select('status, workflow, intervino_azafata, urgencia, cama_destino')
          .eq('id_univoco', idUnivoco).eq('entorno', ENTORNO).limit(1).maybeSingle();
        const v = validarRestablecerDestino(cur);
        if (!v.ok) return res.status(v.status ?? 409).json({ error: v.error });
        if (v.noop) return res.status(200).json({ ok: true, unchanged: true });
        // La cama que vio quien restablece: si otro operador ya restableció y reconfiguró a otra, no se libera esa.
        const destinoVisto = typeof req.body?.destino === 'string' ? String(req.body.destino) : '';
        if (destinoVisto && destinoVisto !== String(cur!.cama_destino ?? '')) {
          return res.status(409).json({ error: 'El destino de este pre-ticket cambió; recargá.' });
        }
        const { data: upd, error } = await supa.from('traslados').update({
          status: TicketStatus.PRESOLICITUD,
          cama_destino: null,
          cama_destino_codigo: null,
          cama_destino_status: null,
          cama_destino_area: null,
          hab_compartida: false,
          intervino_azafata: 'NO',
          last_actor_id: Number(req.user?.id) || null,
          version: String(req.body?.version ?? ''),
        }).eq('id_univoco', idUnivoco).eq('entorno', ENTORNO).eq('status', String(cur!.status))
          .eq('cama_destino', String(cur!.cama_destino ?? '')).select('id_univoco');
        if (error) { console.error('[tickets] restablecer destino failed:', error.message); return res.status(500).json({ error: 'No se pudo restablecer el destino.' }); }
        if (!upd?.length) return res.status(409).json({ error: 'El traslado cambió de estado o de destino (por ejemplo, la azafata ya marcó la habitación o inició el traslado); recargá.' });
        // El evento lo deja el servidor (solo quien ganó el CAS): desde el cliente se perdía si se cortaba la
        // respuesta, o se duplicaba en un reintento (QA del 20/10, v1.12.1).
        const motivo = String(req.body?.motivo ?? '').trim().slice(0, 300);
        const usuarioId = Number(req.body?.usuarioId);
        await supa.from('traslado_eventos').insert({
          traslado_id: idUnivoco,
          entorno: ENTORNO,
          tipo: `Modificacion - Destino: ${cur!.cama_destino ?? '—'} → (sin destino) - Motivo: Destino restablecido${motivo ? ` — ${motivo}` : ''}`,
          usuario: req.body?.usuario ? String(req.body.usuario) : null,
          usuario_id: Number.isFinite(usuarioId) && req.body?.usuarioId ? usuarioId : null,
          operador: req.body?.operador ? String(req.body.operador) : null,
          version: String(req.body?.version ?? ''),
        });
        return res.status(200).json({ ok: true });
      }

      // ── Cambio genérico: se clasifica contra el estado GUARDADO y se exige el permiso de esa acción ──
      const { data: cur } = await supa.from('traslados')
        .select('status, urgencia, codigo_paciente, intervino_azafata, cama_destino, cama_origen_area, cama_destino_area')
        .eq('id_univoco', idUnivoco).eq('entorno', ENTORNO).limit(1).maybeSingle();
      if (!cur) return res.status(404).json({ error: 'Traslado no encontrado.' });

      const cambio = clasificarCambio(cur, updates);
      if (cambio.tipo === 'sin_cambio') return res.status(200).json({ ok: true, unchanged: true });
      if (cambio.tipo === 'invalido') return res.status(cambio.status).json({ error: cambio.error });

      const rol = await resolverRol(req);
      const denegado = decidirPermiso(rol, cambio.permisos, { userId: String(req.user?.id ?? '') });
      if (denegado) return res.status(denegado.status).json({ error: denegado.error });

      // Consolidar una URGENCIA exige un paciente REAL: sin código de PROGAL el ticket (y su trayectoria)
      // quedaría flotando, asociado a un nombre libre. Se enforça acá y no sólo en el modal.
      if (cambio.tipo === 'consolidar' && cur.urgencia === true) {
        const codigo = String(updates.patientCode ?? cur.codigo_paciente ?? '').trim();
        if (!codigo) {
          return res.status(422).json({ error: 'Una urgencia necesita un paciente vinculado (código de PROGAL) para consolidarse.' });
        }
      }

      // ── Piso de la azafata ──
      // Una azafata solo ejecuta acciones de su(s) piso(s). Regla HRA (Sala de Espera): si el extremo
      // requerido es HRA, se usa el piso real del otro extremo. Solo aplica a roles con filterByFloors.
      // Vale para TODA acción de azafata, la mande como la mande el cliente: antes dependía de que el body
      // trajera intervenedByHostess:'SI', y omitirlo salteaba el control (auditoría 15/12/2026).
      if (cambio.tipo === 'azafata' && rol.estado === 'ok' && rol.role.filterByFloors) {
        const areas = rol.areas;
        const hasAll = areas.length >= 9; // mismo criterio "full access" que push-utils
        // Sin sectores cargados en el ABM no se recorta: la app se los hace elegir al entrar (AreaSelectionModal)
        // y el servidor no los conoce. Igual que hasta ahora.
        if (areas.length && !hasAll) {
          // Sector GUARDADO en el traslado primero; el que manda el cliente solo si no hay guardado (una
          // azafata del 5° marcó "Habitación lista" de un traslado UCO → 6° con el mapa incompleto, 27/10/2026).
          const { origin, dest } = effectiveAreaNames(
            cur.cama_origen_area || originArea || undefined,
            cur.cama_destino_area || destinationArea || undefined,
          );
          const requiredArea = cambio.extremo === 'origin' ? origin : dest;
          if (requiredArea && !areas.includes(requiredArea)) {
            console.warn(`[tickets] PATCH 403 — user=${req.user?.id} areas=[${areas.join(',')}] requiredArea="${requiredArea}" status=${updates.status}`);
            return res.status(403).json({ error: 'No autorizado: el traslado no pertenece a tus pisos asignados.' });
          }
        }
      }

      // Solo las columnas que esa acción puede tocar (lista por tipo de cambio): el resto del body se ignora.
      const todas = ticketToRow(updates);
      const fields: Record<string, unknown> = {};
      for (const col of COLUMNAS_POR_CAMBIO[cambio.tipo]) if (todas[col] !== undefined) fields[col] = todas[col];
      // Paciente real de una urgencia: solo al consolidarla (es el vínculo con PROGAL).
      if (cambio.tipo === 'consolidar' && cur.urgencia === true) {
        for (const col of ['paciente', 'codigo_paciente', 'evento_internacion']) if (todas[col] !== undefined) fields[col] = todas[col];
      }
      if (cambio.tipo === 'azafata') fields.intervino_azafata = 'SI';
      // Cierre: la hora la pone el servidor (la del cliente movía los tiempos del Monitor).
      if (cambio.tipo === 'consolidar' || cambio.tipo === 'cancelar') fields.completed_at = new Date().toISOString();
      fields.last_actor_id = Number(req.user?.id) || null; // quién hizo la acción → excludeUser del webhook
      fields.version = String(req.body?.version ?? ''); // versión del build del cliente que hizo el cambio
      // Sector de las camas: es contra lo que se valida el piso de la azafata y por donde filtra el push.
      // Un sector ya guardado NO se pisa desde el body (una azafata lo reescribía a su piso y pasaba el
      // control); solo se completa si falta, o se actualiza cuando en este mismo cambio se elige otro destino.
      if (originArea && !cur.cama_origen_area) fields.cama_origen_area = String(originArea);
      if (cambio.cambiaDestino) fields.cama_destino_area = destinationArea ? String(destinationArea) : null;
      else if (destinationArea && !cur.cama_destino_area) fields.cama_destino_area = String(destinationArea);

      // CAS por el estado leído: si otro dispositivo lo cambió en el medio, no se pisa (409 y recarga).
      // Cubre también la acción de azafata sobre un pedido que volvió a Presolicitud por "Restablecer
      // destino" o que se cerró (QA del 20/10, v1.12.1).
      let q = supa.from('traslados').update(fields).eq('id_univoco', idUnivoco).eq('entorno', ENTORNO)
        .eq('status', String(cur.status));
      if (cambio.tipo === 'azafata') {
        // Y sobre el MISMO destino que veía la azafata: si se restableció y se reconfiguró a otra cama, "Iniciar
        // traslado" con la grilla atrasada mandaba al paciente a una cama que nadie preparó (QA 26/10, v1.13.0).
        // Clientes viejos no lo mandan → sin filtro.
        const expectedDestination = (req.body as any)?.expectedDestination;
        if (typeof expectedDestination === 'string' && expectedDestination) q = q.eq('cama_destino', expectedDestination);
      }
      const { data: upd, error } = await q.select('id_univoco');
      if (!error && !upd?.length) {
        return res.status(409).json({ error: 'El traslado cambió (se restableció o se modificó el destino, se canceló o se cerró); recargá.' });
      }
      if (error) {
        if (error.code === '23505' && updates.destination) {
          const conflictingTicketId = await findDestinationConflict(supa, String(updates.destination), idUnivoco);
          return res.status(409).json({ error: 'Cama destino ya asignada a otro traslado activo.', conflictingTicketId });
        }
        console.error('[tickets] PATCH failed:', error.message);
        return res.status(500).json({ error: 'Failed to update ticket' });
      }
      // El push (NEW_TICKET/STATUS_UPDATE/RECEPTION_CONFIRMED) lo dispara el webhook, no este endpoint.
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err: any) {
    console.error('[api/tickets]', err);
    return res.status(500).json({ error: err.message ?? 'Internal error' });
  }
}

export default requireAuth(handler);
