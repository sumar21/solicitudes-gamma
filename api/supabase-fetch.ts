/**
 * `fetch` con tiempo máximo para el cliente admin de Supabase (15/12/2026).
 *
 * Sin techo, una conexión colgada entre Vercel y Supabase retenía el pedido hasta que Vercel lo mataba: un
 * GET /api/tickets quedó 60 s esperando y terminó en 504 (15/12/2026, 14:30). La base corta sola cualquier
 * consulta a los 8 s (statement_timeout), así que pasar de 10 s es conexión colgada, no consulta lenta.
 *
 *   - LECTURAS (GET / HEAD): 10 s y UN reintento, que sale por una conexión nueva. Importa: varios endpoints
 *     responden lista vacía cuando la consulta falla, y sin reintento un cuelgue haría desaparecer un momento
 *     las comandas / limpiezas / cirugías del mapa.
 *   - ESCRITURAS: 15 s y SIN reintento: pudo haberse guardado aunque no llegara la respuesta.
 *
 * Al agotarse se lanza un error con name 'AbortError' a propósito: postgrest-js reintenta por su cuenta los
 * errores de red de las lecturas (hasta 3 veces más) salvo ese, y los tiempos se acumularían. Los demás errores
 * de red pasan tal cual y conservan ese reintento de la librería.
 */
export const TECHOS = { lecturaMs: 10_000, escrituraMs: 15_000 };

export async function fetchConTecho(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const metodo = String(init.method ?? 'GET').toUpperCase();
  const esLectura = metodo === 'GET' || metodo === 'HEAD';
  const ms = esLectura ? TECHOS.lecturaMs : TECHOS.escrituraMs;
  const intentos = esLectura ? 2 : 1;

  for (let n = 1; ; n++) {
    const techo = AbortSignal.timeout(ms);
    try {
      return await fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, techo]) : techo });
    } catch (e) {
      if (!techo.aborted || init.signal?.aborted) throw e; // error de red común, o lo canceló el que llamó
      const tabla = String(input instanceof Request ? input.url : input).split('?')[0].split('/').pop();
      console.warn(`[supabase] ${metodo} ${tabla} sin respuesta en ${ms} ms (intento ${n}/${intentos})`);
      if (n >= intentos) throw new DOMException(`Supabase no respondió en ${ms} ms`, 'AbortError');
    }
  }
}
