/** Sectores de un usuario (PisosAzafata_u de 00.Usuarios): códigos cortos → nombres de área. */
// Short codes → full Area names (mismo map que api/auth.ts y api/users.ts).
const AREA_CODES: Record<string, string> = {
  P4: 'Internacion 4° Piso HPR',
  P5: 'Internacion 5° Piso HPR',
  P6: 'Internacion 6° Piso HPR',
  P7: 'Internacion 7° Piso HPR',
  P8: 'Internacion 8° Piso HPR',
  HIT: 'Internación Transitoria HPR',
  HSS: 'Servicio de Neurofisiologia (Sueño) HPR',
  HUC: 'Unidad Coronaria HPR',
  HUQ: 'Unidad Recuperaciòn Postquirùrgica',
  HUT: 'Unidad de Terapia Intensiva HPR',
};

/** Convierte el valor guardado en SP (codes o nombres viejos) → nombres de área. */
export function decodeFloors(raw: string): string[] {
  if (!raw) return [];
  return raw.split(';').map(s => s.trim()).filter(Boolean).map(s => AREA_CODES[s] ?? s);
}
