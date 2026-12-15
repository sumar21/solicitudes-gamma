/**
 * Autorización server-side de las acciones de CIRUGÍA (api/cirugia.ts + api/cirugia-marcas.ts).
 *
 * El gating de cirugía era 100% client-side (CirugiasView / la cama en el Mapa esconden los botones
 * con can(user, 'cirugia_*')), pero un POST/PATCH directo con un token válido lo salteaba. Este seam
 * enforça lo mismo en el server, con el MISMO criterio que el resto de la app:
 *   - Permiso: rol resuelto sin el permiso, o usuario SIN rol activo → 403. Si NO SE PUDO consultar el rol
 *     (hipo de SharePoint / Supabase), no bloquea (criterio de api/authz.ts, 15/12/2026).
 *   - Área: si el rol filtra por pisos (filterByFloors) y no es full-access, la operatoria debe pertenecer
 *     a un sector asignado — mismo patrón que tickets.ts (getUserAreasById + areas.length >= 9).
 *
 * Devuelve `null` si está autorizado, o `{ status, error }` para cortar con ese código.
 */
import { resolverRol, decidirPermiso } from './authz.js';

// `area`: el sector (o los sectores) desde los que se puede hacer la acción; alcanza con tener UNO.
// Las transiciones de cirugía pasan [sector de origen, sector actual del paciente]: la operatoria sigue al
// paciente, que PROGAL pudo mover (ITR → 817, piso → UTI) (20/10/2026).
export async function authzCirugia(
  req: any,
  permiso: string,
  area?: string | null | (string | null | undefined)[],
): Promise<{ status: number; error: string } | null> {
  // Rol y sectores del usuario del token (api/authz.ts). Un usuario sin rol ACTIVO se niega; si no se pudo
  // consultar (caída de SharePoint / Supabase) no se bloquea — la operatoria de cirugía no frena por un hipo.
  const rol = await resolverRol(req);
  const denegado = decidirPermiso(rol, permiso, { userId: String(req?.user?.id ?? '') });
  if (denegado) return denegado;

  if (rol.estado === 'ok' && !sectorAutorizado(rol.role.filterByFloors, rol.areas, area)) {
    return { status: 403, error: 'No autorizado: la cirugía no pertenece a tus pisos asignados.' };
  }
  return null;
}

/** Regla de sector (pura, testeable: scripts/check-cirugia-authz.mts). Solo restringe a roles que filtran
 *  por pisos y no son full-access (>= 9 áreas). Pasa si el usuario tiene ALGUNO de los sectores candidatos;
 *  sin sector conocido no se bloquea (fail-open, como el resto de la app). */
export function sectorAutorizado(
  filterByFloors: boolean,
  userAreas: readonly string[],
  area?: string | null | (string | null | undefined)[],
): boolean {
  const hasAll = userAreas.length >= 9; // mismo criterio "full access" que tickets.ts / push-utils
  const candidatas = (Array.isArray(area) ? area : [area]).filter((a): a is string => !!a && !!String(a).trim()).map(String);
  if (!filterByFloors || !userAreas.length || hasAll || !candidatas.length) return true;
  return candidatas.some(a => userAreas.includes(a));
}
