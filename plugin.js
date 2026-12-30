/// <reference path="./kino.d.ts" />

/**
 * HispaJAV for Kino v1.0.5
 * JAV subtitulado al español — https://hispajav.com/
 *
 * v1.0.2: quita fila “Sin censura” vacía (deja LTX); VOE elige HLS real y
 *   descarta el vídeo corto de prueba; un solo embed por familia de servidor.
 * v1.0.1: carátulas data-src, capture media[], mirrors VOE.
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
  if (
    text &&
    (text.indexOf("cf-browser-verification") >= 0 ||
      text.indexOf("Just a moment") >= 0 ||
      text.indexOf("Espere mientras se verifica") >= 0 ||
      text.indexOf("Please wait while your request") >= 0 ||
      text.indexOf("Un momento") >= 0)
  ) {
    if (opts.allowBrowser !== false && kino.browser && kino.browser.fetch) {
      try {
        const br = await kino.browser.fetch(url, {
          headers: headers(opts.headers),
          timeoutMs: Math.max(timeoutMs, 22000),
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
  const v = cfg("streamCache", true);
  return v !== false && v !== "false" && v !== 0 && v !== "0";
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

// ---------------- parse listados / posters ----------------

function esPostContenido(slug, title) {
  const s = String(slug || "").toLowerCase();
  const t = String(title || "").toLowerCase();
  if (
    /^(acerca-de|contribuciones|comisiones|que-es-ltx|contacto|privacy|aviso|feed)/.test(
      s
    )
  )
    return false;
  if (/que-es-ltx|contribuciones|comisiones|acerca-de/.test(s)) return false;
  if (/[a-z]{2,6}-\d{2,4}/i.test(s) || /sub-espanol|ltx|sin-censura/.test(s))
    return true;
  if (/[a-z]{2,6}-\d{2,4}/i.test(t)) return true;
  if (s.length > 8 && !/page\/\d+/.test(s)) return true;
  return false;
}

function limpiarPoster(url) {
  if (!url) return undefined;
  url = String(url)
    .replace(/&amp;/g, "&")
    .replace(/&#038;/g, "&")
    .trim();
  // ignorar placeholders lazy-load
  if (
    !url ||
    url.indexOf("data:image") === 0 ||
    /svg\+xml|placeholder|blank\.(gif|png)/i.test(url)
  ) {
    return undefined;
  }
  url = absUrl(url);
  // preferir tamaño legible en Jetpack/wp.com
  if (/i0\.wp\.com|wp\.com/.test(url)) {
    url = url.replace(/\?(.*)$/, "");
    url = url + "?w=640&ssl=1";
  }
  return url;
}

/** Busca la mejor URL de imagen en un trozo de HTML (data-src > src). */
function posterEnTrozo(chunk) {
  if (!chunk) return undefined;
  const patterns = [
    /data-src="(https?:\/\/[^"]+wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i,
    /data-src="(https?:\/\/i0\.wp\.com\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i,
    /data-srcset="(https?:\/\/[^"\s,]+wp-content\/uploads\/[^"\s,]+\.(?:jpg|jpeg|png|webp)[^"\s,]*)/i,
    /srcset="(https?:\/\/[^"\s,]+wp-content\/uploads\/[^"\s,]+\.(?:jpg|jpeg|png|webp)[^"\s,]*)/i,
    /src="(https?:\/\/[^"]+wp-content\/uploads\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i,
    /src="(https?:\/\/i0\.wp\.com\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i,
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = chunk.match(patterns[i]);
    if (m) {
      const p = limpiarPoster(m[1]);
      if (p) return p;
    }
  }
  return undefined;
}

function parseListing(html) {
  const items = [];
  const seen = {};
  if (!html) return items;

  function push(slug, title, poster) {
    slug = String(slug || "")
      .replace(/^\/+|\/+$/g, "")
      .split("?")[0]
      .split("#")[0];
    if (!slug || seen[slug]) {
      // si ya existe y ahora tenemos poster, actualizar
      if (seen[slug] && poster) {
        for (let i = 0; i < items.length; i++) {
          if (items[i].id === slug && !items[i].poster) {
            items[i].poster = limpiarPoster(poster);
            items[i].backdrop = items[i].poster;
          }
        }
      }
      return;
    }
    if (!esPostContenido(slug, title)) return;
    seen[slug] = 1;
    let t = decodeEntities(stripTags(title || ""));
    if (!t || t.length < 2) t = slug.replace(/-/g, " ");
    t = recortar(t, 180);
    const art = limpiarPoster(poster);
    items.push({
      id: slug,
      ref: slug,
      title: t,
      kind: "movie",
      poster: art,
      backdrop: art,
      adult: true,
    });
  }

  // Blocksy: <h2 class="entry-title"><a href=".../slug/">Title</a></h2>
  // seguido de <a class="ct-media-container"...><img data-src="...">
  const titleRe =
    /class="entry-title"[^>]*>\s*<a\s+href="(?:https?:\/\/(?:www\.)?hispajav\.com)?\/([^"\/?#]+)\/?"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = titleRe.exec(html)) !== null) {
    const slug = m[1];
    const title = m[2];
    // La imagen está DESPUÉS del título en el card
    const after = html.slice(m.index, m.index + 2500);
    const before = html.slice(Math.max(0, m.index - 400), m.index);
    let poster = posterEnTrozo(after) || posterEnTrozo(before);
    push(slug, title, poster);
  }

  // Media container (mismo post, refuerzo de poster)
  const mediaRe =
    /class="ct-media-container[^"]*"[^>]*href="(?:https?:\/\/(?:www\.)?hispajav\.com)?\/([^"\/?#]+)\/?"[^>]*(?:aria-label="([^"]*)")?[^>]*>/gi;
  while ((m = mediaRe.exec(html)) !== null) {
    const slug = m[1];
    const around = html.slice(m.index, m.index + 1200);
    const poster = posterEnTrozo(around);
    push(slug, m[2] || slug, poster);
  }

  // article completo como fallback
  if (items.length === 0) {
    const artRe =
      /<article[^>]*class="[^"]*entry-card[^"]*"[^>]*>([\s\S]*?)<\/article>/gi;
    while ((m = artRe.exec(html)) !== null) {
      const card = m[1];
      const tm = card.match(
        /href="(?:https?:\/\/(?:www\.)?hispajav\.com)?\/([^"\/?#]+)\/?"[^>]*>([^<]{3,})/
      );
      if (!tm) continue;
      push(tm[1], tm[2], posterEnTrozo(card));
    }
  }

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
  const clean = path.replace(/\/page\/\d+\/?$/, "").replace(/\/$/, "");
  return clean + "/page/" + page + "/";
}

// ---------------- embeds / resolve ----------------

const RE_MP4_O_M3U8 = /\.(m3u8|mp4)(\?|$)/i;

function b64Decode(s) {
  try {
    if (typeof atob === "function") return atob(s);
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
    ((bs = bc % 4 ? bs * 64 + buffer : buffer), bc++ % 4)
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
  if (/voe|byselapuix|goofy-banana|jilliadesigns|reputationsheriff/i.test(h))
    return "VOE";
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
  if (/voe|byselapuix|goofy-banana|jilliadesigns/i.test(h)) base = 40;
  else if (/filemoon|byse|moon/i.test(h)) base = 35;
  else if (/streamwish|strwish|hlswish/i.test(h)) base = 25;
  else if (/upn/i.test(h)) base = 20;
  else if (/dood/i.test(h)) base = 15;
  if (prefer === "voe" && /voe|byselapuix|goofy-banana/i.test(h)) base += 50;
  if (prefer === "filemoon" && /filemoon|byse|moon/i.test(h)) base += 50;
  return base;
}

function familiaServidor(url) {
  const lab = etiquetaServidor(url);
  if (lab === "VOE") return "voe";
  if (lab === "Filemoon") return "filemoon";
  if (lab === "StreamWish") return "streamwish";
  if (lab === "Dood") return "dood";
  if (lab === "UPN") return "upn";
  return hostDe(url) || "other";
}

function extraerEmbeds(html) {
  const raw = [];
  const seenUrl = {};
  if (!html) return raw;

  function add(url) {
    if (!url || !/^https?:\/\//i.test(url)) return;
    const key = url.split("?")[0].toLowerCase();
    if (seenUrl[key]) return;
    if (/a-ads\.com|doubleclick|googlesyndication|adserver|facebook|twitter/i.test(url))
      return;
    seenUrl[key] = 1;
    raw.push({
      url: url,
      label: etiquetaServidor(url),
      score: scoreServidor(url),
    });
  }

  const jingujiRe =
    /(?:data-src|src)=["'](?:https?:\/\/(?:www\.)?hispajav\.com)?\/jinguji\/\?([A-Za-z0-9+/=_-]+)["']/gi;
  let m;
  while ((m = jingujiRe.exec(html)) !== null) {
    const decoded = decodeJinguji(m[1]);
    if (decoded) add(decoded);
  }

  const hostRe =
    /(?:href|src|data-src)=["'](https?:\/\/(?:[^"'\/]+\.)?(?:voe\.sx|voe-network\.com|byselapuix\.com|goofy-banana\.com|jilliadesigns\.com|filemoon\.(?:sx|art|to|lat|me)|bysedikamoum\.com|byse\.io|streamwish\.(?:to|com)|strwish\.com|hlswish\.com|upn\.one|dood\.(?:to|watch|so)|ds2play\.com)\/[^"']+)["']/gi;
  while ((m = hostRe.exec(html)) !== null) {
    add(m[1]);
  }

  const looseRe = /jinguji\/\?([A-Za-z0-9+/=]{12,})/gi;
  while ((m = looseRe.exec(html)) !== null) {
    const decoded = decodeJinguji(m[1]);
    if (decoded) add(decoded);
  }

  raw.sort(function (a, b) {
    return (b.score || 0) - (a.score || 0);
  });

  // Un solo servidor por familia (evita dos VOE: prueba + real en alternativas)
  const out = [];
  const seenFam = {};
  for (let i = 0; i < raw.length; i++) {
    const fam = familiaServidor(raw[i].url);
    if (seenFam[fam]) continue;
    seenFam[fam] = 1;
    out.push(raw[i]);
  }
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

function limpiarUrlStream(u) {
  if (!u) return null;
  let final = String(u)
    .replace(/\\u0026/g, "&")
    .replace(/\\\//g, "/")
    .replace(/\\"/g, '"')
    .replace(/&amp;/g, "&")
    .trim();
  if (final.indexOf("//") === 0) final = "https:" + final;
  if (!/^https?:\/\//i.test(final)) return null;
  // descartar trackers / previews no-stream
  if (/\/thumb|sprite|vtt|subtitle/i.test(final) && !/\.m3u8|\.mp4/i.test(final))
    return null;
  return final;
}

/**
 * VOE (y mirrors) a menudo sirven un MP4/HLS corto de prueba además del master real.
 * Descartamos previews/ads/demo; preferimos delivery-node / voe-network / master.m3u8.
 */
function esStreamPrueba(url) {
  if (!url) return true;
  const u = String(url).toLowerCase();
  if (
    /preview|trailer|sample|demo|test[_-]?video|prueba|intro[_-]?clip|pre[_-]?roll|bumper|promo[_-]?only/i.test(
      u
    )
  )
    return true;
  // MP4 sueltos de dominios publicitarios / CDN de prueba habituales en VOE
  if (/\.mp4(\?|$)/i.test(u) && /\/(ads?|promo|intro|test|sample|short)\//i.test(u))
    return true;
  // clips muy típicos de VOE intro (nombres cortos en path)
  if (/\.mp4(\?|$)/i.test(u) && /voe|banana|byselapuix|jilliadesigns/i.test(u)) {
    // el vídeo real de VOE casi siempre es HLS (m3u8), no mp4 directo
    return true;
  }
  return false;
}

function puntuacionStream(url) {
  if (!url || esStreamPrueba(url)) return -1000;
  const u = String(url).toLowerCase();
  let s = 0;
  if (/\.m3u8|master\.txt|\/hls\//i.test(u)) s += 50;
  if (/voe-network\.net|delivery-node/i.test(u)) s += 40;
  if (/master\.m3u8|index-v1|urlset\/master/i.test(u)) s += 30;
  if (/\.mp4(\?|$)/i.test(u)) s -= 20;
  return s;
}

/** Elige el mejor media de una lista (capture / extractor), sin el clip de prueba. */
function elegirMejorMedia(lista) {
  if (!lista || !lista.length) return null;
  const candidatos = [];
  for (let i = 0; i < lista.length; i++) {
    const it = lista[i];
    if (!it) continue;
    const url = limpiarUrlStream(it.url || it);
    if (!url) continue;
    if (esStreamPrueba(url)) continue;
    candidatos.push({
      url: url,
      mime: it.mime,
      headers: it.headers,
      score: puntuacionStream(url),
    });
  }
  if (!candidatos.length) return null;
  candidatos.sort(function (a, b) {
    return b.score - a.score;
  });
  return candidatos[0];
}

async function extraerDePaginaEmbed(url, html) {
  if (!html) return null;
  const h = hostDe(url);

  // VOE y mirrors: a menudo script con sources / hk- / m3u8
  const patterns = [
    /["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/i,
    /["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i,
    /(?:file|src|source|url)\s*:\s*["'](https?:\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/i,
    /sources?\s*:\s*\[\s*\{\s*(?:file|src)\s*:\s*["'](https?:\/\/[^"']+)["']/i,
    /["'](https?:\/\/[^"']+\/(?:master|playlist|index|hls)[^"']*\.m3u8[^"']*)["']/i,
    // VOE a veces codifica en base64 dentro de prompText / hk
    /(?:hk|promptText|node)\s*[:=]\s*["']([A-Za-z0-9+/=]{30,})["']/i,
  ];

  for (let i = 0; i < patterns.length; i++) {
    const m = html.match(patterns[i]);
    if (!m) continue;
    // último patrón es base64 potencial
    if (i === patterns.length - 1 && !/^https?:/i.test(m[1])) {
      try {
        const dec = b64Decode(m[1]);
        if (dec && /https?:\/\/.+\.(m3u8|mp4)/i.test(dec)) {
          const um = dec.match(/https?:\/\/[^\s"'<>]+/i);
          if (um) {
            const c = limpiarUrlStream(um[0]);
            if (c) return c;
          }
        }
      } catch (_) {}
      continue;
    }
    const c = limpiarUrlStream(m[1]);
    if (c && RE_MP4_O_M3U8.test(c)) return c;
    if (c && /\/hls\/|master|playlist/i.test(c)) return c;
  }

  // Filemoon / packed eval — buscar m3u8 tras unpack ligero
  if (/filemoon|byse|moon/i.test(h) || /eval\(function\(p,a,c,k,e/.test(html)) {
    const all = html.match(/https?:\\?\/\\?\/[^"'\\\s]+\\.m3u8[^"'\\\s]*/gi);
    if (all) {
      for (let j = 0; j < all.length; j++) {
        const c = limpiarUrlStream(all[j].replace(/\\+/g, ""));
        if (c) return c;
      }
    }
  }

  return null;
}

/** browser.capture → stream real (omite clip de prueba VOE). */
async function capturarStream(url, referer) {
  if (!kino.browser || typeof kino.browser.capture !== "function") return null;
  try {
    const cap = await kino.browser.capture(url, {
      timeoutMs: 18000,
      // priorizar HLS; el mp4 corto de prueba de VOE se filtra después
      match: "\\.m3u8|master\\.txt|/hls/|urlset|index-v1|\\.mp4|playlist",
      autoplay: true,
      headers: {
        Referer: referer || HOST + "/",
        "User-Agent": UA,
      },
    });
    if (!cap) return null;

    const media = (cap.media || []).slice();
    if (cap.url) media.push({ url: cap.url, mime: cap.mime, headers: cap.headers });

    const best = elegirMejorMedia(media);
    if (!best || !best.url) {
      log("browser.capture: solo streams de prueba o vacío");
      return null;
    }

    return {
      url: best.url,
      mime:
        best.mime ||
        (/\.m3u8|master\.txt|\/hls\//i.test(best.url)
          ? "application/x-mpegURL"
          : "video/mp4"),
      headers: Object.assign(
        { Referer: originDe(url), "User-Agent": UA },
        best.headers || {}
      ),
    };
  } catch (e) {
    log("browser.capture", String(e && e.message ? e.message : e));
    return null;
  }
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

  // 1) kino-resolver si está declarado
  const viaResolver = await resolverConKino(url, referer);
  if (viaResolver && viaResolver.url && !esStreamPrueba(viaResolver.url)) {
    viaResolver.label = entrada.label || etiquetaServidor(url);
    return viaResolver;
  }

  // 2) HTML del embed + extracción (ignora clip de prueba)
  const html = await bajarTextoSuave(url, {
    headers: { Referer: referer || HOST + "/" },
    timeoutMs: 8000,
    allowBrowser: false,
  });
  if (html) {
    const directa = await extraerDePaginaEmbed(url, html);
    if (directa && !esStreamPrueba(directa)) {
      return {
        url: directa,
        mime: /\.m3u8/i.test(directa) ? "application/x-mpegURL" : "video/mp4",
        headers: { Referer: originDe(url), "User-Agent": UA },
        label: entrada.label || etiquetaServidor(url),
      };
    }
  }

  // 3) browser.capture
  if (allowBrowser) {
    const cap = await capturarStream(url, referer);
    if (cap && cap.url) {
      cap.label = entrada.label || etiquetaServidor(url);
      return cap;
    }
  }

  return null;
}

async function metaDePagina(html, slug) {
  let title = "";
  let poster = "";

  let m =
    html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i) ||
    html.match(/<h1[^>]*class="[^"]*entry-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i) ||
    html.match(/<title>([^<]+)<\/title>/i);
  if (m) title = decodeEntities(stripTags(m[1]));

  m =
    html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i) ||
    null;
  if (m) poster = limpiarPoster(m[1]);
  if (!poster) poster = posterEnTrozo(html);

  if (!title) title = slug.replace(/-/g, " ");
  title = recortar(
    title.replace(/\s*[|•].*$/, "").replace(/\s*[-–].*HispaJAV.*$/i, ""),
    180
  );

  return { title, poster };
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
  ];

  for (let i = 0; i < specs.length; i++) {
    const row = await fila(specs[i][0], specs[i][1], specs[i][2], 60);
    if (row) rows.push(row);
  }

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

  const pageHref = HOST + "/" + slug + "/";
  const html = await bajarTexto(pageHref, { timeoutMs: 18000 });

  const embeds = extraerEmbeds(html);
  if (!embeds.length) {
    throw kino.error("unavailable", "sin embeds de video", {
      userMessage:
        "Este título no tiene visionado online disponible (solo descarga o aún no subieron el embed).",
    });
  }

  const pageRef = pageHref;
  const meta = await metaDePagina(html, slug);

  async function conAlternativas(stream, elegidoIdx) {
    if (!stream) return null;
    stream.label =
      stream.label || (embeds[elegidoIdx] && embeds[elegidoIdx].label);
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

  // Rápido: HTML local / resolver, sin capture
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

  // Capture (VOE mirrors suelen necesitarlo si no hay kino-resolver)
  const maxLento = Math.min(embeds.length, 3);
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
      "No se pudo obtener el stream. Instala el plugin kino-resolver (recomendado para VOE) o reintenta más tarde.",
  });
}


// ==================== Pantalla (apiVersion 14+) ====================
// UI estilo AnimeAV1: pestañas, rieles en Inicio, FAB búsqueda (móvil), barra TV.

const SCR_TABS = [
  { id: "inicio", label: "Inicio", labelEn: "Home" },
  { id: "lanzamientos", label: "Lanzamientos", labelEn: "Releases" },
  { id: "videos", label: "Videos", labelEn: "Videos" },
  { id: "ltx", label: "LTX", labelEn: "LTX" },
  { id: "etiquetas", label: "Etiquetas", labelEn: "Tags" },
];

const SCR_PATHS = {
  inicio: "/",
  lanzamientos: "/categorias/sub-espanol/",
  videos: "/categorias/videos/",
  ltx: "/etiqueta/ltx/",
};

const SCR_TAGS = [
  { id: "ltx", label: "LTX", path: "/etiqueta/ltx/", icon: "star" },
  { id: "sin-censura", label: "Sin censura", path: "/etiqueta/sin-censura/", icon: "visibility" },
  { id: "tetas-grandes", label: "Tetas grandes", path: "/etiqueta/tetas-grandes/", icon: "favorite" },
  { id: "culos-grandes", label: "Culos grandes", path: "/etiqueta/culos-grandes/", icon: "favorite" },
  { id: "creampie", label: "Creampie", path: "/etiqueta/creampie/", icon: "movie" },
  { id: "cosplay", label: "Cosplay", path: "/etiqueta/cosplay/", icon: "person" },
  { id: "seduccion", label: "Seducción", path: "/etiqueta/seduccion/", icon: "favorite" },
  { id: "pov", label: "POV", path: "/etiqueta/pov/", icon: "visibility" },
  { id: "joi", label: "JOI", path: "/etiqueta/joi/", icon: "headphones" },
  { id: "familia", label: "Familia", path: "/etiqueta/familia/", icon: "home" },
  { id: "sumision", label: "Sumisión", path: "/etiqueta/sumision/", icon: "lock" },
  { id: "juguetes-sexuales", label: "Juguetes", path: "/etiqueta/juguetes-sexuales/", icon: "toys" },
  { id: "orgias", label: "Orgías", path: "/etiqueta/orgias/", icon: "group" },
  { id: "profesora", label: "Profesora", path: "/etiqueta/profesora/", icon: "school" },
  { id: "drama", label: "Drama", path: "/etiqueta/drama/", icon: "theater_comedy" },
  { id: "4k", label: "4K", path: "/etiqueta/4k/", icon: "hd" },
];

/** Caché en memoria de la sesión de pantalla (se pierde al cerrar). */
const scrMemo = new Map();

function scrCardItem(it) {
  return {
    id: it.id,
    ref: it.ref || it.id,
    title: it.title,
    kind: "movie",
    poster: it.poster || undefined,
    adult: true,
  };
}

function scrTitleCard(it, keyPrefix) {
  const item = scrCardItem(it);
  return {
    type: "titleCard",
    key: (keyPrefix || "c") + "-" + item.id,
    size: "medium",
    item: item,
    adult: true,
  };
}

function scrTabBar(active) {
  return {
    type: "TabBar",
    key: "tabs",
    divider: false,
    value: active || "inicio",
    onChanged: "tab",
    tabs: SCR_TABS.map(function (t) {
      return { value: t.id, label: t.label, labelEn: t.labelEn };
    }),
  };
}

function scrLogo() {
  return {
    type: "Row",
    key: "logo",
    gap: 10,
    crossAxisAlignment: "center",
    children: [
      { type: "Icon", name: "movie", color: "primary" },
      {
        type: "Text",
        key: "logoText",
        text: "HispaJAV",
        textEn: "HispaJAV",
        style: "h4",
        bold: true,
      },
    ],
  };
}

function scrRail(id, title, titleEn, items, ref) {
  if (!items || !items.length) return null;
  const safe = String(id).replace(/[^A-Za-z0-9_-]/g, "_");
  const children = [
    {
      type: "Row",
      key: "rail-h-" + safe,
      crossAxisAlignment: "center",
      children: [
        {
          type: "Text",
          style: "h4",
          flex: 1,
          text: title,
          textEn: titleEn || title,
        },
      ].concat(
        ref
          ? [
              {
                type: "TextButton",
                key: "more-" + safe,
                labelText: "Ver más",
                labelTextEn: "See more",
                onPressed: { go: { browse: { ref: ref, title: title } } },
              },
            ]
          : []
      ),
    },
    {
      type: "SingleChildScrollView",
      key: "rail-s-" + safe,
      direction: "horizontal",
      children: [
        {
          type: "Row",
          gap: 12,
          children: items.slice(0, 24).map(function (c) {
            return scrTitleCard(c, "r-" + safe);
          }),
        },
      ],
    },
  ];
  return {
    type: "Column",
    key: "rail-" + safe,
    gap: 8,
    children: children,
  };
}

function scrTagTile(tag, tv) {
  return {
    type: "Card",
    key: "tag-" + tag.id,
    onTap: "openTag", arg: tag.id,
    padding: 12,
    children: [
      {
        type: "Column",
        gap: 8,
        crossAxisAlignment: "center",
        children: [
          {
            type: "Icon",
            name: "label",
            color: "primary",
          },
          {
            type: "Text",
            text: tag.label,
            textEn: tag.label,
            style: "label",
            textAlign: "center",
            maxLines: 2,
          },
        ],
      },
    ],
  };
}

function scrSkeletonHome() {
  return [
    { type: "Skeleton", shape: "card" },
    { type: "Skeleton", shape: "line" },
    { type: "Skeleton", shape: "card" },
  ];
}

async function scrFetchPath(path, page) {
  const url = pageUrl(path || "/", page || 1);
  const html = await bajarTexto(url, { timeoutMs: 16000 });
  return parseListing(html).slice(0, MAX_VER_MAS);
}

async function scrLoadInicio() {
  const [rec, lanz, ltx] = await Promise.all([
    scrFetchPath("/", 1).catch(function () {
      return [];
    }),
    scrFetchPath("/categorias/sub-espanol/", 1).catch(function () {
      return [];
    }),
    scrFetchPath("/etiqueta/ltx/", 1).catch(function () {
      return [];
    }),
  ]);
  return {
    rails: [
      { id: "recientes", title: "Recientes", titleEn: "Latest", items: rec, ref: "home" },
      {
        id: "lanzamientos",
        title: "Lanzamientos Sub Español",
        titleEn: "Spanish Sub Releases",
        items: lanz,
        ref: "categorias/sub-espanol",
      },
      {
        id: "ltx",
        title: "Sin censura (LTX)",
        titleEn: "Uncensored (LTX)",
        items: ltx,
        ref: "etiqueta/ltx",
      },
    ].filter(function (r) {
      return r.items && r.items.length;
    }),
  };
}

async function scrLoadGrid(path) {
  const items = await scrFetchPath(path, 1);
  return { items: items, path: path, page: 1, hasMore: items.length >= 8 };
}

async function scrEnsure(tab, force) {
  if (!force && scrMemo.has(tab)) return scrMemo.get(tab);
  let data;
  if (tab === "inicio") data = await scrLoadInicio();
  else if (tab === "etiquetas") data = { tags: SCR_TAGS };
  else if (SCR_PATHS[tab]) data = await scrLoadGrid(SCR_PATHS[tab]);
  else if (String(tab).indexOf("tag:") === 0) {
    const id = String(tab).slice(4);
    const tg = SCR_TAGS.find(function (t) {
      return t.id === id;
    });
    if (!tg) throw new Error("etiqueta desconocida");
    data = await scrLoadGrid(tg.path);
    data.tag = tg;
  } else data = await scrLoadInicio();
  scrMemo.set(tab, data);
  return data;
}

function scrSearchAction() {
  // Abre la búsqueda nativa de Kino limitada a este plugin
  return { go: { search: { q: "" } } };
}

function scrBuildBody(tab, data, st, lang, tv) {
  const body = [];
  const failed = !!(st.failed && st.failed[tab]);

  if (!data && failed) {
    body.push({
      type: "errorState",
      icon: "error",
      title: lang === "en" ? "Could not load" : "No se pudo cargar",
      titleEn: "Could not load",
      body: lang === "en" ? "Check your connection and retry." : "Revisa la conexión e inténtalo de nuevo.",
      bodyEn: "Check your connection and retry.",
      action: {
        label: lang === "en" ? "Retry" : "Reintentar",
        labelEn: "Retry",
        onTap: "retry",
      },
    });
    return body;
  }

  if (!data) {
    return scrSkeletonHome();
  }

  if (tab === "inicio" && data.rails) {
    for (let i = 0; i < data.rails.length; i++) {
      const r = data.rails[i];
      const node = scrRail(r.id, r.title, r.titleEn, r.items, r.ref);
      if (node) body.push(node);
    }
    if (!body.length) {
      body.push({
        type: "emptyState",
        icon: "movie",
        title: lang === "en" ? "No titles yet" : "Sin títulos por ahora",
        titleEn: "No titles yet",
      });
    }
    return body;
  }

  if (tab === "etiquetas") {
    body.push({
      type: "Text",
      text: "Elige una etiqueta",
      textEn: "Pick a tag",
      style: "h4",
    });
    body.push({
      type: "Text",
      text: "Filtros como en hispajav.com",
      textEn: "Filters like on hispajav.com",
      style: "caption",
      color: "muted",
    });
    const tiles = (data.tags || SCR_TAGS).map(function (t) {
      return {
        type: "Card",
        key: "tag-" + t.id,
        span: { compact: 6, medium: 4, expanded: 3 },
        onTap: "openTag", arg: t.id,
        padding: { compact: 12, expanded: 16 },
        children: [
          {
            type: "Column",
            gap: 6,
            crossAxisAlignment: "center",
            children: [
              { type: "Icon", name: "filter_list", color: "primary" },
              {
                type: "Text",
                text: t.label,
                textEn: t.label,
                style: "label",
                textAlign: "center",
                maxLines: 2,
              },
            ],
          },
        ],
      };
    });
    body.push({
      type: "Row",
      key: "tag-grid",
      wrap: true,
      gap: 10,
      children: tiles,
    });
    return body;
  }

  // Grid de categoría o etiqueta
  const items = data.items || [];
  const heading =
    data.tag && data.tag.label
      ? data.tag.label
      : (SCR_TABS.find(function (t) {
          return t.id === tab;
        }) || {}).label || "Catálogo";

  body.push({
    type: "Row",
    crossAxisAlignment: "center",
    children: [
      { type: "Text", text: heading, style: "h4", flex: 1 },
      {
        type: "IconButton",
        key: "grid-refresh",
        icon: "refresh",
        labelText: "Actualizar",
        labelTextEn: "Refresh",
        onPressed: "retry",
      },
    ],
  });

  if (!items.length) {
    body.push({
      type: "emptyState",
      icon: "movie",
      title: lang === "en" ? "Nothing here" : "No hay títulos",
      titleEn: "Nothing here",
    });
    return body;
  }

  body.push({
    type: "titleGrid",
    key: "grid-" + tab + "-" + (data.page || 1),
    columns: { compact: 2, medium: 3, expanded: 5 },
    gap: { compact: 8, expanded: 12 },
    items: items.map(scrCardItem),
    onEndReached: data.hasMore ? "more" : undefined,
  });

  if (st.loadingMore) {
    body.push({ type: "CircularProgressIndicator" });
  } else if (data.hasMore) {
    body.push({
      type: "TextButton",
      key: "load-more",
      labelText: "Cargar más",
      labelTextEn: "Load more",
      onPressed: "more",
    });
  }
  return body;
}

function scrView(ctx) {
  const st = (ctx && ctx.state) || {};
  const lang = (ctx && ctx.lang) || "es";
  const tv = ctx && ctx.device === "tv";
  const tab = SCR_TABS.some(function (t) {
    return t.id === st.tab;
  })
    ? st.tab
    : st.tagView
      ? "tag:" + st.tagView
      : "inicio";

  const memoKey = st.tagView ? "tag:" + st.tagView : tab;
  const data = scrMemo.get(memoKey) || null;
  const body = scrBuildBody(
    st.tagView ? "tag:" + st.tagView : tab,
    data,
    st,
    lang,
    tv
  );

  // Si estamos dentro de una etiqueta, mostrar AppBar con volver
  const inTag = !!st.tagView;
  const activeTab = inTag ? "etiquetas" : tab === "inicio" || SCR_PATHS[tab] || tab === "etiquetas" ? tab : "inicio";

  const appBar = {
    type: "AppBar",
    mergeWithKinoBar: true,
    dense: true,
    divider: false,
    leading: inTag
      ? {
          type: "IconButton",
          key: "back",
          icon: "arrow_back",
          labelText: "Atrás",
          labelTextEn: "Back",
          tooltip: "Atrás",
          tooltipEn: "Back",
          onPressed: "backTag",
        }
      : {
          type: "IconButton",
          key: "close",
          icon: "arrow_back",
          labelText: "Cerrar",
          labelTextEn: "Close",
          tooltip: "Cerrar",
          tooltipEn: "Close",
          onPressed: { close: true },
        },
    actions: tv
      ? [
          {
            type: "IconButton",
            key: "searchButton",
            icon: "search",
            labelText: "Buscar",
            labelTextEn: "Search",
            tooltip: "Buscar",
            tooltipEn: "Search",
            onPressed: scrSearchAction(),
          },
          {
            type: "IconButton",
            key: "refreshBtn",
            icon: "refresh",
            labelText: "Actualizar",
            labelTextEn: "Refresh",
            onPressed: "retry",
          },
        ]
      : [
          {
            type: "IconButton",
            key: "refreshBtn",
            icon: "refresh",
            labelText: "Actualizar",
            labelTextEn: "Refresh",
            onPressed: "retry",
          },
        ],
    title: tv
      ? {
          type: "Row",
          key: "titleRow",
          gap: 20,
          crossAxisAlignment: "center",
          children: [scrLogo(), inTag ? { type: "Text", text: "Etiquetas", style: "h4" } : scrTabBar(activeTab)],
        }
      : scrLogo(),
  };

  const pageChildren = [];
  if (!tv && !inTag) {
    pageChildren.push({
      type: "Column",
      key: "tabsRow",
      padding: { compact: 0, expanded: 16 },
      children: [scrTabBar(activeTab)],
    });
  }

  pageChildren.push({
    type: "SingleChildScrollView",
    key: "browse-" + memoKey,
    flex: 1,
    children: [
      {
        type: "Column",
        padding: { compact: 12, expanded: 24 },
        gap: 16,
        crossAxisAlignment: "stretch",
        children: body,
      },
    ],
  });

  const root = {
    type: "Scaffold",
    appBar: appBar,
    body: {
      type: "Column",
      key: "page",
      children: pageChildren,
    },
  };

  if (!tv) {
    root.floatingActionButton = {
      type: "FloatingActionButton",
      key: "searchFab",
      icon: "search",
      tooltip: "Buscar",
      tooltipEn: "Search",
      onPressed: scrSearchAction(),
    };
  }

  // Mientras carga, sondear hasta tener datos
  if (!data && !(st.failed && st.failed[memoKey])) {
    root.every = { ms: 400, event: "tick" };
  }

  return root;
}

export async function screen(ctx) {
  await null;
  return scrView(ctx && typeof ctx === "object" ? ctx : {});
}

export async function screenEvent(ev) {
  await null;
  const e = ev && typeof ev === "object" ? ev : {};
  const name = e.name;
  const st = e.state || {};
  const lang = e.lang || "es";
  const value = e.value;
  const arg = e.arg;

  const currentKey = st.tagView
    ? "tag:" + st.tagView
    : SCR_TABS.some(function (t) {
        return t.id === st.tab;
      })
      ? st.tab
      : "inicio";

  if (name === "open" || name === "tick") {
    const key = currentKey;
    if (scrMemo.has(key)) return name === "open" ? { state: { tab: st.tab || "inicio", v: Date.now() } } : null;
    const failed = Object.assign({}, st.failed || {});
    try {
      await scrEnsure(key, false);
      delete failed[key];
      return { state: { failed: failed, tab: st.tab || "inicio", v: Date.now() } };
    } catch (err) {
      failed[key] = true;
      log("screen load", key, String(err && err.message ? err.message : err));
      return {
        state: { failed: failed, v: Date.now() },
        toast: lang === "en" ? "Could not load" : "No se pudo cargar",
      };
    }
  }

  if (name === "tab") {
    const tab = SCR_TABS.some(function (t) {
      return t.id === value;
    })
      ? value
      : "inicio";
    // salir de vista de etiqueta al cambiar pestaña
    return { state: { tab: tab, tagView: null } };
  }

  if (name === "openTag") {
    const id = String(arg || value || "");
    const tg = SCR_TAGS.find(function (t) {
      return t.id === id;
    });
    if (!tg) {
      return { toast: lang === "en" ? "Unknown tag" : "Etiqueta desconocida" };
    }
    const key = "tag:" + id;
    try {
      await scrEnsure(key, false);
      return { state: { tagView: id, tab: "etiquetas", failed: Object.assign({}, st.failed || {}, (function () {
        const f = Object.assign({}, st.failed || {});
        delete f[key];
        return f;
      })()) } };
    } catch (err) {
      return {
        toast: lang === "en" ? "Could not load tag" : "No se pudo cargar la etiqueta",
      };
    }
  }

  if (name === "backTag") {
    return { state: { tagView: null, tab: "etiquetas" } };
  }

  if (name === "retry") {
    const key = currentKey;
    scrMemo.delete(key);
    const failed = Object.assign({}, st.failed || {});
    delete failed[key];
    try {
      await scrEnsure(key, true);
      return { state: { failed: failed, v: Date.now() } };
    } catch (err) {
      failed[key] = true;
      return {
        state: { failed: failed },
        toast: lang === "en" ? "Retry failed" : "Falló al reintentar",
      };
    }
  }

  if (name === "more") {
    const key = currentKey;
    const data = scrMemo.get(key);
    if (!data || !data.hasMore || !data.path) return null;
    const next = (data.page || 1) + 1;
    try {
      const extra = await scrFetchPath(data.path, next);
      const seen = {};
      const merged = [];
      const prev = data.items || [];
      for (let i = 0; i < prev.length; i++) {
        if (seen[prev[i].id]) continue;
        seen[prev[i].id] = 1;
        merged.push(prev[i]);
      }
      for (let i = 0; i < extra.length; i++) {
        if (seen[extra[i].id]) continue;
        seen[extra[i].id] = 1;
        merged.push(extra[i]);
      }
      data.items = merged;
      data.page = next;
      data.hasMore = extra.length >= 8;
      scrMemo.set(key, data);
      return { state: { v: Date.now(), loadingMore: false } };
    } catch (err) {
      return {
        toast: lang === "en" ? "Could not load more" : "No se pudo cargar más",
      };
    }
  }

  return null;
}
