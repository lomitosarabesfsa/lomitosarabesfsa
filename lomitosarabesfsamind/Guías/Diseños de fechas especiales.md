# Diseños de fechas especiales

Los **diseños de fechas especiales** son temas visuales que se pueden activar desde el panel admin
para una fecha puntual (Año Nuevo, Reyes Magos, Día del Niño…). Mientras hay un diseño activo, la
web pública cambia su paleta, su cinta, su hero y el pie de página. La lógica (carta, carrito,
horarios, WhatsApp) es siempre la misma.

- Se activa **un solo diseño a la vez**. Si no hay ninguno activo, la web usa el diseño normal.
- El cambio se ve al recargar la web pública (la API no se cachea).
- No requiere migración de base de datos: se guarda en la tabla `config`, clave `tema_activo`
  (`''` = diseño normal).

---

## Cómo se usa (panel admin)

1. Entrar al panel (`https://lomitosarabesfsa.pages.dev/panel/`).
2. Abrir la pestaña **🎉 Diseños**.
3. En la tarjeta del diseño deseado, tocar **Activar** y confirmar.
4. Para volver al diseño de siempre: **Desactivar** o **Quitar diseño**.

La tarjeta del diseño activo se marca con el badge `ACTIVO` y borde naranja.

---

## Diseños disponibles

| id | Nombre | Ideal para | Estado |
|----|--------|-----------|--------|
| `ano-nuevo` | Año Nuevo — "Fiesta carmesí y oro" | Fiestas de Año Nuevo | Disponible |

### Año Nuevo — "Fiesta carmesí y oro" (Opción 1)

- Paleta: rojo vivo (`#E11D2E`) + oro brillante (`#FFC533`) + fondo vino (`#1A060B`).
- Hero con imagen propia (`assets/hero-ano-nuevo.jpg`), destellos, chapa "✨ Especial de Año Nuevo ✨".
- Cinta arriba del hero: "Feliz Año Nuevo · Brindá con el sabor de siempre · Pedidos por WhatsApp…".
- Títulos, chips, precios y botones con degradados naranja → oro → rojo.
- Pie de página: "Edición Año Nuevo".

> La versión anterior de este diseño (dorado apagado) quedó reemplazada por la Opción 1 que
> eligió la dueña. El preview de diseño sigue en `https://ano-nuevo.lomitosarabesfsa.pages.dev`
> (no es producción).

---

## Cómo agregar un diseño nuevo (Reyes Magos, Día del Niño…)

1. **CSS del tema**: crear `temas/<id>.css` en la raíz del repo. Se carga *después* de
   `styles.css`, así que alcanza con sobrescribir variables y componentes (mirar
   `temas/ano-nuevo.css` como plantilla).
   - Si el CSS usa imágenes, referenciarlas con ruta relativa al CSS (`../assets/...`).
2. **Catálogo en la landing**: agregar una entrada al objeto `TEMAS` de `temas.js`:
   ```js
   '<id>': {
       nombre: 'Reyes Magos',
       css: './temas/<id>.css?v=1',
       ribbon: 'Texto de la cinta',
       kicker: 'Texto de la chapa del hero',
       titulo: 'TÍTULO DEL HERO (reemplaza al subtítulo)',
       footer: ' · Edición Reyes',
       themeColor: '#000000'
   }
   ```
   `aplicarTema(id)` inserta la cinta y la chapa, cambia el subtítulo del hero y el pie, y carga
   el CSS. Con `''` (o un id desconocido) restaura todo.
3. **Catálogo en el Worker**: sumar el diseño a `TEMAS_DISPONIBLES` en
   `admin/worker/src/index.js` (id, nombre, idealPara, descripción y miniatura en
   `assets/temas/<id>.jpg`). Sin esto el panel no lo muestra y la API rechaza activarlo.
4. **Miniatura** (opcional): captura del hero (≈640×410, JPG) en `assets/temas/<id>.jpg`.
5. Subir la versión de `temas.js?v=` en `index.html` y en `sw.js` (junto con `CACHE_NAME`) si
   cambió el catálogo, y deployar Worker + Pages.

### Qué se guarda en la base

| Tabla | Clave | Valor | Notas |
|-------|-------|-------|-------|
| `config` | `tema_activo` | `''` o id del diseño (ej. `ano-nuevo`) | Lo escribe `PUT /api/admin/tema` |

La API pública `/api/menu` devuelve `config.tema_activo`; la landing lo aplica en
`procesarMenuJSON()`. Además `temas.js` recuerda el último tema en `localStorage`
(`lomitos-tema`) para pintar sin parpadeo; la API siempre manda.

---

## Referencias

- [[Panel Admin]]
- [[Landing page]]
- [[API Reference]]
- [[Estructura de archivos]]
