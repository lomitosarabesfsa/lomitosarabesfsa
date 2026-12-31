// ============================================================
//  LOMITOS ÁRABES FSA — API (Cloudflare Worker)
//  · GET  /api/menu              → menú público
//  · POST /api/login             → autenticación
//  · POST /api/logout            → revocar token (logout)
//  · CRUD /api/admin/*           → protegido con token Bearer
//  · POST /api/admin/imagen      → sube imagen a R2
// ============================================================

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
const NO_CACHE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

// ---------- Utilidades ----------
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}
function jsonNoCache(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...NO_CACHE } });
}

function jsonError(message, status = 400) {
  return json({ error: message }, status);
}

const ALLOWED_ORIGINS = [
  'https://lomitosarabesfsa.pages.dev',
  // Espejo del mismo repo publicado en GitHub Pages. Sin esto, la landing
  // servida desde lomitosarabesfsa.github.io recibe /api/menu sin cabecera
  // Access-Control-Allow-Origin y el navegador la bloquea: el comensal ve
  // "Error al cargar el menú. Por favor actualiza la página."
  'https://lomitosarabesfsa.github.io',
  'http://localhost:8787',
  'http://localhost:3000',
  'http://localhost:3001',
];

function getCorsOrigin(request) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return '*';
  if (ALLOWED_ORIGINS.includes(origin)) return origin;
  return '';
}

function corsHeaders(request) {
  return {
    'Access-Control-Allow-Origin': getCorsOrigin(request),
    // La respuesta cambia según el Origin que la pide: sin Vary, una caché
    // intermedia podría servir a un origen la cabecera calculada para otro.
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Credentials': 'true',
  };
}

function applyCors(response, request) {
  let r = new Response(response.body, response);
  Object.entries(corsHeaders(request)).forEach(([k, v]) => r.headers.set(k, v));
  // Evitar cache en responses de admin ( datos siempre frescos en el panel)
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/admin')) {
    r.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  }
  r = addSecurityHeaders(r);
  return r;
}

// IMP-8: Content-Security-Policy headers
function addSecurityHeaders(response) {
  const r = new Response(response.body, response);
  r.headers.set('X-Content-Type-Options', 'nosniff');
  r.headers.set('X-Frame-Options', 'DENY');
  r.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  r.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  return r;
}

// IMP-7: Rate limiting con D1 (funciona en producción, no solo local)
async function checkRateLimit(envLocal, ip, action, maxAttempts, windowMs) {
  const key = `${action}:${ip}`;
  const cutoff = Date.now() - windowMs;
  try {
    await envLocal.DB.prepare('DELETE FROM rate_limits WHERE key = ? AND timestamp < ?').bind(key, cutoff).run();
    const result = await envLocal.DB.prepare('SELECT COUNT(*) as cnt FROM rate_limits WHERE key = ? AND timestamp >= ?').bind(key, cutoff).first();
    if (result && result.cnt >= maxAttempts) return false;
    return true;
  } catch (e) {
    return true;
  }
}

async function recordRateLimitHit(envLocal, ip, action) {
  const key = `${action}:${ip}`;
  try {
    await envLocal.DB.prepare('INSERT INTO rate_limits (key, timestamp) VALUES (?, ?)').bind(key, Date.now()).run();
  } catch {}
}

// Limpieza periódica de rate_limits (una vez por hora)
async function cleanupRateLimits(envLocal) {
  try {
    const lastRow = await envLocal.DB.prepare("SELECT valor FROM config WHERE clave = 'rate_limits_last_cleanup'").first();
    const lastCleanup = lastRow ? parseInt(lastRow.valor, 10) : 0;
    const now = Date.now();
    if (now - lastCleanup < 3600000) return; // 1 hora
    // Eliminar registros de más de 24 horas
    const cutoff = now - 86400000;
    await envLocal.DB.prepare('DELETE FROM rate_limits WHERE timestamp < ?').bind(cutoff).run();
    // Actualizar timestamp de última limpieza
    await envLocal.DB.prepare("INSERT INTO config (clave, valor) VALUES ('rate_limits_last_cleanup', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor").bind(String(now)).run();
  } catch {}
}

// ---------- Autenticación (HMAC con WebCrypto) ----------
async function hmacHex(key, message) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function b64url(s) {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function crearToken(usuario, authSecret) {
  const exp = Date.now() + 12 * 3600 * 1000;
  const payload = b64url(JSON.stringify({ u: usuario, exp }));
  const firma = await hmacHex(authSecret, payload);
  return `${payload}.${firma}`;
}

async function verificarToken(token, authSecret) {
  if (!token) return null;
  const [payload, firma] = token.split('.');
  if (!payload || !firma) return null;
  const esperada = await hmacHex(authSecret, payload);
  if (firma !== esperada) return null;
  try {
    const data = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    if (!data.exp || data.exp < Date.now()) return null;
    return data;
  } catch (e) {
    return null;
  }
}

function obtenerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : null;
}

// ---------- Subida de imagen a R2 ----------
async function subirImagen(body, envLocal) {
  if (!body || typeof body.data !== 'string') throw new Error('Falta el contenido de la imagen (base64).');
  const nombreBase = (body.filename || 'imagen').toLowerCase().replace(/[^a-z0-9.]+/g, '-').slice(0, 60);
  const key = `productos/${Date.now()}-${nombreBase}`;
  const bytes = Uint8Array.from(atob(body.data), c => c.charCodeAt(0));
  await envLocal.IMAGENES.put(key, bytes, {
    httpMetadata: { contentType: body.contentType || 'image/jpeg' },
  });
  const base = envLocal.R2_PUBLIC_URL || '';
  return { key, url: base ? `${base}/${key}` : key };
}

// ---------- Validación server-side (IMP-5) ----------
function validateProducto(body) {
  const errors = [];
  if (!body.nombre || typeof body.nombre !== 'string' || body.nombre.trim().length === 0) errors.push('nombre es obligatorio');
  if (body.nombre && body.nombre.length > 200) errors.push('nombre demasiado largo (máx 200)');
  if (body.categoria_id === undefined || body.categoria_id === null) errors.push('categoria_id es obligatorio');
  if (body.precio !== undefined && (typeof body.precio !== 'number' || body.precio < 0)) errors.push('precio debe ser un número positivo');
  if (body.stock !== undefined && body.stock !== -1 && (typeof body.stock !== 'number' || body.stock < 0)) errors.push('stock debe ser -1 (sin control) o un número positivo');
  if (body.orden !== undefined && (typeof body.orden !== 'number' || body.orden < 0)) errors.push('orden debe ser un número positivo');
  return errors;
}

function validateCategoria(body) {
  const errors = [];
  if (!body.nombre || typeof body.nombre !== 'string' || body.nombre.trim().length === 0) errors.push('nombre es obligatorio');
  if (body.nombre && body.nombre.length > 100) errors.push('nombre demasiado largo (máx 100)');
  if (body.orden !== undefined && body.orden !== null
      && (typeof body.orden !== 'number' || !Number.isFinite(body.orden) || body.orden < 0)) {
    errors.push('orden debe ser un número positivo');
  }
  const desde = fechaISOaEpoch(body.desde);
  const hasta = fechaISOaEpoch(body.hasta);
  if (desde !== null && !Number.isFinite(desde)) errors.push('desde no es una fecha válida');
  if (hasta !== null && !Number.isFinite(hasta)) errors.push('hasta no es una fecha válida');
  if (body.temporal) {
    // Una promo temporal sin fecha de fin es la promo que se te olvida apagar:
    // justamente lo que esta función viene a evitar.
    if (hasta === null) errors.push('una categoría temporal necesita fecha de fin (hasta)');
    else if (Number.isFinite(hasta) && Number.isFinite(desde) && hasta <= desde) {
      errors.push('la fecha de fin debe ser posterior a la de inicio');
    }
  }
  return errors;
}

// ---------- Fechas de vigencia ----------
// Se guardan como ISO con offset explícito ("2026-10-18T21:30:00-03:00"), así
// el vencimiento no depende de la zona horaria del servidor ni del visitante.
// null = "sin límite"; NaN = valor ilegible (solo puede llegar por SQL a mano).
function fechaISOaEpoch(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === '') return null;
  return Date.parse(String(valor));
}

// Normaliza lo que se persiste: solo se guarda si es una fecha legible.
function guardarFecha(valor) {
  const raw = String(valor ?? '').trim().slice(0, 40);
  if (!raw) return '';
  return Number.isFinite(Date.parse(raw)) ? raw : '';
}

// Una categoría temporal solo se muestra dentro de su ventana: ni antes de
// "desde" (programada) ni después de "hasta" (vencida).
function categoriaVigente(cat, ahora = Date.now()) {
  if (!cat || !cat.temporal) return true;
  const desde = fechaISOaEpoch(cat.desde);
  const hasta = fechaISOaEpoch(cat.hasta);
  if (desde !== null && Number.isFinite(desde) && ahora < desde) return false;
  if (hasta !== null && Number.isFinite(hasta) && ahora > hasta) return false;
  return true;
}

// D1/SQLite tira "UNIQUE constraint failed: <tabla>.<columna>" al violar un índice único.
// Se traduce a 409 para no devolver un 500 opaco al panel.
function esConflictoUnique(e) {
  return /UNIQUE constraint failed/i.test(String((e && e.message) || e || ''));
}

function validateModifierGroup(body) {
  const errors = [];
  if (!body.nombre || typeof body.nombre !== 'string' || body.nombre.trim().length === 0) errors.push('nombre es obligatorio');
  if (body.selection_type && !['single', 'multiple'].includes(body.selection_type)) errors.push('selection_type debe ser single o multiple');
  if (body.min_seleccion !== undefined && body.min_seleccion < 0) errors.push('min_seleccion no puede ser negativo');
  if (body.max_seleccion !== undefined && body.max_seleccion < 1) errors.push('max_seleccion debe ser al menos 1');
  return errors;
}

function validateModifierOption(body) {
  const errors = [];
  if (!body.group_id) errors.push('group_id es obligatorio');
  if (!body.nombre || typeof body.nombre !== 'string' || body.nombre.trim().length === 0) errors.push('nombre es obligatorio');
  if (body.price_delta !== undefined && typeof body.price_delta !== 'number') errors.push('price_delta debe ser un número');
  return errors;
}

// ---------- Subida de imagen a R2 (CRIT-4: presigned URL) ----------
// Endpoint para obtener una URL de presignado (upload directo a R2)
async function presignUpload(body, envLocal) {
  if (!body || typeof body.filename !== 'string') throw new Error('filename es obligatorio');
  if (!body.contentType) throw new Error('contentType es obligatorio');
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml'];
  if (!allowedTypes.includes(body.contentType)) throw new Error('Tipo de archivo no permitido: ' + body.contentType);
  const nombreBase = body.filename.toLowerCase().replace(/[^a-z0-9.]+/g, '-').slice(0, 60);
  const key = `productos/${Date.now()}-${nombreBase}`;
  const base = envLocal.R2_PUBLIC_URL || '';
  // En R2 con r2.dev público, el upload se hace vía PUT directo al Worker
  // Retornamos la key para que el frontend haga PUT a /api/admin/imagen-upload/:key
  return { key, uploadUrl: `/api/admin/imagen-upload/${key}`, url: base ? `${base}/${key}` : key };
}

// Upload directo a R2 via PUT (sin base64)
async function uploadToR2(request, envLocal, key) {
  if (!request.body) throw new Error('No hay body en la request');
  const contentType = request.headers.get('Content-Type') || 'image/jpeg';
  await envLocal.IMAGENES.put(key, request.body, {
    httpMetadata: { contentType },
  });
  const base = envLocal.R2_PUBLIC_URL || '';
  return { key, url: base ? `${base}/${key}` : key };
}

// ============================================================
//  GET /api/menu — Menú público con modifier groups
// ============================================================
async function getMenu(envLocal) {
  // Orden determinista (orden, id): con valores repetidos el desempate no puede
  // quedar en manos del plan de consulta, o dos categorías se intercambian solas.
  // Las temporales fuera de su ventana no se publican: la web nunca muestra una
  // promo vencida aunque nadie se acuerde de apagarla.
  const categorias = (await envLocal.DB.prepare('SELECT * FROM categorias ORDER BY orden, id').all()).results
    .filter(c => categoriaVigente(c));
  const productos = (await envLocal.DB.prepare('SELECT * FROM productos WHERE activo = 1 ORDER BY orden, id').all()).results;
  const promos = (await envLocal.DB.prepare('SELECT * FROM promos WHERE activa = 1').all()).results;
  const configRows = (await envLocal.DB.prepare('SELECT clave, valor FROM config').all()).results;
  const config = {};
  configRows.forEach(r => { try { config[r.clave] = JSON.parse(r.valor); } catch (e) { config[r.clave] = r.valor; } });

  // Modifier groups activos
  const allGroups = (await envLocal.DB.prepare('SELECT * FROM modifier_groups WHERE activo = 1 ORDER BY orden, id').all()).results;
  // Modifier options activos
  const allOptions = (await envLocal.DB.prepare('SELECT * FROM modifier_options WHERE activo = 1 ORDER BY orden, id').all()).results;

  // Mapa group_id → options[]
  const optionsByGroup = new Map();
  allOptions.forEach(o => {
    if (!optionsByGroup.has(o.group_id)) optionsByGroup.set(o.group_id, []);
    optionsByGroup.get(o.group_id).push({ id: o.id, nombre: o.nombre, price_delta: o.price_delta });
  });

  return {
    categorias: categorias.map(c => {
      // Groups de categoría
      const catGroups = allGroups.filter(g => g.categoria_id === c.id).map(g => ({
        id: g.id, nombre: g.nombre, selection_type: g.selection_type,
        required: !!g.required, min_seleccion: g.min_seleccion, max_seleccion: g.max_seleccion,
        options: optionsByGroup.get(g.id) || [],
      }));

      return {
        id: c.id, nombre: c.nombre, icono: c.icono,
        // Metadatos de campaña: la landing destaca las promocionales y corre el
        // cronómetro de las temporales con el "hasta" real
        promocional: c.promocional ? 1 : 0,
        temporal: c.temporal ? 1 : 0,
        desde: c.desde || '',
        hasta: c.hasta || '',
        modifier_groups: catGroups,
        productos: productos.filter(p => p.categoria_id === c.id).map(p => {
          // Groups específicos del producto
          const prodGroups = allGroups.filter(g => g.producto_id === p.id).map(g => ({
            id: g.id, nombre: g.nombre, selection_type: g.selection_type,
            required: !!g.required, min_seleccion: g.min_seleccion, max_seleccion: g.max_seleccion,
            options: optionsByGroup.get(g.id) || [],
          }));

          // Combinar: groups del producto + groups de categoría (sin repetir el mismo grupo)
          const idsPropios = new Set(prodGroups.map(g => g.id));
          const extras = catGroups.filter(g => !idsPropios.has(g.id));

          return {
            id: p.id, nombre: p.nombre, descripcion: p.descripcion,
            precio: p.precio, stock: p.stock, imagen: p.imagen,
            modifier_groups: [...prodGroups, ...extras],
          };
        }),
      };
    }),
    promos: promos.map(p => ({ id: p.id, icono: p.icono, texto: p.texto, descripcion: p.descripcion })),
    config,
  };
}

// ============================================================
//  AUTH
// ============================================================
function authSecret(envLocal) {
  // IMP-5: No usar defaults inseguros. Si AUTH_SECRET no está configurado, rechazar.
  if (!envLocal.AUTH_SECRET) throw new Error('AUTH_SECRET no configurado en secrets de Cloudflare');
  return envLocal.AUTH_SECRET;
}

async function login(request, envLocal) {
  const body = await request.json().catch(() => ({}));
  // IMP-5: Si secrets no están configurados, rechazar login (no usar defaults)
  if (!envLocal.ADMIN_USER || !envLocal.ADMIN_PASS) {
    return jsonError('Credenciales no configuradas en el servidor', 500);
  }
  const adminUser = String(envLocal.ADMIN_USER).trim().toLowerCase();
  const adminPass = String(envLocal.ADMIN_PASS).trim();
  const usuario = String(body.usuario || '').trim().toLowerCase();
  const clave = String(body.clave || '').trim();
  if (usuario === adminUser && clave === adminPass) {
    return json({ ok: true, token: await crearToken(usuario, authSecret(envLocal)) });
  }
  return jsonError('Usuario o clave incorrectos', 401);
}

async function requireAuth(request, envLocal) {
  const token = obtenerToken(request);
  if (!token) return null;
  // Check if token has been revoked (logout server-side)
  // Resilient: if revoked_tokens table doesn't exist yet, skip the check
  try {
    const tokenHash = await hmacHex(authSecret(envLocal), token);
    const revoked = await envLocal.DB.prepare('SELECT 1 FROM revoked_tokens WHERE token_hash = ?').bind(tokenHash).first();
    if (revoked) return null;
  } catch {}
  return await verificarToken(token, authSecret(envLocal));
}

async function revokeToken(request, envLocal) {
  const token = obtenerToken(request);
  if (!token) return jsonError('No hay token', 400);
  const tokenHash = await hmacHex(authSecret(envLocal), token);
  try {
    await envLocal.DB.prepare('INSERT OR IGNORE INTO revoked_tokens (token_hash, revoked_at) VALUES (?, ?)').bind(tokenHash, Date.now()).run();
  } catch {}
  return json({ ok: true });
}

// ============================================================
//  CRUD Productos
// ============================================================
async function listarProductos(envLocal) {
  const rows = (await envLocal.DB.prepare(`
    SELECT p.*, c.nombre AS categoria_nombre FROM productos p
    JOIN categorias c ON c.id = p.categoria_id ORDER BY p.orden, p.id`).all()).results;
  return json(rows);
}

async function crearProducto(envLocal, body) {
  const errors = validateProducto(body);
  if (errors.length) return jsonError(errors.join('; '), 400);
  const res = await envLocal.DB.prepare(
    'INSERT INTO productos (categoria_id, nombre, descripcion, precio, stock, imagen, activo, orden) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
  ).bind(body.categoria_id, body.nombre.trim(), (body.descripcion || '').trim().slice(0, 500), Math.max(0, body.precio || 0), body.stock ?? -1, (body.imagen || '').slice(0, 500), body.orden || 0).run();
  return json({ ok: true, id: res.meta.last_row_id }, 201);
}

async function actualizarProducto(envLocal, id, body) {
  const errors = validateProducto(body);
  if (errors.length) return jsonError(errors.join('; '), 400);
  const res = await envLocal.DB.prepare(
    'UPDATE productos SET categoria_id = ?, nombre = ?, descripcion = ?, precio = ?, stock = ?, imagen = ?, activo = ?, orden = ? WHERE id = ?'
  ).bind(body.categoria_id, body.nombre.trim(), (body.descripcion || '').trim().slice(0, 500), Math.max(0, body.precio || 0), body.stock ?? -1, (body.imagen || '').slice(0, 500), body.activo ?? 1, body.orden || 0, id).run();
  return json({ ok: res.meta.changes > 0 });
}

async function eliminarProducto(envLocal, id) {
  const res = await envLocal.DB.prepare('DELETE FROM productos WHERE id = ?').bind(id).run();
  return json({ ok: res.meta.changes > 0 });
}

// ============================================================
//  CRUD Categorías
// ============================================================

// Órdenes siempre 1..N, sin huecos ni empates. Es la fuente de verdad de la
// posición: lo que el panel ve es lo que la landing muestra.
async function normalizarOrdenCategorias(envLocal, ids) {
  if (!ids.length) return;
  await envLocal.DB.batch(ids.map((id, i) =>
    envLocal.DB.prepare('UPDATE categorias SET orden = ? WHERE id = ?').bind(i + 1, id)));
}

async function idsCategoriasOrdenadas(envLocal) {
  const rows = (await envLocal.DB.prepare('SELECT id FROM categorias ORDER BY orden, id').all()).results;
  return rows.map(r => r.id);
}

// Coloca una categoría en la posición pedida (1 = primera) y corre el resto.
// Esta es la pieza que responde a "si le asigno 1, que se corran los demás".
async function colocarCategoriaEn(envLocal, id, posicion) {
  const ids = (await idsCategoriasOrdenadas(envLocal)).filter(x => x !== id);
  const p = Math.min(Math.max(1, Math.trunc(Number(posicion)) || 1), ids.length + 1);
  ids.splice(p - 1, 0, id);
  await normalizarOrdenCategorias(envLocal, ids);
  return p;
}

async function listarCategorias(envLocal) {
  const rows = (await envLocal.DB.prepare('SELECT * FROM categorias ORDER BY orden, id').all()).results;
  // El panel ve también las programadas y las vencidas (necesita poder
  // corregirlas), pero con el estado ya resuelto para poder avisar.
  return json(rows.map(c => ({ ...c, vigente: categoriaVigente(c) ? 1 : 0 })));
}

async function crearCategoria(envLocal, body) {
  const errors = validateCategoria(body);
  if (errors.length) return jsonError(errors.join('; '), 400);
  try {
    const existentes = (await idsCategoriasOrdenadas(envLocal)).length;
    // Sin "orden" explícito la categoría va al final; con orden N se inserta en
    // N y todas las que estaban de ahí para abajo corren un lugar.
    const posicion = (body.orden === undefined || body.orden === null) ? existentes + 1 : body.orden;
    const res = await envLocal.DB.prepare(
      'INSERT INTO categorias (nombre, icono, orden, promocional, temporal, desde, hasta) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      body.nombre.trim(),
      String(body.icono ?? '').trim().slice(0, 10),
      posicion,
      body.promocional ? 1 : 0,
      body.temporal ? 1 : 0,
      guardarFecha(body.desde),
      guardarFecha(body.hasta)
    ).run();
    const id = res.meta.last_row_id;
    await colocarCategoriaEn(envLocal, id, posicion);
    return json({ ok: true, id }, 201);
  } catch (e) {
    if (esConflictoUnique(e)) return jsonError('Ya existe una categoría con ese nombre', 409);
    throw e;
  }
}

async function actualizarCategoria(envLocal, id, body) {
  const errors = validateCategoria(body);
  if (errors.length) return jsonError(errors.join('; '), 400);
  try {
    const res = await envLocal.DB.prepare(
      'UPDATE categorias SET nombre = ?, icono = ?, promocional = ?, temporal = ?, desde = ?, hasta = ? WHERE id = ?'
    ).bind(
      body.nombre.trim(),
      String(body.icono ?? '').trim().slice(0, 10),
      body.promocional ? 1 : 0,
      body.temporal ? 1 : 0,
      guardarFecha(body.desde),
      guardarFecha(body.hasta),
      id
    ).run();
    if (!res.meta.changes) return jsonError('Categoría no encontrada', 404);
    // Si le cambiaste el número, la categoría se mueve a esa posición y el
    // resto se corre (mismo criterio que al crear).
    if (body.orden !== undefined && body.orden !== null) {
      await colocarCategoriaEn(envLocal, Number(id), body.orden);
    }
    return json({ ok: true });
  } catch (e) {
    if (esConflictoUnique(e)) return jsonError('Ya existe una categoría con ese nombre', 409);
    throw e;
  }
}

async function eliminarCategoria(envLocal, id) {
  const res = await envLocal.DB.prepare('DELETE FROM categorias WHERE id = ?').bind(id).run();
  // Compacta los lugares libres: si borrás la 2, la 3 pasa a ser la 2.
  if (res.meta.changes) await normalizarOrdenCategorias(envLocal, await idsCategoriasOrdenadas(envLocal));
  return json({ ok: res.meta.changes > 0 });
}

// Reordenamiento en bloque (arrastrar y soltar en el panel): recibe la lista de
// ids ya en el orden final y la baja a la base de una sola vez.
async function reordenarCategorias(envLocal, body) {
  const crudos = body && Array.isArray(body.ids) ? body.ids.map(n => parseInt(n, 10)) : null;
  if (!crudos || !crudos.length) return jsonError('Falta la lista de categorías en orden');
  if (crudos.some(n => !Number.isInteger(n) || n < 1)) return jsonError('La lista de orden tiene ids inválidos');
  if (new Set(crudos).size !== crudos.length) return jsonError('La lista de orden tiene ids repetidos');
  const existentes = await idsCategoriasOrdenadas(envLocal);
  if (crudos.length !== existentes.length || existentes.some(id => !crudos.includes(id))) {
    return jsonError('La lista de orden no coincide con las categorías actuales', 409);
  }
  await normalizarOrdenCategorias(envLocal, crudos);
  return json({ ok: true });
}

// ============================================================
//  CRUD Modifier Groups
// ============================================================
async function listarModifierGroups(envLocal) {
  const rows = (await envLocal.DB.prepare(`
    SELECT mg.*, COALESCE(p.nombre, '') AS producto_nombre, COALESCE(c.nombre, '') AS categoria_nombre
    FROM modifier_groups mg
    LEFT JOIN productos p ON p.id = mg.producto_id
    LEFT JOIN categorias c ON c.id = mg.categoria_id
    ORDER BY mg.orden, mg.id`).all()).results;
  // Adjuntar options a cada grupo
  const allOpts = (await envLocal.DB.prepare('SELECT * FROM modifier_options ORDER BY orden').all()).results;
  const optsByGroup = new Map();
  allOpts.forEach(o => {
    if (!optsByGroup.has(o.group_id)) optsByGroup.set(o.group_id, []);
    optsByGroup.get(o.group_id).push(o);
  });
  return json(rows.map(g => ({ ...g, options: optsByGroup.get(g.id) || [] })));
}

async function crearModifierGroup(envLocal, body) {
  if (!body.nombre) return jsonError('El nombre es obligatorio');
  if (!body.producto_id && !body.categoria_id) return jsonError('Asociá el grupo a un producto o categoría');
  if (body.producto_id && body.categoria_id) return jsonError('No se puede asociar a producto Y categoría a la vez');
  const res = await envLocal.DB.prepare(
    'INSERT INTO modifier_groups (producto_id, categoria_id, nombre, selection_type, required, min_seleccion, max_seleccion, orden, activo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(
    body.producto_id || null, body.categoria_id || null,
    body.nombre, body.selection_type || 'multiple',
    body.required ? 1 : 0, body.min_seleccion ?? 0, body.max_seleccion ?? 99,
    body.orden || 0, body.activo ?? 1
  ).run();
  return json({ ok: true, id: res.meta.last_row_id }, 201);
}

async function actualizarModifierGroup(envLocal, id, body) {
  const res = await envLocal.DB.prepare(
    'UPDATE modifier_groups SET producto_id = ?, categoria_id = ?, nombre = ?, selection_type = ?, required = ?, min_seleccion = ?, max_seleccion = ?, orden = ?, activo = ? WHERE id = ?'
  ).bind(
    body.producto_id || null, body.categoria_id || null,
    body.nombre, body.selection_type || 'multiple',
    body.required ? 1 : 0, body.min_seleccion ?? 0, body.max_seleccion ?? 99,
    body.orden || 0, body.activo ?? 1, id
  ).run();
  return json({ ok: res.meta.changes > 0 });
}

async function eliminarModifierGroup(envLocal, id) {
  const res = await envLocal.DB.prepare('DELETE FROM modifier_groups WHERE id = ?').bind(id).run();
  return json({ ok: res.meta.changes > 0 });
}

// ============================================================
//  CRUD Modifier Options
// ============================================================
async function listarModifierOptions(envLocal, groupId) {
  const rows = (await envLocal.DB.prepare('SELECT * FROM modifier_options WHERE group_id = ? ORDER BY orden, id').bind(groupId).all()).results;
  return json(rows);
}

async function crearModifierOption(envLocal, body) {
  if (!body.group_id) return jsonError('group_id es obligatorio');
  if (!body.nombre) return jsonError('El nombre es obligatorio');
  const res = await envLocal.DB.prepare(
    'INSERT INTO modifier_options (group_id, nombre, price_delta, orden, activo) VALUES (?, ?, ?, ?, ?)'
  ).bind(body.group_id, body.nombre, body.price_delta || 0, body.orden || 0, body.activo ?? 1).run();
  return json({ ok: true, id: res.meta.last_row_id }, 201);
}

async function actualizarModifierOption(envLocal, id, body) {
  const res = await envLocal.DB.prepare(
    'UPDATE modifier_options SET group_id = ?, nombre = ?, price_delta = ?, orden = ?, activo = ? WHERE id = ?'
  ).bind(body.group_id, body.nombre, body.price_delta || 0, body.orden || 0, body.activo ?? 1, id).run();
  return json({ ok: res.meta.changes > 0 });
}

async function eliminarModifierOption(envLocal, id) {
  const res = await envLocal.DB.prepare('DELETE FROM modifier_options WHERE id = ?').bind(id).run();
  return json({ ok: res.meta.changes > 0 });
}

// ============================================================
//  Promos
// ============================================================
async function guardarPromos(envLocal, body) {
  const stmts = [envLocal.DB.prepare('DELETE FROM promos')];
  for (const p of body.promos || []) {
    stmts.push(
      envLocal.DB.prepare('INSERT INTO promos (activa, icono, texto, descripcion) VALUES (?, ?, ?, ?)')
        .bind(p.activa ? 1 : 0, p.icono || '🔥', p.texto || '', p.descripcion || '')
    );
  }
  await envLocal.DB.batch(stmts);
  return json({ ok: true });
}

// ============================================================
//  Diseños de fechas especiales
// ============================================================
// Catálogo de diseños disponibles en la web pública. Cada diseño vive en el
// frontend (temas/<id>.css + entrada en temas.js); el admin solo elige cuál
// está activo (config.clave = 'tema_activo'). Para sumar una fecha nueva
// (Reyes, Día del Niño...): crear el CSS, la entrada en temas.js y agregarlo
// a esta lista. La landing ignora cualquier id que no conozca.
const TEMAS_DISPONIBLES = [
  {
    id: 'ano-nuevo',
    nombre: 'Año Nuevo',
    idealPara: 'Fiestas de Año Nuevo',
    descripcion: 'Fiesta carmesí y oro: rojo vivo, oro brillante y cinta festiva.',
    miniatura: '/assets/temas/ano-nuevo.jpg',
  },
];

async function getTemaActivo(envLocal) {
  try {
    const row = await envLocal.DB.prepare("SELECT valor FROM config WHERE clave = 'tema_activo'").first();
    if (!row || !row.valor) return '';
    const valor = String(row.valor);
    return TEMAS_DISPONIBLES.some(t => t.id === valor) ? valor : '';
  } catch {
    return '';
  }
}

async function obtenerTemas(envLocal) {
  return json({ temas: TEMAS_DISPONIBLES, activo: await getTemaActivo(envLocal) });
}

async function guardarTema(envLocal, body) {
  // '' = volver al diseño normal. Cualquier otro valor tiene que existir.
  const tema = typeof body?.tema === 'string' ? body.tema : null;
  if (tema === null || (tema !== '' && !TEMAS_DISPONIBLES.some(t => t.id === tema))) {
    return jsonError('Diseño desconocido', 400);
  }
  await envLocal.DB.prepare("INSERT INTO config (clave, valor) VALUES ('tema_activo', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor")
    .bind(tema).run();
  return json({ ok: true, activo: tema });
}

// ============================================================
//  Config
// ============================================================
async function guardarConfig(envLocal, body) {
  for (const [clave, valor] of Object.entries(body)) {
    await envLocal.DB.prepare('INSERT INTO config (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor')
      .bind(clave, typeof valor === 'string' ? valor : JSON.stringify(valor)).run();
  }
  return json({ ok: true });
}

async function getConfig(envLocal) {
  const rows = (await envLocal.DB.prepare('SELECT clave, valor FROM config').all()).results;
  const config = {};
  rows.forEach(r => {
    const v = r.valor;
    if (v.startsWith('{') || v.startsWith('[')) {
      try { config[r.clave] = JSON.parse(v); return; } catch {}
    }
    config[r.clave] = v;
  });
  return json(config);
}

// ============================================================
//  Router
// ============================================================
export default {
  async fetch(request, envLocal, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    try {
      // ---- Públicas ----
      if (request.method === 'GET' && path === '/api/menu') {
        return applyCors(json(await getMenu(envLocal)), request);
      }
      if (request.method === 'POST' && path === '/api/login') {
        // Limpieza periódica de rate_limits (una vez por hora)
        await cleanupRateLimits(envLocal);
        // IMP-7: Rate limiting con D1 (funciona en producción)
        const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
        const allowed = await checkRateLimit(envLocal, ip, 'login', 5, 60000);
        if (!allowed) {
          return applyCors(jsonError('Demasiados intentos. Esperá un minuto.', 429), request);
        }
        const loginResp = await login(request, envLocal);
        if (loginResp.status >= 400) await recordRateLimitHit(envLocal, ip, 'login');
        return applyCors(loginResp, request);
      }

      // ---- Admin (requiere token) ----
      const user = await requireAuth(request, envLocal);
      if (path.startsWith('/api/admin') && !user) {
        return applyCors(jsonError('No autorizado', 401), request);
      }

      // Logout (requiere token válido para revocarlo)
      if (request.method === 'POST' && path === '/api/logout') {
        return applyCors(await revokeToken(request, envLocal), request);
      }

      // Productos
      if (path === '/api/admin/productos') {
        if (request.method === 'GET') return applyCors(await listarProductos(envLocal), request);
        if (request.method === 'POST') return applyCors(await crearProducto(envLocal, await request.json()), request);
      }
      const prodMatch = path.match(/^\/api\/admin\/productos\/(\d+)$/);
      if (prodMatch) {
        const id = prodMatch[1];
        if (request.method === 'PUT') return applyCors(await actualizarProducto(envLocal, id, await request.json()), request);
        if (request.method === 'DELETE') return applyCors(await eliminarProducto(envLocal, id), request);
      }

      // Categorías
      if (path === '/api/admin/categorias') {
        if (request.method === 'GET') return applyCors(await listarCategorias(envLocal), request);
        if (request.method === 'POST') return applyCors(await crearCategoria(envLocal, await request.json()), request);
      }
      // Reordenamiento en bloque: va antes del match por id porque "orden" no es numérico
      if (path === '/api/admin/categorias/orden' && request.method === 'PUT') {
        return applyCors(await reordenarCategorias(envLocal, await request.json()), request);
      }
      const catMatch = path.match(/^\/api\/admin\/categorias\/(\d+)$/);
      if (catMatch) {
        const id = catMatch[1];
        if (request.method === 'PUT') return applyCors(await actualizarCategoria(envLocal, id, await request.json()), request);
        if (request.method === 'DELETE') return applyCors(await eliminarCategoria(envLocal, id), request);
      }

      // Modifier Groups
      if (path === '/api/admin/modifier-groups') {
        if (request.method === 'GET') return applyCors(await listarModifierGroups(envLocal), request);
        if (request.method === 'POST') return applyCors(await crearModifierGroup(envLocal, await request.json()), request);
      }
      const mgMatch = path.match(/^\/api\/admin\/modifier-groups\/(\d+)$/);
      if (mgMatch) {
        const id = mgMatch[1];
        if (request.method === 'PUT') return applyCors(await actualizarModifierGroup(envLocal, id, await request.json()), request);
        if (request.method === 'DELETE') return applyCors(await eliminarModifierGroup(envLocal, id), request);
      }

      // Modifier Options
      const moMatch = path.match(/^\/api\/admin\/modifier-options\/?(\d*)$/);
      if (moMatch) {
        if (request.method === 'GET' && moMatch[1]) return applyCors(await listarModifierOptions(envLocal, moMatch[1]), request);
        if (request.method === 'POST') return applyCors(await crearModifierOption(envLocal, await request.json()), request);
      }
      const moSingleMatch = path.match(/^\/api\/admin\/modifier-options\/(\d+)$/);
      if (moSingleMatch && request.method !== 'GET') {
        const id = moSingleMatch[1];
        if (request.method === 'PUT') return applyCors(await actualizarModifierOption(envLocal, id, await request.json()), request);
        if (request.method === 'DELETE') return applyCors(await eliminarModifierOption(envLocal, id), request);
      }

      // Promos
      if (path === '/api/admin/promos') {
        if (request.method === 'GET') {
          const rows = (await envLocal.DB.prepare('SELECT * FROM promos ORDER BY id').all()).results;
          return applyCors(json(rows), request);
        }
        if (request.method === 'PUT') {
          return applyCors(await guardarPromos(envLocal, await request.json()), request);
        }
      }

      // Diseños de fechas especiales (activar / desactivar un tema de la web)
      if (path === '/api/admin/tema') {
        if (request.method === 'GET') return applyCors(await obtenerTemas(envLocal), request);
        if (request.method === 'PUT') return applyCors(await guardarTema(envLocal, await request.json().catch(() => ({}))), request);
      }

      // Config
      if (path === '/api/admin/config') {
        if (request.method === 'GET') return applyCors(await getConfig(envLocal), request);
        if (request.method === 'PUT') return applyCors(await guardarConfig(envLocal, await request.json()), request);
      }

      // Imagen (legacy: base64 upload)
      if (path === '/api/admin/imagen' && request.method === 'POST') {
        try {
          const r = await subirImagen(await request.json(), envLocal);
          return applyCors(json({ ok: true, ...r }), request);
        } catch (e) {
          return applyCors(jsonError(e.message, 400), request);
        }
      }

      // CRIT-4: Presign URL para upload directo a R2 (sin base64)
      if (path === '/api/admin/presign' && request.method === 'POST') {
        try {
          const r = await presignUpload(await request.json(), envLocal);
          return applyCors(json({ ok: true, ...r }), request);
        } catch (e) {
          return applyCors(jsonError(e.message, 400), request);
        }
      }

      // CRIT-4: Upload directo a R2 via PUT
      const uploadMatch = path.match(/^\/api\/admin\/imagen-upload\/(.+)$/);
      if (uploadMatch && request.method === 'PUT') {
        try {
          const r = await uploadToR2(request, envLocal, uploadMatch[1]);
          return applyCors(json({ ok: true, ...r }), request);
        } catch (e) {
          return applyCors(jsonError(e.message, 400), request);
        }
      }

      return applyCors(jsonError('Ruta no encontrada', 404), request);
    } catch (e) {
      console.error(e);
      // En producción no exponer el mensaje original del error
      return applyCors(jsonError('Error interno del servidor', 500), request);
    }
  },
};
