/// <reference path="./kino.d.ts" />

/**
 * HispaJAV for Kino v1.0.0
 * JAV subtitulado al español — https://hispajav.com/
 *
 * - WordPress (Blocksy): listados por entry-title + wp-post-image
 * - Embeds: iframe → /jinguji/?BASE64  (base64 de host/path sin https://)
 * - Servidores habituales: VOE, Filemoon/Byse (y UPN en algunos)
 * - Resolve: kino-resolver primero (rápido); fallback local / browser.capture
 * - CF: kino.fetch + reintento suave; el sitio exige browser en algunos edges
 *
 * Solo +18.
 */

const HOST = "https://hispajav.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const MAX_FILA = 60;
const MAX_BUSQUEDA = 100;
const MAX_VER_MAS = 100;

// ---------------- util ----------------

function log(...args) {
  try {
    kino.log(...args);
  } catch (_) {}
}

function cfg(key, fallback) {
  try {
    const v = kino.config.get(key);
    return v != null && v !== "" ? v : fallback;
  } catch (_) {
    return fallback;
  }
}

function esKinoError(e) {
  return !!e && typeof e.name === "string" && e.name.indexOf("KinoError_") === 0;
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, function (_, n) {
      return String.fromCharCode(parseInt(n, 10));
    })
    .replace(/\s+/g, " ")
    .trim();
}

function stripTags(s) {
  return String(s || "").replace(/<[^>]+>/g, "");
}

function quitarEspacios(t) {
  return String(t == null ? "" : t).replace(/\s+/g, " ").trim();
}

function recortar(t, n) {
  t = quitarEspacios(t);
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function hostDe(url) {
  const m = String(url || "").match(/^https?:\/\/([^\/?#]+)/i);
  return m ? m[1].toLowerCase() : "";
}

function originDe(url) {
  const m = String(url || "").match(/^(https?:\/\/[^\/?#]+)/i);
  return m ? m[1] + "/" : HOST + "/";
}

function absUrl(u) {
  if (!u) return "";
  u = String(u).replace(/&amp;/g, "&").trim();
  if (u.indexOf("//") === 0) return "https:" + u;
  if (/^https?:\/\//i.test(u)) return u;
  if (u.charAt(0) === "/") return HOST + u;
  return HOST + "/" + u;
}

function headers(extra) {
  const h = {
    "User-Agent": UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
    Referer: HOST + "/",
  };
  if (extra) for (const k in extra) h[k] = extra[k];
  return h;
}

// ---------------- red ----------------

async function bajarTexto(url, opts) {
  opts = opts || {};
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 14000;
  const r = await kino.fetch(url, {
    headers: headers(opts.headers),
    timeoutMs: timeoutMs,
  });
  if (r.status === 429) {
    throw kino.error("rate_limited", "hispajav limitando peticiones");
  }
  if (!r.ok) {
    throw kino.error(
      r.status === 404 ? "not_found" : "unavailable",
      "HTTP " + r.status + " " + url
    );
  }
  let text = "";
  try {
    text = r.text();
  } catch (_) {
    text = "";
  }
  // CF interstitial
  if (
    text &&
    (text.indexOf("cf-browser-verification") >= 0 ||
      text.indexOf("Just a moment") >= 0 ||
      text.indexOf("Espere mientras se verifica") >= 0 ||
      text.indexOf("Please wait while your request") >= 0)
  ) {
    if (opts.allowBrowser !== false && kino.browser && kino.browser.fetch) {
      try {
        const br = await kino.browser.fetch(url, {
          headers: headers(opts.headers),
          timeoutMs: Math.max(timeoutMs, 20000),
        });
        if (br && br.ok) {
          try {
            return br.text();
          } catch (_) {}
        }
      } catch (e) {
        log("browser.fetch fail", String(e && e.message ? e.message : e));
      }
    }
    throw kino.error("unavailable", "cloudflare challenge", {
      userMessage:
        "HispaJAV bloqueó la petición (Cloudflare). Reintenta en unos segundos.",
    });
  }
  return text || "";
}

async function bajarTextoSuave(url, opts) {
  try {
    return await bajarTexto(url, opts);
  } catch (e) {
    if (esKinoError(e) && e.name.indexOf("KinoError_rate_limited") === 0) throw e;
    return "";
  }
}

// ---------------- caché streams ----------------

function streamCacheEnabled() {
  return cfg("streamCache", true) !== false && cfg("streamCache", true) !== "false";
}

function streamCacheTtlSec() {
  const m = parseInt(String(cfg("streamCacheTtl", "30")), 10);
  if (!m || m < 1) return 30 * 60;
  return m * 60;
}

function streamCacheKey(slug, idx) {
  return "hj:stream:" + slug + ":" + (idx == null ? "auto" : String(idx));
}

function readStreamCache(key) {
  try {
    if (!kino.storage || !kino.storage.get) return null;
    const raw = kino.storage.get(key);
    if (!raw) return null;
    const o = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!o || !o.url || !o.exp) return null;
    if (Date.now() > o.exp) {
      try {
        kino.storage.remove(key);
      } catch (_) {}
      return null;
    }
    return o;
  } catch (_) {
    return null;
  }
}

function writeStreamCache(key, stream, ttlSec) {
  try {
    if (!kino.storage || !kino.storage.set) return;
    const o = {
      url: stream.url,
      mime: stream.mime,
      headers: stream.headers || {},
      label: stream.label,
      exp: Date.now() + (ttlSec || streamCacheTtlSec()) * 1000,
    };
    kino.storage.set(key, JSON.stringify(o));
  } catch (_) {}
}

function streamFromCache(hit) {
  if (!hit || !hit.url) return null;
  return {
    url: hit.url,
    mime: hit.mime || (/\.m3u8/i.test(hit.url) ? "application/x-mpegURL" : "video/mp4"),
    headers: hit.headers || { "User-Agent": UA },
    label: hit.label,
  };
}

// ---------------- parse listados ----------------

function esPostContenido(slug, title) {
  const s = String(slug || "").toLowerCase();
  const t = String(title || "").toLowerCase();
  // excluir páginas estáticas / artículos de blog sin código JAV
  if (
    /^(acerca-de|contribuciones|comisiones|que-es-ltx|contacto|privacy|aviso)/.test(
      s
    )
  )
    return false;
  if (/que-es-ltx|contribuciones|comisiones|acerca-de/.test(s)) return false;
  // preferir códigos tipo XXX-123 o LTX / sub-espanol
  if (/[a-z]{2,6}-\d{2,4}/i.test(s) || /sub-espanol|ltx|sin-censura/.test(s))
    return true;
  if (/[a-z]{2,6}-\d{2,4}/i.test(t)) return true;
  // clips cortos en /categorias/videos/
  if (s.length > 8 && !/page\/\d+/.test(s)) return true;
  return false;
}

function limpiarPoster(url) {
  if (!url) return undefined;
  url = absUrl(url.replace(/&amp;/g, "&"));
  // quitar size query de wp.com si molesta
  url = url.replace(/\?fit=\d+%2C\d+&ssl=1/, "?ssl=1");
  url = url.replace(/[?&]w=\d+/, "");
  return url;
}

function parseListing(html) {
  const items = [];
  const seen = {};
  if (!html) return items;

  function push(slug, title, poster) {
    slug = String(slug || "")
      .replace(/^\/+|\/+$/g, "")
      .split("?")[0];
    if (!slug || seen[slug]) return;
    if (!esPostContenido(slug, title)) return;
    seen[slug] = 1;
    let t = decodeEntities(stripTags(title || ""));
    if (!t || t.length < 2) t = slug.replace(/-/g, " ");
    t = recortar(t, 180);
    items.push({
      id: slug,
      ref: slug,
      title: t,
      kind: "movie",
      poster: limpiarPoster(poster),
      adult: true,
    });
  }

  // 1) entry-title + link
  const titleRe =
    /class="entry-title"[^>]*>\s*<a\s+href="(?:https?:\/\/(?:www\.)?hispajav\.com)?\/([^"\/?#]+)\/?"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = titleRe.exec(html)) !== null) {
    const slug = m[1];
    const title = m[2];
    const around = html.slice(Math.max(0, m.index - 1200), m.index + 400);
    let poster;
    const imgM =
      around.match(
        /(?:data-src|src)="(https?:\/\/(?:i0\.wp\.com\/)?hispajav\.com\/wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i
      ) ||
      around.match(
        /(?:data-src|src)="(https?:\/\/i0\.wp\.com\/[^"]+hispajav[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i
      );
    if (imgM) poster = imgM[1];
    push(slug, title, poster);
  }

  // 2) media container links (por si el título no matchea)
  const mediaRe =
    /class="ct-media-container[^"]*"[^>]*href="(?:https?:\/\/(?:www\.)?hispajav\.com)?\/([^"\/?#]+)\/?"[^>]*(?:aria-label="([^"]*)")?/gi;
  while ((m = mediaRe.exec(html)) !== null) {
    const slug = m[1];
    if (seen[slug]) continue;
    const around = html.slice(m.index, m.index + 900);
    let poster;
    const imgM = around.match(
      /(?:data-src|src)="(https?:\/\/[^"]+wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i
    );
    if (imgM) poster = imgM[1];
    push(slug, m[2] || slug, poster);
  }

  // 3) fallback: cualquier enlace a post con código
  if (items.length === 0) {
    const anyRe =
      /href="(?:https?:\/\/(?:www\.)?hispajav\.com)?\/([a-z0-9][a-z0-9-]{6,})\/?"/gi;
    while ((m = anyRe.exec(html)) !== null) {
      push(m[1], m[1], null);
    }
  }

  return items;
}

function pageUrl(path, page) {
  path = path || "/";
  if (!path.startsWith("http")) {
    if (path.charAt(0) !== "/") path = "/" + path;
    path = HOST + path;
  }
  if (!page || page <= 1) return path;
  // WordPress pretty: /path/page/N/  o  /page/N/
  const clean = path.replace(/\/page\/\d+\/?$/, "").replace(/\/$/, "");
  return clean + "/page/" + page + "/";
}

// ---------------- embeds / resolve ----------------

const RE_MP4_O_M3U8 = /\.(m3u8|mp4)(\?|$)/i;

function b64Decode(s) {
  try {
    // atob puede no estar; fallback manual
    if (typeof atob === "function") {
      return atob(s);
    }
  } catch (_) {}
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
  let str = String(s).replace(/=+$/, "");
  let output = "";
  if (str.length % 4 === 1) return "";
  for (
    let bc = 0, bs, buffer, idx = 0;
    (buffer = str.charAt(idx++));
    ~buffer &&
    ((bs = bc % 4 ? bs * 64 + buffer : buffer),
    bc++ % 4)
      ? (output += String.fromCharCode(255 & (bs >> ((-2 * bc) & 6))))
      : 0
  ) {
    buffer = chars.indexOf(buffer);
  }
  return output;
}

function decodeJinguji(payload) {
  if (!payload) return null;
  let raw = "";
  try {
    raw = b64Decode(payload);
  } catch (_) {
    return null;
  }
  raw = String(raw || "").trim();
  if (!raw) return null;
  if (raw.indexOf("//") === 0) raw = "https:" + raw;
  if (!/^https?:\/\//i.test(raw)) raw = "https://" + raw.replace(/^\/+/, "");
  return raw;
}

function etiquetaServidor(url) {
  const h = hostDe(url);
  if (/voe/i.test(h)) return "VOE";
  if (/filemoon|byse|moonembed|bysedikamoum/i.test(h)) return "Filemoon";
  if (/streamwish|strwish|hlswish|awish|hanerix|filelions/i.test(h))
    return "StreamWish";
  if (/dood|ds2play|d0o0d/i.test(h)) return "Dood";
  if (/upn/i.test(h)) return "UPN";
  if (/mixdrop/i.test(h)) return "MixDrop";
  return h || "Servidor";
}

function scoreServidor(url) {
  const prefer = String(cfg("preferServer", "auto") || "auto").toLowerCase();
  const h = hostDe(url);
  let base = 10;
  if (/voe/i.test(h)) base = 40;
  else if (/filemoon|byse|moon/i.test(h)) base = 35;
  else if (/streamwish|strwish|hlswish/i.test(h)) base = 25;
  else if (/upn/i.test(h)) base = 20;
  else if (/dood/i.test(h)) base = 15;
  if (prefer === "voe" && /voe/i.test(h)) base += 50;
  if (prefer === "filemoon" && /filemoon|byse|moon/i.test(h)) base += 50;
  return base;
}

function extraerEmbeds(html) {
  const out = [];
  const seen = {};
  if (!html) return out;

  function add(url, label) {
    if (!url || !/^https?:\/\//i.test(url)) return;
    const key = url.split("?")[0].toLowerCase();
    if (seen[key]) return;
    // saltar anuncios
    if (/a-ads\.com|doubleclick|googlesyndication|adserver/i.test(url)) return;
    seen[key] = 1;
    out.push({
      url: url,
      label: label || etiquetaServidor(url),
      score: scoreServidor(url),
    });
  }

  // iframe data-src / src a jinguji
  const jingujiRe =
    /(?:data-src|src)=["'](?:https?:\/\/(?:www\.)?hispajav\.com)?\/jinguji\/\?([A-Za-z0-9+/=_-]+)["']/gi;
  let m;
  while ((m = jingujiRe.exec(html)) !== null) {
    const decoded = decodeJinguji(m[1]);
    if (decoded) add(decoded);
  }

  // links directos a hosters conocidos en el HTML
  const hostRe =
    /(?:href|src|data-src)=["'](https?:\/\/(?:[^"'\/]+\.)?(?:voe\.sx|voe-network\.com|filemoon\.(?:sx|art|to|lat|me)|bysedikamoum\.com|byse\.io|streamwish\.(?:to|com)|strwish\.com|hlswish\.com|upn\.one|dood\.(?:to|watch|so)|ds2play\.com)\/[^"']+)["']/gi;
  while ((m = hostRe.exec(html)) !== null) {
    add(m[1]);
  }

  // a veces el payload va en texto plano base64 cerca de "jinguji"
  const looseRe = /jinguji\/\?([A-Za-z0-9+/=]{12,})/gi;
  while ((m = looseRe.exec(html)) !== null) {
    const decoded = decodeJinguji(m[1]);
    if (decoded) add(decoded);
  }

  out.sort(function (a, b) {
    return (b.score || 0) - (a.score || 0);
  });
  return out;
}

async function resolverConKino(url, referer) {
  try {
    if (kino.plugins && typeof kino.plugins.call === "function") {
      const res = await kino.plugins.call("resolver", "resolve", {
        url: url,
        referer: referer || HOST + "/",
      });
      if (res && res.url) {
        return {
          url: res.url,
          mime:
            res.mime ||
            (/\.m3u8/i.test(res.url)
              ? "application/x-mpegURL"
              : "video/mp4"),
          headers: Object.assign(
            { Referer: originDe(url), "User-Agent": UA },
            res.headers || {}
          ),
        };
      }
    }
  } catch (e) {
    log("kino-resolver", String(e && e.message ? e.message : e));
  }
  return null;
}

async function extraerDePaginaEmbed(url, html) {
  if (!html) return null;
  // m3u8 / mp4 directos
  let m =
    html.match(/["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/i) ||
    html.match(/file\s*:\s*["'](https?:\/\/[^"']+)["']/i) ||
    html.match(/sources?\s*:\s*\[\s*\{\s*file\s*:\s*["'](https?:\/\/[^"']+)["']/i);
  if (m) return m[1].replace(/\\u0026/g, "&").replace(/\\\//g, "/");

  // VOE a veces usa window.location / sources JSON
  m = html.match(/["'](https?:\/\/[^"']+\/(?:master|playlist|index)[^"']*\.m3u8[^"']*)["']/i);
  if (m) return m[1].replace(/\\\//g, "/");

  return null;
}

async function resolverEmbed(entrada, referer, opts) {
  opts = opts || {};
  const allowBrowser = !!opts.allowBrowser;
  const url = entrada.url;

  if (RE_MP4_O_M3U8.test(url)) {
    return {
      url: url,
      mime: /\.m3u8/i.test(url) ? "application/x-mpegURL" : "video/mp4",
      headers: { Referer: referer || HOST + "/", "User-Agent": UA },
      label: entrada.label,
    };
  }

  // 1) kino-resolver (VOE altcha, Filemoon, …)
  const viaResolver = await resolverConKino(url, referer);
  if (viaResolver) {
    viaResolver.label = entrada.label || etiquetaServidor(url);
    return viaResolver;
  }

  // 2) HTML del embed + extracción simple
  const html = await bajarTextoSuave(url, {
    headers: { Referer: referer || HOST + "/" },
    timeoutMs: 7000,
    allowBrowser: false,
  });
  if (html) {
    const directa = await extraerDePaginaEmbed(url, html);
    if (directa) {
      let final = directa.replace(/\\\//g, "/").replace(/&amp;/g, "&");
      if (final.indexOf("//") === 0) final = "https:" + final;
      return {
        url: final,
        mime: /\.m3u8/i.test(final) ? "application/x-mpegURL" : "video/mp4",
        headers: { Referer: originDe(url), "User-Agent": UA },
        label: entrada.label || etiquetaServidor(url),
      };
    }
  }

  // 3) browser.capture como último recurso
  if (allowBrowser && kino.browser && typeof kino.browser.capture === "function") {
    try {
      const cap = await kino.browser.capture(url, {
        referer: referer || HOST + "/",
        timeoutMs: 12000,
        media: true,
      });
      if (cap && cap.url) {
        return {
          url: cap.url,
          mime:
            cap.mime ||
            (/\.m3u8/i.test(cap.url)
              ? "application/x-mpegURL"
              : "video/mp4"),
          headers: Object.assign(
            { Referer: originDe(url), "User-Agent": UA },
            cap.headers || {}
          ),
          label: entrada.label || etiquetaServidor(url),
        };
      }
    } catch (e) {
      log("browser.capture", String(e && e.message ? e.message : e));
    }
  }

  return null;
}

async function metaDePagina(html, slug) {
  let title = "";
  let poster = "";
  let overview = "";

  let m =
    html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i) ||
    html.match(/<h1[^>]*class="[^"]*entry-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i) ||
    html.match(/<title>([^<]+)<\/title>/i);
  if (m) title = decodeEntities(stripTags(m[1]));

  m =
    html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i) ||
    html.match(
      /(?:data-src|src)="(https?:\/\/[^"]+wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i
    );
  if (m) poster = limpiarPoster(m[1]);

  m = html.match(
    /<meta\s+property="og:description"\s+content="([^"]+)"/i
  );
  if (m) overview = decodeEntities(m[1]);

  // código / actriz desde ficha
  const ficha = {};
  const fichaBlock = html.match(
    /Ficha del Lanzamiento[\s\S]{0,2500}/i
  );
  if (fichaBlock) {
    const codeM = fichaBlock[0].match(/\*\*Código:\*\*\s*([A-Z0-9-]+)/i);
    if (codeM) ficha.code = codeM[1];
    const actM = fichaBlock[0].match(/\*\*Actriz:\*\*\s*([^\n*<]+)/i);
    if (actM) ficha.actress = decodeEntities(stripTags(actM[1]));
  }

  if (!title) title = slug.replace(/-/g, " ");
  title = recortar(title.replace(/\s*[|•].*$/, "").replace(/\s*[-–].*HispaJAV.*$/i, ""), 180);

  return { title, poster, overview, ficha };
}

// ---------------- API Kino ----------------

export async function search(query, cursor) {
  await null;
  const q = quitarEspacios(query);
  if (!q) return { items: [] };

  let page = 1;
  if (cursor) {
    const n = parseInt(String(cursor), 10);
    if (n > 1) page = n;
  }

  const url =
    HOST +
    "/?s=" +
    encodeURIComponent(q) +
    (page > 1 ? "&paged=" + page : "");
  const html = await bajarTexto(url, { timeoutMs: 16000 });
  const items = parseListing(html).slice(0, MAX_BUSQUEDA);
  const hasMore = items.length >= 10;
  return {
    items: items,
    next: hasMore ? String(page + 1) : undefined,
  };
}

export async function home() {
  await null;
  const rows = [];

  async function fila(path, id, title, limit) {
    try {
      const html = await bajarTexto(pageUrl(path, 1), { timeoutMs: 16000 });
      const items = parseListing(html).slice(0, limit || MAX_FILA);
      if (!items.length) return null;
      return {
        id: id,
        title: title,
        items: items,
        ref: path.replace(/^\//, "").replace(/\/$/, "") || "home",
      };
    } catch (e) {
      log("home row", id, String(e && e.message ? e.message : e));
      return null;
    }
  }

  const specs = [
    ["/", "recientes", "Recientes"],
    ["/categorias/sub-espanol/", "lanzamientos", "Lanzamientos Sub Español"],
    ["/categorias/videos/", "videos", "Videos / Clips"],
    ["/etiqueta/ltx/", "ltx", "Sin censura (LTX)"],
    ["/etiqueta/sin-censura/", "uncensored", "Sin censura"],
  ];

  for (let i = 0; i < specs.length; i++) {
    const row = await fila(specs[i][0], specs[i][1], specs[i][2], 60);
    if (row) rows.push(row);
  }

  // si etiqueta no existe, no pasa nada
  return rows;
}

export async function browse(ref, cursor) {
  await null;
  let path = String(ref || "").trim();
  if (!path || path === "home") path = "/";
  if (path.charAt(0) !== "/" && !/^https?:/i.test(path)) path = "/" + path;
  if (!path.endsWith("/") && path.indexOf("?") < 0) path += "/";

  let page = 1;
  if (cursor) {
    const c = String(cursor);
    if (c.indexOf("|") >= 0) {
      const parts = c.split("|");
      path = parts[0];
      page = parseInt(parts[1], 10) || 1;
    } else if (/^\d+$/.test(c)) {
      page = parseInt(c, 10);
    } else {
      path = c;
    }
  }

  const html = await bajarTexto(pageUrl(path, page), { timeoutMs: 16000 });
  const items = parseListing(html).slice(0, MAX_VER_MAS);
  const hasMore = items.length >= 8;
  return {
    items: items,
    next: hasMore ? path + "|" + (page + 1) : undefined,
  };
}

export async function resolve(ref) {
  await null;
  let slug = String(ref || "").trim();
  // permitir URL completa o "slug|idx"
  let indice = -1;
  if (slug.indexOf("|") >= 0) {
    const parts = slug.split("|");
    slug = parts[0];
    indice = parseInt(parts[1], 10);
    if (isNaN(indice)) indice = -1;
  }
  const um = slug.match(/hispajav\.com\/([^\/?#]+)/i);
  if (um) slug = um[1];
  slug = slug.replace(/^\/+|\/+$/g, "").split("/").pop();
  if (!slug) throw kino.error("not_found");

  const cacheOn = streamCacheEnabled() && streamCacheTtlSec() > 0;
  const ckey = streamCacheKey(slug, indice >= 0 ? indice : "auto");
  if (cacheOn) {
    const hit = readStreamCache(ckey);
    const cached = streamFromCache(hit);
    if (cached && cached.url) return cached;
  }

  const pageUrlFull = HOST + "/" + encodeURIComponent(slug).replace(/%2F/gi, "/") + "/";
  // encodeURIComponent de slug entero puede romper; slug ya es path segment
  const pageHref = HOST + "/" + slug + "/";
  const html = await bajarTexto(pageHref, { timeoutMs: 18000 });

  const embeds = extraerEmbeds(html);
  if (!embeds.length) {
    // puede ser artículo sin video
    throw kino.error("unavailable", "sin embeds de video", {
      userMessage:
        "Este título no tiene visionado online disponible (solo descarga o aún no subieron el embed).",
    });
  }

  const pageRef = pageHref;
  const meta = await metaDePagina(html, slug);

  async function conAlternativas(stream, elegidoIdx) {
    if (!stream) return null;
    stream.label = stream.label || embeds[elegidoIdx] && embeds[elegidoIdx].label;
    if (meta.poster) stream.poster = meta.poster;
    const alternativas = [];
    for (let j = 0; j < embeds.length && alternativas.length < 6; j++) {
      if (j === elegidoIdx) continue;
      alternativas.push({
        label: embeds[j].label || etiquetaServidor(embeds[j].url),
        ref: slug + "|" + j,
      });
    }
    if (alternativas.length) stream.alternatives = alternativas;
    if (cacheOn) writeStreamCache(ckey, stream, streamCacheTtlSec());
    return stream;
  }

  // índice concreto (alternativa)
  if (indice >= 0) {
    const elegida = embeds[indice];
    if (!elegida) {
      throw kino.error("not_found", "esa copia ya no está", {
        userMessage: "Esa copia ya no está disponible; prueba otra.",
      });
    }
    const stream = await resolverEmbed(elegida, pageRef, { allowBrowser: true });
    if (!stream) {
      throw kino.error("unavailable", "el servidor no respondió", {
        userMessage: "Ese servidor no respondió. Prueba con otra copia.",
      });
    }
    return conAlternativas(stream, indice);
  }

  // Rápido: hasta 3 embeds sin browser.capture
  const maxRapido = Math.min(embeds.length, 3);
  for (let i = 0; i < maxRapido; i++) {
    let stream = null;
    try {
      stream = await resolverEmbed(embeds[i], pageRef, { allowBrowser: false });
    } catch (e) {
      if (esKinoError(e) && e.name.indexOf("KinoError_rate_limited") === 0) throw e;
      continue;
    }
    if (stream && stream.url) return conAlternativas(stream, i);
  }

  // Lento: 1–2 con browser
  const maxLento = Math.min(embeds.length, 2);
  for (let i = 0; i < maxLento; i++) {
    let stream = null;
    try {
      stream = await resolverEmbed(embeds[i], pageRef, { allowBrowser: true });
    } catch (e) {
      if (esKinoError(e) && e.name.indexOf("KinoError_rate_limited") === 0) throw e;
      continue;
    }
    if (stream && stream.url) return conAlternativas(stream, i);
  }

  throw kino.error("unavailable", "ningún servidor respondió", {
    userMessage:
      "No se pudo obtener el stream. Instala/actualiza kino-resolver o reintenta más tarde.",
  });
}
