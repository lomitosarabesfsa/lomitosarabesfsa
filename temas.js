// ============================================================
//  DISEÑOS DE FECHAS ESPECIALES — Lomitos Árabes FSA
//  Catálogo de temas visuales de la web pública. El panel admin
//  activa uno (config.tema_activo) y app.js llama aplicarTema(id).
//
//  Para sumar una fecha nueva (Reyes, Día del Niño...):
//    1. Crear temas/<id>.css con los colores y el hero especial.
//    2. Agregar la entrada acá con sus textos.
//    3. Sumar el diseño a TEMAS_DISPONIBLES en admin/worker/src/index.js.
// ============================================================
(function () {
    var TEMAS = {
        'ano-nuevo': {
            nombre: 'Año Nuevo',
            css: './temas/ano-nuevo.css?v=1',
            ribbon: '✦ Feliz Año Nuevo · Brindá con el sabor de siempre · Pedidos por WhatsApp al 370 421-8188 ✦',
            kicker: '✨ Especial de Año Nuevo ✨',
            titulo: 'UNA NOCHE DORADA, SABOR DE SIEMPRE',
            footer: ' · Edición Año Nuevo',
            themeColor: '#1A060B'
        }
    };

    // Último tema aplicado en este navegador. Sirve solo para pintar sin
    // parpadeo al recargar: la verdad la manda la API (/api/menu).
    var CLAVE = 'lomitos-tema';
    var actual = null;
    var base = null; // valores originales del DOM, para poder volver al diseño normal

    function caracteristicasBase() {
        var meta = document.querySelector('meta[name="theme-color"]');
        var footerP = document.querySelector('.footer-bottom p');
        return {
            weightBadge: document.querySelector('.hero .weight-badge'),
            h1span: document.querySelector('.hero h1 span'),
            footerP: footerP,
            themeColor: meta ? meta.getAttribute('content') : null
        };
    }

    function quitarTema() {
        if (!base) return;
        var ribbon = document.querySelector('.ny-ribbon');
        if (ribbon) ribbon.remove();
        var kicker = document.querySelector('.ny-kicker');
        if (kicker) kicker.remove();
        var css = document.getElementById('tema-css');
        if (css) css.remove();
        if (base.weightBadge) base.weightBadge.style.display = '';
        if (base.h1span) base.h1span.textContent = base.h1spanTexto;
        var marca = document.getElementById('tema-footer');
        if (marca) marca.textContent = '';
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta && base.themeColor) meta.setAttribute('content', base.themeColor);
    }

    function ponerTema(id) {
        var t = TEMAS[id];
        if (!t) return;

        var link = document.createElement('link');
        link.rel = 'stylesheet';
        link.id = 'tema-css';
        link.href = t.css;
        document.head.appendChild(link);

        var hero = document.querySelector('.hero');
        if (hero) {
            // Cinta festiva arriba del hero
            var ribbon = document.createElement('div');
            ribbon.className = 'ny-ribbon';
            ribbon.setAttribute('role', 'note');
            ribbon.textContent = t.ribbon;
            hero.parentNode.insertBefore(ribbon, hero);

            // Chapa festiva en lugar del cartel de peso
            var kicker = document.createElement('div');
            kicker.className = 'ny-kicker';
            kicker.textContent = t.kicker;
            hero.insertBefore(kicker, hero.firstChild);

            if (base.weightBadge) base.weightBadge.style.display = 'none';
        }
        if (base.h1span) base.h1span.textContent = t.titulo;

        if (base.footerP) {
            var marca = document.getElementById('tema-footer');
            if (!marca) {
                marca = document.createElement('span');
                marca.id = 'tema-footer';
                base.footerP.appendChild(marca);
            }
            marca.textContent = t.footer;
        }

        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta && t.themeColor) meta.setAttribute('content', t.themeColor);
    }

    // id = '' → diseño normal. Un id desconocido también vuelve al normal.
    function aplicarTema(id) {
        id = TEMAS[id] ? id : '';
        if (!base) {
            base = caracteristicasBase();
            if (base.h1span) base.h1spanTexto = base.h1span.textContent;
        }
        if (id === actual) return;
        if (actual !== null) quitarTema();
        if (id) ponerTema(id);
        actual = id;
        try {
            if (id) localStorage.setItem(CLAVE, id);
            else localStorage.removeItem(CLAVE);
        } catch (e) { /* localStorage bloqueado */ }
    }

    window.TEMAS = TEMAS;
    window.aplicarTema = aplicarTema;

    // Antes de pintar: aplicar el último tema recordado para evitar el salto
    // de colores. app.js lo corrige apenas responde la API.
    try {
        var recordado = localStorage.getItem(CLAVE);
        if (recordado && TEMAS[recordado]) aplicarTema(recordado);
    } catch (e) { /* localStorage bloqueado */ }
})();
