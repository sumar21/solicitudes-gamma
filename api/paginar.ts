/**
 * Lecturas de más de 1.000 filas (23/12/2026).
 *
 * Supabase corta cada consulta en 1.000 filas aunque se pida `.limit(20000)`, y no avisa. El histórico de comandas (~290
 * por día) mostraba solo los últimos 3 o 4 días de cualquier rango. `traerTodo` pide el resto de las páginas.
 */
import { gzipSync } from 'node:zlib';

const PAGINA = 1000;
const EN_PARALELO = 6;
const TOPE = 60_000; // corte de seguridad

type Respuesta = { data: any[] | null; error: { message: string } | null; count?: number | null };

/**
 * `armar` devuelve la consulta de un tramo: tiene que ser NUEVA en cada llamada, con `count: 'exact'` y un orden que
 * termine en `id` (sin desempate, dos páginas pueden repetir u omitir filas). Si falla una página falla todo: un
 * histórico con huecos es peor que un error.
 */
export async function traerTodo(armar: (desde: number, hasta: number) => PromiseLike<Respuesta>): Promise<{ data: any[]; error: { message: string } | null }> {
  const primera = await armar(0, PAGINA - 1);
  if (primera.error) return { data: [], error: primera.error };
  const filas = [...(primera.data ?? [])];
  const paso = filas.length; // lo que el servidor entrega de verdad por página
  const total = Math.min(primera.count ?? paso, TOPE);
  const inicios: number[] = [];
  if (paso) for (let i = paso; i < total; i += paso) inicios.push(i);
  for (let i = 0; i < inicios.length; i += EN_PARALELO) {
    const tanda = await Promise.all(inicios.slice(i, i + EN_PARALELO).map(d => armar(d, d + paso - 1)));
    for (const r of tanda) {
      if (r.error) return { data: [], error: r.error };
      filas.push(...(r.data ?? []));
    }
  }
  // Si entró una fila nueva mientras se leía, las páginas se corren y una puede venir dos veces.
  const vistas = new Set<string>();
  return { data: filas.filter(f => f?.id == null || (!vistas.has(String(f.id)) && !!vistas.add(String(f.id)))), error: null };
}

/** JSON comprimido si es grande: Vercel rechaza respuestas de más de 4,5 MB (~30 días de comandas sin comprimir). */
export function enviarJson(req: any, res: any, cuerpo: unknown): unknown {
  const texto = JSON.stringify(cuerpo);
  if (texto.length < 100_000 || typeof res.send !== 'function' || !/\bgzip\b/.test(String(req.headers?.['accept-encoding'] ?? ''))) {
    return res.status(200).json(cuerpo);
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Vary', 'Accept-Encoding');
  return res.status(200).send(gzipSync(texto));
}
