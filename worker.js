// cfw for kuro-db
// GitHub Auth Key for Writes: "GITHUB_AUTH"

const REPO = "bit4bitdepth/kuro-db";
const BRANCH = "main";
const ISRC_RE = /^(?:[A-Z]{2}[A-Z0-9]{3}\d{7}|KURO-[A-Z0-9]{8})$/;
const ISRC_ONLY_RE = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Client-ID, X-Kuro-Client, X-Platform-Link",
  "Access-Control-Expose-Headers": "X-ISRC, X-Client-ID, X-Platform-Link",
};

const ROUTES = {
  "/api/v1/get-lyrics": {
    folder: "lyrics",
    extension: ".ttml.gz",
    kind: "lyrics",
    contentType: "text/plain; charset=utf-8",
    gunzip: true,
  },
  "/api/v1/get-info": {
    folder: "info",
    extension: ".xml.gz",
    kind: "info",
    contentType: "text/plain; charset=utf-8",
    gunzip: true,
  },
  "/api/v1/get-artwork": {
    folder: "artwork",
    extension: ".jpeg",
    kind: "artwork",
    contentType: "image/jpeg",
    gunzip: false,
  },
};

function jsonError(status, message, extraHeaders) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...(extraHeaders || {}),
    },
  });
}

const CLIENT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._\/-]{0,127}$/;
const PLATFORM_LINK_RE = /^(?:https?:\/\/[^\s<>"']{1,500}|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::\d+)?(?:\/[^\s<>"']*)?)$/;
const RATE_LIMIT_MAX = 240;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const SUBMIT_LIMIT_MAX = 5;
const SUBMIT_WINDOW_MS = 60 * 60 * 1000;
const rateBuckets = new Map();
const submitBuckets = new Map();

function bumpBucket(map, key, max, windowMs) {
  const now = Date.now();
  if (map.size > 5000) {
    for (const pair of map) {
      if (now - pair[1].start >= windowMs) map.delete(pair[0]);
    }
  }
  const k = key || "unknown";
  let bucket = map.get(k);
  if (!bucket || now - bucket.start >= windowMs) {
    bucket = { start: now, count: 0 };
    map.set(k, bucket);
  }
  bucket.count += 1;
  if (bucket.count > max) {
    return { ok: false, retry: Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000)) };
  }
  return { ok: true };
}

function checkRateLimit(ip) {
  return bumpBucket(rateBuckets, ip, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
}

function checkSubmitLimit(ip) {
  return bumpBucket(submitBuckets, ip, SUBMIT_LIMIT_MAX, SUBMIT_WINDOW_MS);
}

function checkClient(request) {
  const clientHeader = (request.headers.get("X-Client-ID") || "").trim();
  const ua = (request.headers.get("User-Agent") || "").trim();
  const platform = (request.headers.get("X-Platform-Link") || "").trim();
  let client = "";
  if (clientHeader) {
    if (!CLIENT_RE.test(clientHeader)) {
      return { ok: false, status: 400, error: "Invalid X-Client-ID header. Use 1 to 128 letters, numbers, spaces, dots, dashes, underscores or slashes." };
    }
    client = clientHeader;
  } else {
    if (!ua) {
      return { ok: false, status: 401, error: "Missing client ID. Send a User-Agent header or an X-Client-ID header." };
    }
    if (ua.length > 256 || /[\x00-\x1f\x7f]/.test(ua)) {
      return { ok: false, status: 400, error: "Invalid User-Agent header. Keep it under 256 printable characters." };
    }
    client = ua;
  }
  if (!platform) {
    return { ok: false, status: 400, error: "Missing X-Platform-Link header. Send a link to your website, app, or app store page." };
  }
  if (platform.length > 500 || !PLATFORM_LINK_RE.test(platform)) {
    return { ok: false, status: 400, error: "Invalid X-Platform-Link header. Send a link like https://example.com or a domain name." };
  }
  return { ok: true, client: client, platform: platform };
}

const TIDAL_CLIENT_ID = "lw3vR6GE1vtNBsjv";
const TIDAL_CLIENT_SECRET = "Y8tIpqKJxs9BEIwYr0I9bSbMWDsogXJx9LaN3mCHwD4=";
async function getTidalToken() {
  let res;
  try {
    res = await fetch("https://auth.tidal.com/v1/oauth2/token", {
      method: "POST",
      headers: {
        Authorization: "Basic " + btoa(TIDAL_CLIENT_ID + ":" + TIDAL_CLIENT_SECRET),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
  } catch (err) {
    return null;
  }
  if (!res.ok) return null;

  let data;
  try {
    data = await res.json();
  } catch (err) {
    return null;
  }
  if (!data || !data.access_token) return null;

  return data.access_token;
}

function parseIsoDuration(value) {
  if (!value) return 0;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(String(value));
  if (!m) return 0;
  return Math.round(Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0));
}

async function tidalTrack(isrc) {
  const token = await getTidalToken();
  if (!token) {
    return jsonError(502, "Could not get a TIDAL token.");
  }

  const apiUrl = `https://openapi.tidal.com/v2/tracks?filter%5Bisrc%5D=${encodeURIComponent(isrc)}&countryCode=US&include=artists,albums,albums.coverArt`;
  let upstream;
  try {
    upstream = await fetch(apiUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.api+json",
      },
    });
  } catch (err) {
    return jsonError(502, `Could not reach TIDAL: ${err.message}`);
  }

  if (upstream.status === 401) {
    return jsonError(502, "TIDAL rejected the access token.");
  }
  if (!upstream.ok) {
    return jsonError(502, `TIDAL returned HTTP ${upstream.status}.`);
  }

  let data;
  try {
    data = await upstream.json();
  } catch (err) {
    return jsonError(502, "TIDAL returned invalid JSON.");
  }

  const items = data && Array.isArray(data.data) ? data.data : [];
  if (!items.length) {
    return jsonError(404, `No TIDAL track found for ISRC ${isrc}.`);
  }

  const tr = items[0];
  const attr = tr.attributes || {};
  const byId = new Map();
  for (const inc of Array.isArray(data.included) ? data.included : []) {
    if (inc && inc.type && inc.id != null) byId.set(inc.type + ":" + inc.id, inc);
  }

  const rel = tr.relationships || {};
  const artists = [];
  for (const a of rel.artists && Array.isArray(rel.artists.data) ? rel.artists.data : []) {
    const inc = byId.get("artists:" + a.id);
    if (inc && inc.attributes && inc.attributes.name) artists.push(inc.attributes.name);
  }

  const albumIds = rel.albums && Array.isArray(rel.albums.data) ? rel.albums.data : [];
  const album = albumIds.length ? byId.get("albums:" + albumIds[0].id) : null;
  const albumAttr = album && album.attributes ? album.attributes : {};

  let cover = "";
  const artIds = album && album.relationships && album.relationships.coverArt && Array.isArray(album.relationships.coverArt.data) ? album.relationships.coverArt.data : [];
  if (artIds.length) {
    const art = byId.get("artworks:" + artIds[0].id);
    const files = art && art.attributes && Array.isArray(art.attributes.files) ? art.attributes.files : [];
    let best = "";
    for (const f of files) {
      if (!f || !f.href) continue;
      const w = f.meta && f.meta.width ? f.meta.width : 0;
      if (w === 320) { best = f.href; break; }
      if (!best && (w === 640 || w === 480 || w === 750)) best = f.href;
    }
    cover = best || (files[0] && files[0].href) || "";
  }

  let link = "";
  for (const l of Array.isArray(attr.externalLinks) ? attr.externalLinks : []) {
    if (l && l.href && l.meta && l.meta.type === "TIDAL_SHARING") {
      link = l.href;
      break;
    }
  }
  if (!link) link = "https://tidal.com/browse/track/" + tr.id;

  const out = {
    source: "tidal",
    id: tr.id,
    isrc: attr.isrc || isrc,
    title: attr.title || "",
    artist: artists.join(", "),
    album: albumAttr.title || "",
    duration: parseIsoDuration(attr.duration),
    release_date: albumAttr.releaseDate || "",
    explicit: !!attr.explicit,
    link: link,
    cover: cover,
  };

  return new Response(JSON.stringify(out), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-ISRC": isrc,
    },
  });
}

async function deezerTrack(isrc) {
  let upstream;
  try {
    upstream = await fetch(`https://api.deezer.com/track/isrc:${isrc}`);
  } catch (err) {
    return jsonError(502, `Could not reach Deezer: ${err.message}`);
  }

  if (upstream.status === 404) {
    return jsonError(404, `No Deezer track found for ISRC ${isrc}.`);
  }
  if (!upstream.ok) {
    return jsonError(502, `Deezer returned HTTP ${upstream.status}.`);
  }

  let data;
  try {
    data = await upstream.json();
  } catch (err) {
    return jsonError(502, "Deezer returned invalid JSON.");
  }

  if (!data || data.error || !data.id) {
    return jsonError(404, `No Deezer track found for ISRC ${isrc}.`);
  }

  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-ISRC": isrc,
    },
  });
}

const INDEX_URL = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/index.json`;

async function readIndexFile() {
  let upstream;
  try {
    upstream = await fetch(INDEX_URL + "?t=" + Date.now(), {
      headers: { "Cache-Control": "no-cache" },
    });
  } catch (err) {
    return { error: jsonError(502, `Could not reach the repo: ${err.message}`) };
  }
  if (upstream.status === 404) {
    return { error: jsonError(404, "index.json was not found in the repo.") };
  }
  if (!upstream.ok) {
    return { error: jsonError(502, `Repo returned HTTP ${upstream.status}.`) };
  }
  let text;
  try {
    text = await upstream.text();
  } catch (err) {
    return { error: jsonError(502, "Could not read index.json.") };
  }
  return { text };
}

async function readIndexResponse() {
  const idx = await readIndexFile();
  if (idx.error) return idx.error;
  return new Response(idx.text, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function readSearchSource() {
  const url = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/search-index.json`;
  try {
    const res = await fetch(url + "?t=" + Date.now(), { headers: { "Cache-Control": "no-cache" } });
    if (res.ok) {
      const text = await res.text();
      const data = JSON.parse(text);
      const tracks = data && Array.isArray(data.tracks) ? data.tracks : [];
      return { tracks, compact: true };
    }
  } catch (err) {}
  const idx = await readIndexFile();
  if (idx.error) return idx;
  try {
    const data = JSON.parse(idx.text);
    return { tracks: data && Array.isArray(data.tracks) ? data.tracks : [], compact: false };
  } catch (err) {
    return { error: jsonError(502, "index.json in the repo is not valid JSON.") };
  }
}

function searchHay(entry) {
  const parts = [];
  const keys = ["isrc", "track_id", "title", "artist", "album", "label", "album_artist", "composers", "lyricists", "producers", "publisher", "copyright", "language", "release_date", "release_type", "source", "key", "sync_type", "tags"];
  for (const key of keys) {
    const value = entry[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) parts.push(value.join(" "));
    else if (typeof value === "object") parts.push(JSON.stringify(value));
    else parts.push(String(value));
  }
  if (entry.links && typeof entry.links === "object") {
    parts.push(Object.keys(entry.links).join(" "), Object.values(entry.links).join(" "));
  }
  if (entry.extra && typeof entry.extra === "object") {
    parts.push(Object.keys(entry.extra).join(" "), Object.values(entry.extra).join(" "));
  }
  return parts.join(" ").toLowerCase();
}

async function searchIndex(q, limitRaw, offsetRaw) {
  const query = String(q || "").trim();
  if (!query) return jsonError(400, "Missing the q query parameter.");
  if (query.length > 200) return jsonError(400, "Search text is too long. Keep q under 200 characters.");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length > 12) return jsonError(400, "Too many search words. Use 12 words or less.");
  let limit = parseInt(limitRaw, 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 50;
  if (limit > 100) limit = 100;
  let offset = parseInt(offsetRaw, 10);
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  const src = await readSearchSource();
  if (src.error) return src.error;
  const tracks = src.tracks;
  const hits = [];
  for (const entry of tracks) {
    if (!entry || typeof entry !== "object") continue;
    const hay = searchHay(entry);
    if (!words.every(function (w) { return hay.includes(w); })) continue;
    let score = 0;
    const title = String(entry.title || "").toLowerCase();
    const artist = String(entry.artist || "").toLowerCase();
    const isrc = String(entry.isrc || "").toLowerCase();
    if (isrc === query.toLowerCase()) score += 100;
    if (title === query.toLowerCase()) score += 60;
    if (artist === query.toLowerCase()) score += 40;
    if (title.includes(query.toLowerCase())) score += 20;
    if (artist.includes(query.toLowerCase())) score += 10;
    hits.push({ score, entry });
  }
  hits.sort(function (a, b) { return b.score - a.score; });
  const total = hits.length;
  const page = hits.slice(offset, offset + limit).map(function (h) { return h.entry; });
  return new Response(JSON.stringify({ query: query, count: total, limit: limit, offset: offset, tracks: page }), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function resolveTrackId(id) {
  if (!id.startsWith("KURO-")) return id;
  const idx = await readIndexFile();
  if (idx.error || !idx.text) return id;
  let data;
  try {
    data = JSON.parse(idx.text);
  } catch (err) {
    return id;
  }
  const tracks = data && Array.isArray(data.tracks) ? data.tracks : [];
  for (const entry of tracks) {
    if (!entry || typeof entry !== "object") continue;
    const tid = String(entry.track_id || "").trim().toUpperCase();
    if (tid !== id) continue;
    const isrc = String(entry.isrc || "").trim().toUpperCase();
    if (ISRC_RE.test(isrc)) return isrc;
  }
  return id;
}

const TTML_NS = "http://www.w3.org/ns/ttml";
const XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;
const META_KEYS = new Set(["title", "artist", "label", "album", "album_artist", "duration_ms", "source", "instrumental", "explicit", "sync_type", "bpm", "key", "time_signature", "language", "bitrate_kbps", "preview_url", "file_format", "composers", "lyricists", "producers", "publisher", "copyright", "release_date", "release_country", "release_type", "upc", "iswc", "catalog_number", "tags", "links", "extra"]);
const RELEASE_TYPES = new Set(["single", "ep", "album", "compilation", "live", "soundtrack", "other"]);
const URL_RE = /^https?:\/\/\S+$/;

function decodeXmlText(raw) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf("&", i);
    if (amp < 0) { out += raw.slice(i); break; }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi < 0) throw new Error("unclosed XML entity");
    const ent = raw.slice(amp + 1, semi);
    if (ent === "amp") out += "&";
    else if (ent === "lt") out += "<";
    else if (ent === "gt") out += ">";
    else if (ent === "quot") out += '"';
    else if (ent === "apos") out += "'";
    else if (/^#\d+$/.test(ent)) {
      const cp = Number(ent.slice(1));
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) throw new Error("bad character reference");
      out += String.fromCodePoint(cp);
    } else if (/^#x[0-9a-fA-F]+$/.test(ent)) {
      const cp = parseInt(ent.slice(2), 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) throw new Error("bad character reference");
      out += String.fromCodePoint(cp);
    } else throw new Error("unknown XML entity &" + ent + ";");
    i = semi + 1;
  }
  return out;
}

function parseXml(text) {
  if (typeof text !== "string") throw new Error("XML must be text");
  const s = text.replace(/^\uFEFF/, "");
  if (!s.trim()) throw new Error("empty XML document");
  let i = 0;
  let root = null;
  const stack = [];
  while (i < s.length) {
    if (s[i] === "<") {
      if (s.startsWith("<!--", i)) {
        const e = s.indexOf("-->", i + 4);
        if (e < 0) throw new Error("unclosed XML comment");
        i = e + 3;
        continue;
      }
      if (s.startsWith("<?", i)) {
        const e = s.indexOf("?>", i + 2);
        if (e < 0) throw new Error("unclosed processing instruction");
        i = e + 2;
        continue;
      }
      if (s.startsWith("<![CDATA[", i)) {
        const e = s.indexOf("]]>", i + 9);
        if (e < 0) throw new Error("unclosed CDATA");
        if (!stack.length) throw new Error("CDATA outside the root element");
        stack[stack.length - 1].text += s.slice(i + 9, e);
        i = e + 3;
        continue;
      }
      if (s.startsWith("<!", i)) throw new Error("DOCTYPE and declarations are not allowed");
      if (s.startsWith("</", i)) {
        const e = s.indexOf(">", i + 2);
        if (e < 0) throw new Error("unclosed end tag");
        const name = s.slice(i + 2, e).trim();
        if (!XML_NAME_RE.test(name)) throw new Error("invalid end tag name");
        if (!stack.length) throw new Error("unexpected end tag </" + name + ">");
        const open = stack.pop();
        if (open.name !== name) throw new Error("end tag </" + name + "> does not match <" + open.name + ">");
        i = e + 1;
        continue;
      }
      const nm = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?/.exec(s.slice(i + 1));
      if (!nm) throw new Error("invalid start tag near character " + i);
      const name = nm[0];
      let j = i + 1 + name.length;
      const attrs = Object.create(null);
      let selfClose = false;
      let closed = false;
      while (j < s.length) {
        while (j < s.length && /\s/.test(s[j])) j++;
        if (s[j] === ">") { j++; closed = true; break; }
        if (s[j] === "/" && s[j + 1] === ">") { j += 2; selfClose = true; closed = true; break; }
        const am = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?/.exec(s.slice(j));
        if (!am) throw new Error("invalid attribute in <" + name + ">");
        const aname = am[0];
        j += aname.length;
        while (j < s.length && /\s/.test(s[j])) j++;
        if (s[j] !== "=") throw new Error("attribute " + aname + " has no value");
        j++;
        while (j < s.length && /\s/.test(s[j])) j++;
        const q = s[j];
        if (q !== '"' && q !== "'") throw new Error("attribute " + aname + " must be quoted");
        const qe = s.indexOf(q, j + 1);
        if (qe < 0) throw new Error("unclosed attribute " + aname);
        const rawVal = s.slice(j + 1, qe);
        if (rawVal.includes("<")) throw new Error("attribute " + aname + " contains <");
        if (aname in attrs) throw new Error("duplicate attribute " + aname);
        attrs[aname] = decodeXmlText(rawVal);
        j = qe + 1;
      }
      if (!closed) throw new Error("unclosed start tag <" + name + ">");
      const node = { name, local: name.includes(":") ? name.split(":").pop() : name, attrs, kids: [], text: "" };
      if (stack.length) stack[stack.length - 1].kids.push(node);
      else if (root) throw new Error("multiple root elements");
      else root = node;
      if (!selfClose) stack.push(node);
      i = j;
      continue;
    }
    const next = s.indexOf("<", i);
    const raw = s.slice(i, next < 0 ? s.length : next);
    if (raw.includes("]]>")) throw new Error("]]> is not allowed in text");
    const val = decodeXmlText(raw);
    if (stack.length) stack[stack.length - 1].text += val;
    else if (val.trim()) throw new Error("text outside the root element");
    i = next < 0 ? s.length : next;
  }
  if (stack.length) throw new Error("unclosed element <" + stack[stack.length - 1].name + ">");
  if (!root) throw new Error("missing root element");
  return root;
}

function timestampMs(value) {
  if (typeof value !== "string") return null;
  const m = /^(\d{2,}):(\d{2}):(\d{2})\.(\d{3})$/.exec(value);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const se = Number(m[3]);
  const ms = Number(m[4]);
  if (mi > 59 || se > 59) return null;
  return ((h * 60 + mi) * 60 + se) * 1000 + ms;
}

function validateLyricsTtml(text) {
  const errors = [];
  let root;
  try {
    root = parseXml(text);
  } catch (err) {
    return { errors: ["XML is not well formed: " + err.message], lines: [], sync: "" };
  }
  if (root.local !== "tt") errors.push("The root element must be <tt>.");
  if (root.attrs.xmlns !== TTML_NS) errors.push('<tt> must declare xmlns="http://www.w3.org/ns/ttml".');
  const bodies = root.kids.filter(function (k) { return k.local === "body"; });
  if (bodies.length !== 1) errors.push("The TTML must have exactly one <body> element.");
  const body = bodies[0];
  if (!body) return { errors, lines: [], sync: "" };
  const ps = [];
  (function walk(node) {
    for (const k of node.kids) {
      if (k.local === "p") ps.push(k);
      walk(k);
    }
  })(body);
  if (!ps.length) errors.push("The lyrics have no <p> lines.");
  let prevEnd = -1;
  let split = 0;
  let joins = 0;
  const lines = [];
  function fullText(node) {
    let out = node.text;
    for (const k of node.kids) out += fullText(k);
    return out;
  }
  ps.forEach(function (p, idx) {
    const n = idx + 1;
    const pb = timestampMs(p.attrs.begin);
    const pe = timestampMs(p.attrs.end);
    if (pb === null) errors.push("Line " + n + ': <p> needs begin="HH:MM:SS.mmm".');
    if (pe === null) errors.push("Line " + n + ': <p> needs end="HH:MM:SS.mmm".');
    if (pb !== null && pe !== null) {
      if (pe <= pb) errors.push("Line " + n + ": end time must be after begin time.");
      prevEnd = pe;
    }
    if (p.text.trim()) errors.push("Line " + n + ": has text outside timed spans. Line-by-line lyrics are not allowed.");
    for (const k of p.kids) {
      if (k.local !== "span") errors.push("Line " + n + ": <p> may only contain timed <span> elements.");
    }
    const tops = p.kids.filter(function (k) { return k.local === "span"; });
    if (!tops.length) {
      errors.push("Line " + n + ": has no timed word or syllable spans. Line-by-line lyrics are not allowed.");
      return;
    }
    const all = [];
    (function collect(node) {
      for (const k of node.kids) {
        if (k.local === "span") {
          all.push(k);
          collect(k);
        } else {
          errors.push("Line " + n + ": <span> may only contain text and nested <span> elements.");
        }
      }
    })(p);
    let hasText = false;
    const leaves = [];
    all.forEach(function (sp, j) {
      if (sp.text.trim() && sp.kids.length) errors.push("Line " + n + ", span " + (j + 1) + ": has text outside timed child spans.");
      const b = timestampMs(sp.attrs.begin);
      const e = timestampMs(sp.attrs.end);
      if (b === null || e === null) {
        errors.push("Line " + n + ", span " + (j + 1) + ": needs begin and end times.");
        return;
      }
      if (e <= b) errors.push("Line " + n + ", span " + (j + 1) + ": end time must be after begin time.");
      if (pb !== null && b < pb) errors.push("Line " + n + ", span " + (j + 1) + ": starts before its line.");
      if (pe !== null && e > pe) errors.push("Line " + n + ", span " + (j + 1) + ": ends after its line.");
      const ft = fullText(sp);
      if (ft.trim()) hasText = true;
      if (!sp.kids.length) leaves.push(ft);
    });
    if (!hasText) errors.push("Line " + n + ": has no timed text spans.");
    let lineText = "";
    for (const t of tops) lineText += fullText(t);
    lines.push(lineText.trim());
    const nonEmpty = leaves.filter(function (t) { return t.length > 0; });
    for (let j = 1; j < nonEmpty.length; j++) {
      const prev = nonEmpty[j - 1];
      const cur = nonEmpty[j];
      joins += 1;
      if (!/\s$/.test(prev) && !/^\s/.test(cur)) split += 1;
    }
  });
  const sync = joins > 0 && split / joins >= 0.2 ? "syllable" : "word";
  return { errors, lines, sync };
}
function gzipBytes(text) {
  const input = new TextEncoder().encode(text);
  const stream = new Blob([input]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
}

async function gunzipBytes(bytes, maxBytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const r = await reader.read();
    if (r.done) break;
    size += r.value.length;
    if (size > maxBytes) {
      try { await reader.cancel(); } catch (err) {}
      throw new Error("Uncompressed data is too large.");
    }
    chunks.push(r.value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const clean = String(b64 || "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!clean || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) throw new Error("Invalid base64 data.");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function cleanText(value, max) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" && typeof value !== "number") return "";
  const s = String(value).trim();
  if (s.length > max) return null;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) return null;
  return s;
}

function validateMetadata(raw, id, hasArtwork, detectedSync) {
  const errors = [];
  const m = raw && typeof raw === "object" ? raw : {};
  for (const key of Object.keys(m)) {
    if (!META_KEYS.has(key)) errors.push("Unknown metadata field: " + key + ".");
  }
  function val(key, max) {
    const v = cleanText(m[key], max || 500);
    if (v === null) errors.push(key + " is invalid or too long.");
    return v || "";
  }
  function boolVal(key) {
    const v = m[key];
    if (v === undefined || v === null || v === "") return false;
    if (v === true || v === "true") return true;
    if (v === false || v === "false") return false;
    errors.push(key + " must be true or false.");
    return false;
  }
  const title = val("title", 300);
  const artist = val("artist", 300);
  const label = val("label", 300);
  if (!title) errors.push("title is required.");
  if (!artist) errors.push("artist is required.");
  if (!label) errors.push("label is required.");
  const durRaw = m.duration_ms;
  let duration = NaN;
  if (typeof durRaw === "number") duration = durRaw;
  else if (typeof durRaw === "string" && /^\d+$/.test(durRaw.trim())) duration = Number(durRaw.trim());
  if (!Number.isFinite(duration) || !Number.isInteger(duration) || duration <= 0) errors.push("duration_ms must be a positive whole number.");
  const source = val("source", 120);
  if (!source) errors.push("source is required.");
  const instrumental = boolVal("instrumental");
  const explicit = boolVal("explicit");
  let syncType = val("sync_type", 20);
  if (!syncType) syncType = detectedSync;
  if (syncType !== "word" && syncType !== "syllable") errors.push("sync_type must be word or syllable. Line-by-line lyrics are not allowed.");
  else if (detectedSync && syncType !== detectedSync) errors.push("Lyrics look " + detectedSync + "-by-" + detectedSync + ", but sync_type is " + syncType + ".");
  const out = {
    title, artist, label, duration_ms: duration, source, instrumental, explicit, sync_type: syncType,
    album: val("album", 300), album_artist: val("album_artist", 300),
    composers: val("composers", 1000), lyricists: val("lyricists", 1000), producers: val("producers", 1000),
    publisher: val("publisher", 300), copyright: val("copyright", 1000),
    bpm: val("bpm", 20), key: val("key", 40), time_signature: val("time_signature", 10),
    language: val("language", 40), bitrate_kbps: val("bitrate_kbps", 20), preview_url: val("preview_url", 500),
    file_format: val("file_format", 40), release_date: val("release_date", 20), release_country: val("release_country", 10),
    release_type: val("release_type", 30), upc: val("upc", 20), iswc: val("iswc", 30), catalog_number: val("catalog_number", 120),
    tags: [], links: [], extra: [],
  };
  if (out.bpm && (!/^\d+(?:\.\d+)?$/.test(out.bpm) || Number(out.bpm) <= 0)) errors.push("bpm must be a positive number.");
  if (out.time_signature && !/^\d{1,2}\/\d{1,2}$/.test(out.time_signature)) errors.push("time_signature should look like 4/4.");
  if (out.language && !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(out.language)) errors.push("language should be a code like en or pt-BR.");
  if (out.bitrate_kbps && (!/^\d+$/.test(out.bitrate_kbps) || Number(out.bitrate_kbps) <= 0)) errors.push("bitrate_kbps must be a positive whole number.");
  if (out.preview_url && !URL_RE.test(out.preview_url)) errors.push("preview_url must start with http:// or https://.");
  if (out.release_date && !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(out.release_date)) errors.push("release_date should look like 2020, 2020-03 or 2020-03-06.");
  if (out.release_country && !/^[A-Za-z]{2}$/.test(out.release_country)) errors.push("release_country must be a two-letter code like US.");
  if (out.release_type && !RELEASE_TYPES.has(out.release_type)) errors.push("release_type must be one of: " + Array.from(RELEASE_TYPES).sort().join(", ") + ".");
  if (out.upc && !/^\d{12,14}$/.test(out.upc)) errors.push("upc must be 12 to 14 digits.");
  if (out.iswc && !/^T-?\d{9}-?\d$/.test(out.iswc)) errors.push("iswc should look like T-123456789-0.");
  const rawTags = m.tags;
  if (rawTags !== undefined && rawTags !== null && rawTags !== "") {
    const list = Array.isArray(rawTags) ? rawTags : (typeof rawTags === "string" ? rawTags.split(",") : null);
    if (!list) errors.push("tags must be a list of words.");
    else {
      if (list.length > 30) errors.push("Use 30 tags or less.");
      for (const t of list) {
        const tv = cleanText(t, 60);
        if (tv === null) { errors.push("A tag is invalid or too long."); continue; }
        if (!tv) continue;
        out.tags.push(tv);
      }
    }
  }
  if (m.links !== undefined && m.links !== null) {
    if (typeof m.links !== "object" || Array.isArray(m.links)) errors.push("links must be an object like {\"Genius\": \"https://...\"}.");
    else {
      const entries = Object.entries(m.links);
      if (entries.length > 20) errors.push("Use 20 links or less.");
      for (const pair of entries) {
        const name = cleanText(pair[0], 60);
        const url = cleanText(pair[1], 500);
        if (!name) errors.push("A link has no name.");
        else if (!url || !URL_RE.test(url)) errors.push("links." + name + " must start with http:// or https://.");
        else out.links.push([name, url]);
      }
    }
  }
  if (m.extra !== undefined && m.extra !== null) {
    if (typeof m.extra !== "object" || Array.isArray(m.extra)) errors.push("extra must be an object like {\"Mood\": \"dark\"}.");
    else {
      const entries = Object.entries(m.extra);
      if (entries.length > 20) errors.push("Use 20 extra fields or less.");
      for (const pair of entries) {
        const name = cleanText(pair[0], 60);
        const value = cleanText(pair[1], 500);
        if (!name) errors.push("An extra field has no name.");
        else if (!value) errors.push("extra." + name + " is empty or invalid.");
        else out.extra.push([name, value]);
      }
    }
  }
  return { errors, metadata: out, hasArtwork: !!hasArtwork };
}

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function buildInfoXml(id, meta, hasArtwork) {
  const esc = xmlEscape;
  const out = [];
  const trackId = id.startsWith("KURO-") ? id : "";
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push("<track isrc=\"" + esc(id) + "\"" + (trackId ? " track_id=\"" + esc(trackId) + "\"" : "") + ">");
  out.push("  <flags>");
  out.push("    <has_lyrics>true</has_lyrics>");
  out.push("    <has_artwork>" + (hasArtwork ? "true" : "false") + "</has_artwork>");
  out.push("    <instrumental>" + (meta.instrumental ? "true" : "false") + "</instrumental>");
  out.push("    <explicit>" + (meta.explicit ? "true" : "false") + "</explicit>");
  out.push("    <sync_type>" + esc(meta.sync_type) + "</sync_type>");
  out.push("  </flags>");
  out.push("  <media>");
  out.push("    <duration_ms>" + meta.duration_ms + "</duration_ms>");
  out.push("    <source>" + esc(meta.source) + "</source>");
  for (const key of ["bpm", "key", "time_signature", "language", "bitrate_kbps", "preview_url", "file_format"]) {
    if (meta[key]) out.push("    <" + key + ">" + esc(meta[key]) + "</" + key + ">");
  }
  out.push("  </media>");
  out.push("  <credits>");
  out.push("    <title>" + esc(meta.title) + "</title>");
  out.push("    <artist>" + esc(meta.artist) + "</artist>");
  out.push("    <label>" + esc(meta.label) + "</label>");
  for (const key of ["album", "album_artist", "composers", "lyricists", "producers", "publisher", "copyright"]) {
    if (meta[key]) out.push("    <" + key + ">" + esc(meta[key]) + "</" + key + ">");
  }
  out.push("  </credits>");
  const releaseKeys = [["date", meta.release_date], ["country", meta.release_country], ["type", meta.release_type], ["upc", meta.upc], ["iswc", meta.iswc], ["catalog_number", meta.catalog_number]].filter(function (p) { return p[1]; });
  if (releaseKeys.length) {
    out.push("  <release>");
    for (const p of releaseKeys) out.push("    <" + p[0] + ">" + esc(p[1]) + "</" + p[0] + ">");
    out.push("  </release>");
  }
  if (meta.tags.length) {
    out.push("  <tags>");
    for (const t of meta.tags) out.push("    <tag>" + esc(t) + "</tag>");
    out.push("  </tags>");
  }
  if (meta.links.length) {
    out.push("  <links>");
    for (const p of meta.links) out.push("    <link name=\"" + esc(p[0]) + "\">" + esc(p[1]) + "</link>");
    out.push("  </links>");
  }
  if (meta.extra.length) {
    out.push("  <extra>");
    for (const p of meta.extra) out.push("    <field name=\"" + esc(p[0]) + "\">" + esc(p[1]) + "</field>");
    out.push("  </extra>");
  }
  out.push("</track>");
  return out.join("\n") + "\n";
}

async function githubRequest(url, token, method, body) {
  const headers = {
    Authorization: "Bearer " + token,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "kuro-db-worker",
  };
  if (body) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(url, { method: method || "GET", headers, body: body ? JSON.stringify(body) : undefined });
  } catch (err) {
    return { ok: false, status: 502, message: "Could not reach GitHub: " + err.message };
  }
  let data = null;
  try { data = await res.json(); } catch (err) {}
  return { ok: res.ok, status: res.status, data, message: data && data.message ? data.message : "" };
}

async function commitFiles(token, files, message) {
  const base = "https://api.github.com/repos/" + REPO;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ref = await githubRequest(base + "/git/ref/heads/" + BRANCH, token);
    if (!ref.ok || !ref.data || !ref.data.object) return { ok: false, status: 502, error: "GitHub ref error: " + (ref.message || ref.status) };
    const headSha = ref.data.object.sha;
    const commit = await githubRequest(base + "/git/commits/" + headSha, token);
    if (!commit.ok || !commit.data || !commit.data.tree) return { ok: false, status: 502, error: "GitHub commit error: " + (commit.message || commit.status) };
    const tree = [];
    for (const f of files) {
      const blob = await githubRequest(base + "/git/blobs", token, "POST", { content: bytesToBase64(f.bytes), encoding: "base64" });
      if (!blob.ok || !blob.data) return { ok: false, status: 502, error: "GitHub blob error: " + (blob.message || blob.status) };
      tree.push({ path: f.path, mode: "100644", type: "blob", sha: blob.data.sha });
    }
    const newTree = await githubRequest(base + "/git/trees", token, "POST", { base_tree: commit.data.tree.sha, tree });
    if (!newTree.ok || !newTree.data) return { ok: false, status: 502, error: "GitHub tree error: " + (newTree.message || newTree.status) };
    const newCommit = await githubRequest(base + "/git/commits", token, "POST", { message, tree: newTree.data.sha, parents: [headSha] });
    if (!newCommit.ok || !newCommit.data) return { ok: false, status: 502, error: "GitHub commit error: " + (newCommit.message || newCommit.status) };
    const upd = await githubRequest(base + "/git/refs/heads/" + BRANCH, token, "PATCH", { sha: newCommit.data.sha, force: false });
    if (upd.ok) return { ok: true, commit: newCommit.data.sha };
    if (attempt === 1 || upd.status !== 422) return { ok: false, status: 502, error: "GitHub write error: " + (upd.message || upd.status) };
  }
  return { ok: false, status: 502, error: "GitHub write failed." };
}

async function updateTrackLyrics(token, existingEntry, id, ttml, lyricsText) {
  const existingIsrc = String(existingEntry.isrc || id).trim().toUpperCase();
  const file = await fetchRepoText("info/" + existingIsrc + ".xml.gz");
  if (file.status === 404) return jsonError(404, "No track info found for ISRC " + id + ". Try search.");
  if (file.status !== 200) return jsonError(502, file.message || ("Lyrics repo returned HTTP " + file.status + "."));
  let infoXml;
  try {
    const gunzip = file.res.body.pipeThrough(new DecompressionStream("gzip"));
    infoXml = await new Response(gunzip).text();
  } catch (err) {
    return jsonError(502, "Stored info for " + id + " is not valid gzip: " + err.message);
  }
  const syncMatch = /<sync_type>\s*([^<]+?)\s*<\/sync_type>/i.exec(infoXml);
  const existingSync = syncMatch ? syncMatch[1].trim().toLowerCase() : "";
  const submittedSync = ttml.sync;
  if (existingSync === "word" && submittedSync === "word") {
    return jsonError(409, "Track " + existingIsrc + " already has word timing. Send syllable timing to upgrade it.");
  }
  if (existingSync === "syllable" && submittedSync === "word") {
    return jsonError(409, "Word upload targets a track with syllable timing.");
  }
  if (!/<has_lyrics>[^<]*<\/has_lyrics>/i.test(infoXml) || !/<sync_type>[^<]*<\/sync_type>/i.test(infoXml)) {
    return jsonError(502, "Track info for " + existingIsrc + " is missing its flags. Ask an admin to check info/" + existingIsrc + ".xml.gz.");
  }
  let newInfo = infoXml;
  newInfo = newInfo.replace(/<has_lyrics>[^<]*<\/has_lyrics>/i, "<has_lyrics>true</has_lyrics>");
  newInfo = newInfo.replace(/<sync_type>[^<]*<\/sync_type>/i, "<sync_type>" + submittedSync + "</sync_type>");
  if (/<instrumental>[^<]*<\/instrumental>/i.test(newInfo)) {
    newInfo = newInfo.replace(/<instrumental>[^<]*<\/instrumental>/i, "<instrumental>false</instrumental>");
  }
  let infoGz;
  let lyricsGz;
  try {
    infoGz = await gzipBytes(newInfo);
    lyricsGz = await gzipBytes(lyricsText);
  } catch (err) {
    return jsonError(500, "Could not compress files: " + err.message);
  }
  const files = [
    { path: "info/" + existingIsrc + ".xml.gz", bytes: infoGz },
    { path: "lyrics/" + existingIsrc + ".ttml.gz", bytes: lyricsGz },
  ];
  const commit = await commitFiles(token, files, "feat: update lyrics for " + existingIsrc + " (community submission)");
  if (!commit.ok) return jsonError(commit.status || 502, commit.error || "GitHub write failed.");
  return new Response(JSON.stringify({
    ok: true,
    id: existingIsrc,
    updated: "lyrics",
    commit: commit.commit,
    files: files.map(function (f) { return f.path; }),
    message: "Lyrics published. The validation workflow will update index.json and info files.",
  }), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function submitTrack(request, env) {
  const token = env && typeof env.GITHUB_AUTH === "string" ? env.GITHUB_AUTH.trim() : "";
  if (!token) return jsonError(503, "Submissions are not enabled on this mirror. Set GITHUB_AUTH on the Worker.");
  let raw;
  try {
    raw = await request.json();
  } catch (err) {
    return jsonError(400, "Body must be valid JSON.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return jsonError(400, "Body must be a JSON object.");
  const rawId = String(raw.id || raw.isrc || "").trim().toUpperCase();
  if (rawId.startsWith("KURO-")) return jsonError(400, "Do not send a KURO track ID. Send an ISRC, or leave id blank and the workflow assigns a KURO ID.");
  if (rawId && !ISRC_ONLY_RE.test(rawId)) return jsonError(400, "id must be an ISRC like USJAY0900287, or leave it blank to get a KURO ID.");
  const id = rawId;
  const baseId = id || "addTrackId";
  const rawMeta = raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {};
  let lyricsText = "";
  if (typeof raw.lyrics_ttml === "string") {
    lyricsText = raw.lyrics_ttml;
  } else if (typeof raw.lyrics_ttml_gz_base64 === "string") {
    try {
      const bytes = base64ToBytes(raw.lyrics_ttml_gz_base64);
      lyricsText = new TextDecoder("utf-8", { fatal: true }).decode(await gunzipBytes(bytes, 5 * 1024 * 1024));
    } catch (err) {
      return jsonError(400, "lyrics_ttml_gz_base64 is not valid gzip TTML: " + err.message);
    }
  }
  if (!lyricsText.trim()) return jsonError(400, "lyrics_ttml is required. Send the lyrics as TTML XML text.");
  if (lyricsText.length > 5 * 1024 * 1024) return jsonError(400, "Lyrics file is too large.");
  const ttml = validateLyricsTtml(lyricsText);
  if (ttml.errors.length) return jsonError(422, "Lyrics TTML validation failed: " + ttml.errors.slice(0, 8).join(" "));
  if (id) {
    const idxExisting = await readIndexFile();
    if (idxExisting.error) return idxExisting.error;
    try {
      const data = JSON.parse(idxExisting.text);
      const tracks = data && Array.isArray(data.tracks) ? data.tracks : [];
      let existing = null;
      for (const entry of tracks) {
        if (!entry || typeof entry !== "object") continue;
        const eIsrc = String(entry.isrc || "").trim().toUpperCase();
        const eTid = String(entry.track_id || "").trim().toUpperCase();
        if (eIsrc === id || eTid === id) {
          existing = entry;
          break;
        }
      }
      if (existing) return updateTrackLyrics(token, existing, id, ttml, lyricsText);
    } catch (err) {
      return jsonError(502, "index.json in the repo is not valid JSON.");
    }
  }
  if (typeof raw.artwork_jpeg_base64 !== "string" || !raw.artwork_jpeg_base64.trim()) {
    return jsonError(400, "artwork_jpeg_base64 is required. Send the cover artwork as a base64 JPEG.");
  }
  let artworkBytes;
  try {
    artworkBytes = base64ToBytes(raw.artwork_jpeg_base64);
  } catch (err) {
    return jsonError(400, "artwork_jpeg_base64 is invalid: " + err.message);
  }
  if (artworkBytes.length < 4 || artworkBytes[0] !== 0xff || artworkBytes[1] !== 0xd8 || artworkBytes[2] !== 0xff) {
    return jsonError(422, "Artwork must be a JPEG file.");
  }
  if (artworkBytes[artworkBytes.length - 2] !== 0xff || artworkBytes[artworkBytes.length - 1] !== 0xd9) {
    return jsonError(422, "Artwork JPEG is incomplete: it must end with the JPEG end marker.");
  }
  const metaCheck = validateMetadata(rawMeta, id, !!artworkBytes, ttml.sync);
  if (metaCheck.errors.length) return jsonError(422, "Metadata validation failed: " + metaCheck.errors.slice(0, 8).join(" "));
  const meta = metaCheck.metadata;
  if (!id) {
    const pending = await fetchRepoText("info/addTrackId.xml.gz");
    if (pending.status === 200) return jsonError(409, "A submission without an ID is already waiting. Wait for the workflow to finish, then try again.");
    if (pending.status !== 404) return jsonError(502, pending.message || "Could not check pending submissions.");
  }
  const infoXml = buildInfoXml(baseId, meta, !!artworkBytes);
  let infoGz;
  let lyricsGz;
  try {
    infoGz = await gzipBytes(infoXml);
    lyricsGz = await gzipBytes(lyricsText);
  } catch (err) {
    return jsonError(500, "Could not compress files: " + err.message);
  }
  const files = [
    { path: "info/" + baseId + ".xml.gz", bytes: infoGz },
    { path: "lyrics/" + baseId + ".ttml.gz", bytes: lyricsGz },
  ];
  files.push({ path: "artwork/" + baseId + ".jpeg", bytes: artworkBytes });
  const commit = await commitFiles(token, files, "feat: add " + (id || meta.title) + " (community submission)");
  if (!commit.ok) return jsonError(commit.status || 502, commit.error || "GitHub write failed.");
  return new Response(JSON.stringify({
    ok: true,
    id: id || null,
    pending_id: !id,
    commit: commit.commit,
    files: files.map(function (f) { return f.path; }),
    message: id ? "Track submitted. The validation workflow will update index.json and info files." : "Track submitted. The validation workflow will assign a KURO ID and update index.json and info files.",
  }), {
    status: 201,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function fetchRepoText(path) {
  const rawUrl = "https://raw.githubusercontent.com/" + REPO + "/" + BRANCH + "/" + path;
  try {
    const res = await fetch(rawUrl + "?t=" + Date.now(), { headers: { "Cache-Control": "no-cache" } });
    if (res.status === 404) return { status: 404, message: "File not found." };
    if (!res.ok) return { status: 502, message: "Lyrics repo returned HTTP " + res.status + "." };
    return { status: 200, res };
  } catch (err) {
    return { status: 502, message: "Could not reach the lyrics repo: " + err.message };
  }
}

async function fetchLyricsForBatchItem(isrc) {
  const lookupId = await resolveTrackId(isrc);
  const file = await fetchRepoText("lyrics/" + lookupId + ".ttml.gz");
  if (file.status !== 200) {
    if (file.status === 404) {
      return { isrc: isrc, id: lookupId, ok: false, status: 404, error: "No lyrics found for ISRC " + isrc + ". Try search." };
    }
    return { isrc: isrc, id: lookupId, ok: false, status: 502, error: file.message || ("Lyrics repo returned HTTP " + file.status + ".") };
  }
  try {
    const gunzip = file.res.body.pipeThrough(new DecompressionStream("gzip"));
    const lyrics = await new Response(gunzip).text();
    return { isrc: isrc, id: lookupId, ok: true, lyrics: lyrics };
  } catch (err) {
    return { isrc: isrc, id: lookupId, ok: false, status: 502, error: "Stored file for " + isrc + " is not valid gzip: " + err.message };
  }
}

async function batchLyrics(request, url) {
  let rawItems = null;
  if (request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch (err) {
      return jsonError(400, "Body must be valid JSON.");
    }
    if (Array.isArray(body)) {
      rawItems = body;
    } else if (body && typeof body === "object") {
      rawItems = body.isrcs !== undefined ? body.isrcs : body.items;
      if (!Array.isArray(rawItems)) {
        return jsonError(400, "Send a JSON array or an object with an isrcs array, like {\"isrcs\":[\"QZHNC1933865\"]}.");
      }
    } else {
      return jsonError(400, "Send a JSON array or an object with an isrcs array.");
    }
  } else {
    const list = (url.searchParams.get("isrcs") || "").trim();
    if (list) rawItems = list.split(",");
    else rawItems = url.searchParams.getAll("isrc").filter(function (v) { return String(v || "").trim(); });
  }
  const items = (rawItems || []).map(function (v) { return String(v === undefined || v === null ? "" : v).trim().toUpperCase(); }).filter(Boolean);
  if (!items.length) {
    return jsonError(400, "Missing batch items. Send ?isrcs=ID1,ID2 or an isrcs array.");
  }
  if (items.length > 10) {
    return jsonError(400, "Too many batch items. Use 10 or fewer per request.");
  }
  for (const item of items) {
    if (!ISRC_RE.test(item)) {
      return jsonError(400, "Invalid ISRC or track ID in the batch: " + item.slice(0, 40) + ". Use an ISRC like QZHNC1933865 or a track ID like KURO-ABCD2345.");
    }
  }
  const results = await Promise.all(items.map(fetchLyricsForBatchItem));
  return new Response(JSON.stringify({ count: results.length, results: results }), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    if (request.method === "GET" && (path === "" || path === "/index.html")) {
      return new Response(FRONTEND_HTML, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (request.method !== "GET" && request.method !== "POST") {
      return jsonError(405, "Method not allowed. Use GET or POST.");
    }

    const ip = (request.headers.get("CF-Connecting-IP") || "").trim();
    const isApi = path === "/api/v1" || path.startsWith("/api/v1/");
    let client = "";
    if (isApi) {
      const limit = checkRateLimit(ip);
      if (!limit.ok) {
        return jsonError(429, "Too many requests. Wait " + limit.retry + " seconds and try again.", {
          "Retry-After": String(limit.retry),
        });
      }
      const who = checkClient(request);
      if (!who.ok) {
        return jsonError(who.status, who.error);
      }
      client = who.client;
      console.log(JSON.stringify({
        kind: "api",
        method: request.method,
        path: path,
        client: client,
        origin: (request.headers.get("Origin") || "").trim(),
        referer: (request.headers.get("Referer") || "").trim(),
        ip: ip || "",
      }));
    }

    if (path === "/health") {
      if (request.method !== "GET") {
        return jsonError(405, "Method not allowed. Use GET.");
      }
      return new Response(JSON.stringify({ ok: true, status: "ok", service: "kuro-db", time: new Date().toISOString() }), {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (request.method === "POST") {
      if (path === "/api/v1/get-lyrics/batch") {
        return batchLyrics(request, url);
      }
      if (path === "/api/v1/submit") {
        const lim = checkSubmitLimit(ip);
        if (!lim.ok) {
          return jsonError(429, "Submission limit reached. You can submit 5 tracks per hour per IP. Wait " + lim.retry + " seconds.", {
            "Retry-After": String(lim.retry),
          });
        }
        return submitTrack(request, env);
      }
      return jsonError(404, "Not found. POST to /api/v1/submit/.");
    }

    if (path === "/api/v1/deezer-track") {
      const isrc = (url.searchParams.get("isrc") || "").trim().toUpperCase();
      if (!isrc) {
        return jsonError(400, "Missing the isrc query parameter.");
      }
      if (!ISRC_RE.test(isrc)) {
        return jsonError(400, "Invalid ISRC or track ID. Use an ISRC like QZHNC1933865 or a track ID like KURO-ABCD2345.");
      }
      return deezerTrack(await resolveTrackId(isrc));
    }

    if (path === "/api/v1/tidal-track") {
      const isrc = (url.searchParams.get("isrc") || "").trim().toUpperCase();
      if (!isrc) {
        return jsonError(400, "Missing the isrc query parameter.");
      }
      if (!ISRC_RE.test(isrc)) {
        return jsonError(400, "Invalid ISRC or track ID. Use an ISRC like QZHNC1933865 or a track ID like KURO-ABCD2345.");
      }
      return tidalTrack(await resolveTrackId(isrc));
    }

    if (path === "/api/v1/read-index") {
      return readIndexResponse();
    }

    if (path === "/api/v1/get-lyrics/batch") {
      return batchLyrics(request, url);
    }

    if (path === "/api/v1/search-index") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) {
        return jsonError(400, "Missing the q query parameter.");
      }
      return searchIndex(q, url.searchParams.get("limit"), url.searchParams.get("offset"));
    }

    const route = ROUTES[path];
    if (!route) {
      return jsonError(404, "Not found. Use / for the frontend or these API routes: /api/v1/get-lyrics/, /api/v1/get-lyrics/batch/, /api/v1/get-info/, /api/v1/get-artwork/, /api/v1/search-index/, /api/v1/read-index/, /api/v1/deezer-track/, /api/v1/tidal-track/, /api/v1/submit/. Health check: /health/.");
    }

    const isrc = (url.searchParams.get("isrc") || "").trim().toUpperCase();
    if (!isrc) {
      return jsonError(400, "Missing the isrc query parameter.");
    }
    if (!ISRC_RE.test(isrc)) {
      return jsonError(400, "Invalid ISRC or track ID. Use an ISRC like QZHNC1933865 or a track ID like KURO-ABCD2345.");
    }

    const lookupId = await resolveTrackId(isrc);
    const file = await fetchRepoText(route.folder + "/" + lookupId + route.extension);
    if (file.status !== 200) {
      if (file.status === 404) {
        return jsonError(404, `No ${route.kind} found for ISRC ${isrc}.`);
      }
      return jsonError(502, file.message || `Lyrics repo returned HTTP ${file.status}.`);
    }

    const headers = {
      ...CORS_HEADERS,
      "Content-Type": route.contentType,
      "Content-Disposition": "inline",
      "Cache-Control": "no-store",
      "X-ISRC": lookupId,
    };

    if (!route.gunzip) {
      return new Response(file.res.body, { status: 200, headers });
    }

    let xml;
    try {
      const gunzip = file.res.body.pipeThrough(new DecompressionStream("gzip"));
      xml = await new Response(gunzip).text();
    } catch (err) {
      return jsonError(502, `Stored file for ${isrc} is not valid gzip: ${err.message}`);
    }

    return new Response(xml, { status: 200, headers });
  },
};
const FRONTEND_HTML    = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Kuro</title>\n<link rel=\"icon\" href=\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23232323'/%3E%3Ctext x='16' y='22' font-family='Arial' font-size='18' font-weight='700' text-anchor='middle' fill='%23f5f5f5'%3EK%3C/text%3E%3C/svg%3E\">\n<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\">\n<link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin>\n<link href=\"https://fonts.googleapis.com/css2?family=Google+Sans+Flex:wght@400;500;600;700&display=swap\" rel=\"stylesheet\">\n<link rel=\"stylesheet\" href=\"https://cdn.jsdelivr.net/npm/@applemusic-like-lyrics/core@0.7.2/dist/style.css\">\n<style>\n  :root {\n    --bg: #141414;\n    --panel: #1c1c1e;\n    --panel-2: #242426;\n    --border: #2e2e31;\n    --text: #f5f5f5;\n    --muted: #a1a1aa;\n  }\n  * { box-sizing: border-box; }\n  html, body { margin: 0; padding: 0; }\n  body {\n    background: var(--bg);\n    color: var(--text);\n    font-family: \"Google Sans Flex\", system-ui, -apple-system, \"Segoe UI\", sans-serif;\n    min-height: 100vh;\n    -webkit-font-smoothing: antialiased;\n  }\n  body.modal-open { overflow: hidden; }\n  button { font-family: inherit; }\n\n  .topbar {\n    position: fixed; top: 18px; right: 20px; z-index: 30;\n    display: flex; align-items: center; gap: 8px;\n  }\n  .top-btn {\n    display: inline-flex; align-items: center; justify-content: center; gap: 7px;\n    height: 36px; padding: 0 13px;\n    border-radius: 999px; border: 1px solid var(--border);\n    background: var(--panel); color: #d4d4d8;\n    font-size: 13px; font-weight: 500; text-decoration: none; cursor: pointer;\n    transition: background .15s, border-color .15s, color .15s;\n  }\n  .top-btn:hover { background: var(--panel-2); border-color: #3d3d42; color: var(--text); }\n  .top-btn svg { width: 16px; height: 16px; flex: none; }\n  .top-btn.icon-only { width: 36px; padding: 0; }\n\n  .home { width: min(860px, calc(100% - 40px)); margin: 0 auto; padding: 14vh 0 64px; }\n  .logo {\n    margin: 0 0 30px;\n    text-align: center;\n    font-family: \"Google Sans Flex\", system-ui, sans-serif;\n    font-size: clamp(48px, 8vw, 84px);\n    font-weight: 600;\n    letter-spacing: -0.04em;\n    line-height: 1;\n  }\n  .search {\n    display: flex; align-items: center; gap: 12px;\n    height: 56px; padding: 0 20px;\n    background: var(--panel);\n    border: 1px solid var(--border);\n    border-radius: 999px;\n    transition: border-color .15s, background .15s;\n  }\n  .search:focus-within { border-color: #4a4a4f; background: #202022; }\n  .search > svg { width: 20px; height: 20px; color: var(--muted); flex: none; }\n  .search input {\n    flex: 1; min-width: 0; height: 100%;\n    border: 0; outline: 0; background: transparent;\n    color: var(--text); font: inherit; font-size: 17px;\n  }\n  .search input::placeholder { color: #8a8a91; }\n  .search input::-webkit-search-cancel-button { display: none; }\n\n  .tracks {\n    margin-top: 24px;\n    display: flex;\n    flex-direction: column;\n    border-top: 1px solid var(--border);\n  }\n  .track {\n    display: flex; align-items: center; gap: 16px;\n    padding: 10px 12px;\n    background: transparent;\n    border: 0; border-bottom: 1px solid var(--border);\n    border-radius: 0;\n    color: inherit; text-align: left; cursor: pointer;\n    transition: background .15s;\n  }\n  .track:hover, .track:focus-visible { background: var(--panel); outline: none; }\n  .track-index {\n    width: 26px; flex: none; text-align: right;\n    font-size: 13px; color: #6b6b72; font-variant-numeric: tabular-nums;\n  }\n  .thumb { width: 48px; height: 48px; border-radius: 8px; object-fit: cover; flex: none; background: var(--panel-2); }\n  .thumb.fallback { display: flex; align-items: center; justify-content: center; color: #6b6b72; }\n  .thumb.fallback svg { width: 20px; height: 20px; }\n  .track-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }\n  .track-title { font-size: 15px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\n  .track-artist { font-size: 13px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\n  .track-side { display: flex; align-items: center; gap: 12px; flex: none; }\n  .src-badge {\n    padding: 2px 7px; border-radius: 6px;\n    font-size: 10px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase;\n    color: #a1a1aa; border: 1px solid #34343a; background: #212124;\n  }\n  .track-duration { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; min-width: 38px; text-align: right; }\n  .track-side svg { width: 16px; height: 16px; color: #5f5f66; }\n\n  .state {\n    padding: 40px 0;\n    display: flex; flex-direction: column; align-items: center; gap: 10px;\n    color: var(--muted); font-size: 15px; text-align: center;\n  }\n  .state svg { width: 22px; height: 22px; }\n  .retry {\n    margin-top: 4px; padding: 8px 16px;\n    border-radius: 999px; border: 1px solid var(--border);\n    background: var(--panel); color: var(--text);\n    font-size: 14px; cursor: pointer;\n  }\n  .retry:hover { background: var(--panel-2); }\n  @keyframes spin { to { transform: rotate(360deg); } }\n  .spin { animation: spin 1s linear infinite; }\n\n  .modal {\n    position: fixed; inset: 0; z-index: 50;\n    display: flex; align-items: center; justify-content: center;\n    padding: 24px;\n    background: rgba(8, 8, 9, .72);\n    backdrop-filter: blur(8px);\n  }\n  .modal[hidden] { display: none; }\n  .card {\n    position: relative;\n    display: grid;\n    grid-template-columns: 300px 250px minmax(0, 1fr);\n    gap: 28px;\n    width: min(1180px, 100%);\n    height: min(620px, calc(100vh - 48px));\n    padding: 28px;\n    background: var(--panel);\n    border: 1px solid var(--border);\n    border-radius: 22px;\n    box-shadow: 0 24px 80px rgba(0, 0, 0, .55);\n  }\n  .close {\n    position: absolute; top: -16px; right: -16px; z-index: 3;\n    width: 40px; height: 40px; padding: 0;\n    display: flex; align-items: center; justify-content: center;\n    border-radius: 50%;\n    background: #2a2a2d; border: 1px solid #3a3a3e; color: var(--text);\n    cursor: pointer;\n  }\n  .close:hover { background: #35353a; }\n  .close svg { width: 18px; height: 18px; }\n\n  .art-wrap { min-width: 0; display: flex; flex-direction: column; }\n  .art {\n    display: block; width: 100%; aspect-ratio: 1;\n    object-fit: cover; border-radius: 16px; background: var(--panel-2);\n  }\n  .art[hidden] { display: none; }\n  .art-fallback {\n    width: 100%; aspect-ratio: 1;\n    border-radius: 16px; background: var(--panel-2);\n    display: flex; align-items: center; justify-content: center;\n    color: #6b6b72;\n  }\n  .art-fallback[hidden] { display: none; }\n  .art-fallback svg { width: 64px; height: 64px; }\n\n  .info {\n    min-width: 0; display: flex; flex-direction: column; gap: 6px;\n    overflow-x: hidden; overflow-y: auto; padding: 0 6px 8px 0;\n    scrollbar-width: thin; scrollbar-color: #3a3a3e transparent;\n  }\n  .info h2 {\n    margin: 0; font-size: 26px; line-height: 1.15; font-weight: 600; letter-spacing: -0.02em;\n    overflow-wrap: anywhere;\n    display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;\n  }\n  .artist { margin: 0 0 8px; font-size: 16px; color: var(--muted); overflow-wrap: anywhere; }\n  .rows { display: flex; flex-direction: column; gap: 10px; margin-top: 6px; }\n  .row { display: flex; align-items: center; gap: 10px; font-size: 14px; color: #d4d4d8; min-width: 0; }\n  .row svg { width: 16px; height: 16px; color: #7c7c85; flex: none; }\n  .row span { min-width: 0; overflow-wrap: anywhere; }\n  .row.field { align-items: flex-start; padding-left: 0; font-size: 13.5px; gap: 5px; min-width: 0; }\n  .row.field svg { margin-top: 2px; }\n  .row.field .field-key { color: #8a8a91; flex: 0 1 auto; overflow-wrap: anywhere; }\n  .row.field .field-val { color: #d4d4d8; flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; word-break: break-word; }\n  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }\n  .chips.field-chips { padding-left: 21px; }\n  .chip {\n    display: inline-flex; align-items: center; max-width: 100%;\n    padding: 2px 8px; border-radius: 6px;\n    background: #2c2c30; border: 1px solid #3a3a3e;\n    font-size: 12px; color: #d4d4d8;\n    white-space: normal; overflow-wrap: anywhere; word-break: break-word;\n  }\n  #card-links-extra { display: flex; flex-direction: column; gap: 8px; }\n  #card-links-extra:empty { display: none; }\n  .pill {\n    display: inline-flex; align-items: center; padding: 2px 8px;\n    border-radius: 6px; background: #2c2c30; border: 1px solid #3a3a3e;\n    font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: #d4d4d8;\n  }\n  .card-links { margin-top: 16px; display: flex; flex-direction: column; gap: 8px; }\n  .ext-link {\n    display: flex; align-items: center; justify-content: center; gap: 8px;\n    height: 38px; padding: 0 14px;\n    border-radius: 999px; border: 1px solid #3a3a3e; background: #242426;\n    color: #e4e4e7; font-size: 13px; font-weight: 500; text-decoration: none;\n    transition: background .15s, border-color .15s, color .15s;\n  }\n  .ext-link:hover { background: #2d2d31; border-color: #4a4a4f; color: #ffffff; }\n  .ext-link svg { width: 15px; height: 15px; flex: none; }\n  .ext-link[hidden] { display: none; }\n  .note { margin: 8px 0 0; font-size: 13px; color: var(--muted); line-height: 1.4; }\n\n  .lyrics-col { min-width: 0; min-height: 0; display: flex; flex-direction: column; }\n  .lyrics-box {\n    position: relative; flex: 1; min-height: 0;\n    border-radius: 16px; background: #171719; overflow: hidden;\n    --amll-lp-color: #f5f5f5;\n    --amll-lp-font-size: clamp(18px, 1.8vw, 26px);\n  }\n  .amll-host { position: absolute; inset: 0; }\n  .amll-host [data-amll-role=\"line-wrapper\"] { cursor: pointer; }\n  .lyrics-status {\n    position: absolute; inset: 0;\n    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;\n    padding: 20px; text-align: center;\n    color: var(--muted); font-size: 14px; line-height: 1.4;\n  }\n  .lyrics-status[hidden] { display: none; }\n  .lyrics-status svg { width: 22px; height: 22px; }\n\n  .controls { display: flex; align-items: center; gap: 14px; margin-top: 14px; }\n  .controls[hidden] { display: none; }\n  .play-btn {\n    width: 46px; height: 46px; padding: 0; flex: none;\n    display: flex; align-items: center; justify-content: center;\n    border: 0; border-radius: 50%;\n    background: #f5f5f5; color: #141414; cursor: pointer;\n    box-shadow: 0 4px 16px rgba(0, 0, 0, .35);\n    transition: transform .1s, background .15s;\n  }\n  .play-btn:hover { transform: scale(1.06); background: #ffffff; }\n  .play-btn:active { transform: scale(.97); }\n  .play-btn svg { width: 22px; height: 22px; display: block; }\n  .time { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; flex: none; }\n  .seek {\n    -webkit-appearance: none; appearance: none;\n    flex: 1; min-width: 0; height: 4px; border-radius: 999px;\n    background: #3a3a3e; outline: none; cursor: pointer; margin: 0;\n  }\n  .seek::-webkit-slider-thumb {\n    -webkit-appearance: none; appearance: none;\n    width: 12px; height: 12px; border-radius: 50%;\n    background: #f5f5f5; border: 0; cursor: pointer;\n  }\n  .seek::-moz-range-thumb {\n    width: 12px; height: 12px; border-radius: 50%;\n    background: #f5f5f5; border: 0; cursor: pointer;\n  }\n  .seek::-moz-range-track { height: 4px; border-radius: 999px; background: #3a3a3e; }\n  .seek:focus-visible { outline: 2px solid #5f5f66; outline-offset: 4px; }\n\n  .api-card {\n    position: relative;\n    width: min(980px, 100%);\n    max-height: calc(100vh - 48px);\n    overflow-y: auto;\n    background: #161617;\n    border: 1px solid var(--border);\n    border-radius: 18px;\n    box-shadow: 0 24px 80px rgba(0, 0, 0, .55);\n  }\n  .api-close { top: 12px; right: 12px; width: 34px; height: 34px; }\n  .api-close svg { width: 16px; height: 16px; }\n  .api-head {\n    padding: 22px 26px 18px;\n    border-bottom: 1px solid var(--border);\n    background: #1b1b1d;\n    border-radius: 18px 18px 0 0;\n  }\n  .api-title-row { display: flex; align-items: center; gap: 10px; padding-right: 44px; flex-wrap: wrap; }\n  .api-title-row h2 { margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.02em; }\n  .api-ver { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 999px; background: #2f8f6b; color: #06120d; }\n  .api-oas { font-size: 11px; padding: 3px 8px; border-radius: 999px; background: #2a2a2d; border: 1px solid #3a3a3e; color: #a1a1aa; }\n  .api-desc { margin: 8px 0 14px; color: var(--muted); font-size: 14px; line-height: 1.45; }\n  .api-server { display: flex; align-items: center; gap: 10px; font-size: 13px; flex-wrap: wrap; }\n  .api-server + .api-server { margin-top: 8px; }\n  .api-auth input {\n    flex: 1; min-width: 200px; height: 30px; padding: 0 10px;\n    border-radius: 8px; border: 1px solid #35353a; background: #121213;\n    color: var(--text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; outline: none;\n  }\n  .api-auth input:focus { border-color: #2f8f6b; }\n  .api-server-label { color: var(--muted); }\n  .api-server code {\n    padding: 5px 10px; border-radius: 8px; background: #222225; border: 1px solid #323236;\n    color: #d4d4d8; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px;\n    white-space: pre-line;\n    overflow-wrap: anywhere;\n  }\n  .api-ops { padding: 18px 22px 24px; display: flex; flex-direction: column; gap: 12px; }\n  .api-errors { padding: 0 22px 24px; }\n  .api-errors h3 { margin: 0 0 10px; font-size: 14px; font-weight: 600; }\n  .api-errors .op-table { margin-bottom: 0; }\n  .api-errors .op-table td:first-child { white-space: nowrap; }\n  .api-note { font-size: 12.5px; color: #8f8f98; }\n  .op { border: 1px solid #2d3a34; border-left: 4px solid #2f8f6b; border-radius: 10px; background: #1a1c1b; overflow: hidden; }\n  .op-head {\n    display: flex; align-items: center; gap: 12px; width: 100%; padding: 11px 14px;\n    background: transparent; border: 0; color: inherit; cursor: pointer; text-align: left;\n  }\n  .op-head:hover { background: #202422; }\n  .op-method {\n    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\n    font-size: 11px; font-weight: 700; letter-spacing: .04em;\n    padding: 4px 8px; border-radius: 6px; background: #2f8f6b; color: #06120d; flex: none;\n  }\n  .op-path {\n    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\n    font-size: 13.5px; font-weight: 600; color: #f5f5f5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;\n  }\n  .op-summary { color: var(--muted); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; }\n  .op-chev { margin-left: auto; color: #8a8a91; display: flex; transition: transform .18s; flex: none; }\n  .op-chev svg { width: 16px; height: 16px; }\n  .op.open .op-chev { transform: rotate(180deg); }\n  .op-body { display: none; padding: 4px 16px 16px; border-top: 1px solid #26332d; }\n  .op.open .op-body { display: block; }\n  .op-desc { font-size: 13.5px; color: #c8c8ce; line-height: 1.5; margin: 12px 0; }\n  .op-table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-bottom: 14px; }\n  .op-table th { text-align: left; color: var(--muted); font-weight: 500; padding: 6px 8px; border-bottom: 1px solid #2a2a2e; }\n  .op-table td { padding: 7px 8px; border-bottom: 1px solid #232327; color: #d4d4d8; vertical-align: top; }\n  .op-table code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #e4e4e7; }\n  .req-star { color: #f0a0a0; }\n  .try { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }\n  .try label { font-size: 12.5px; color: var(--muted); }\n  .try input {\n    flex: 1; min-width: 180px; height: 34px; padding: 0 10px;\n    border-radius: 8px; border: 1px solid #35353a; background: #121213;\n    color: var(--text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; outline: none;\n  }\n  .try input:focus { border-color: #2f8f6b; }\n  .btn-exec {\n    height: 34px; padding: 0 14px; border-radius: 8px; border: 0;\n    background: #2f8f6b; color: #06120d; font-weight: 600; font-size: 12.5px; cursor: pointer;\n  }\n  .btn-exec:hover { background: #36a37b; }\n  .btn-exec:disabled { opacity: .6; cursor: default; }\n  .resp { display: none; border: 1px solid #2a2a2e; border-radius: 8px; background: #121213; overflow: hidden; }\n  .resp.show { display: block; }\n  .resp-head {\n    display: flex; gap: 10px; align-items: center; padding: 8px 10px; border-bottom: 1px solid #242428;\n    font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\n  }\n  .resp-status { font-weight: 700; }\n  .resp-status.ok { color: #5fd0a0; }\n  .resp-status.err { color: #f08a8a; }\n  .resp-meta { color: var(--muted); margin-left: auto; font-size: 11px; }\n  .resp-body {\n    margin: 0; padding: 10px 12px; max-height: 260px; overflow: auto;\n    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\n    font-size: 12px; line-height: 1.5; color: #cfcfd4; white-space: pre-wrap; overflow-wrap: anywhere;\n  }\n  .resp-img { display: block; max-width: 160px; border-radius: 8px; margin: 10px 12px; }\n\n  @media (max-width: 1000px) {\n    .card {\n      grid-template-columns: 220px minmax(0, 1fr);\n      height: auto; max-height: calc(100vh - 48px);\n      overflow-y: auto;\n      gap: 22px;\n      padding-top: 58px;\n    }\n    .close { top: 10px; right: 10px; }\n    .lyrics-col { grid-column: 1 / -1; }\n    .lyrics-box { flex: none; height: 360px; }\n    .card-links { margin-top: 8px; }\n  }\n  @media (max-width: 620px) {\n    .home { padding-top: 10vh; }\n    .modal { padding: 14px; }\n    .card {\n      grid-template-columns: 1fr;\n      padding: 54px 20px 20px;\n      gap: 18px;\n      max-height: calc(100vh - 28px);\n    }\n    .art { width: 180px; }\n    .art-fallback { width: 180px; }\n    .lyrics-box { height: 320px; }\n    .track-index { display: none; }\n    .track { gap: 12px; padding: 10px 6px; }\n    .src-badge { display: none; }\n    .track-side { gap: 6px; }\n    .track-side svg { display: none; }\n    .op-summary { display: none; }\n    .api-head { padding: 18px 18px 14px; }\n    .api-ops { padding: 14px 14px 18px; }\n    .topbar { top: 12px; right: 12px; }\n  }\n\n  .op-method.post { background: #3b2a1a; color: #f2b37a; border-color: #5a3d24; }\n  .try-body { margin: 10px 0 4px; }\n  .try-body label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 6px; }\n  .try-json { width: 100%; box-sizing: border-box; background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 9px 10px; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; resize: vertical; }\n  .op-note { font-size: 12px; color: var(--muted); margin: 6px 0 0; }\n  .submit-form { padding: 22px 22px 24px; }\n  .field-hint { font-size: 11.5px; color: #7c7c85; line-height: 1.35; }\n  .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }\n  .submit-form label { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--muted); }\n  .submit-form input[type=\"text\"], .submit-form input[type=\"number\"], .submit-form select { height: 36px; box-sizing: border-box; background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 0 10px; font: inherit; font-size: 13px; }\n  .submit-form input[type=\"file\"] { font-size: 12px; color: #d4d4d8; }\n  .form-check { flex-direction: row !important; align-items: center; gap: 8px !important; margin: 12px 0; color: #d4d4d8 !important; }\n  .form-files { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-top: 4px; }\n  .submit-actions { display: flex; align-items: center; gap: 12px; margin-top: 16px; flex-wrap: wrap; }\n  .submit-status { font-size: 12px; color: var(--muted); }\n  .submit-status.ok { color: #8fd18f; }\n  .submit-status.err { color: #f08a8a; }\n</style>\n</head>\n<body>\n<nav class=\"topbar\" aria-label=\"Site links\">\n  <button id=\"submit-open\" class=\"top-btn\" type=\"button\" aria-haspopup=\"dialog\"><i data-lucide=\"upload\"></i><span>Submit</span></button>\n  <button id=\"api-open\" class=\"top-btn\" type=\"button\" aria-haspopup=\"dialog\"><i data-lucide=\"braces\"></i><span>API</span></button>\n  <a class=\"top-btn icon-only\" href=\"https://github.com/bit4bitdepth/kuro-db/\" target=\"_blank\" rel=\"noopener noreferrer\" aria-label=\"GitHub repository\" title=\"GitHub\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\" fill=\"currentColor\"><path d=\"M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12\"/></svg></a>\n</nav>\n<main class=\"home\">\n  <h1 class=\"logo\">Kuro</h1>\n  <div class=\"search\">\n    <i data-lucide=\"search\"></i>\n    <input id=\"search\" type=\"search\" placeholder=\"Search for a song\" autocomplete=\"off\" spellcheck=\"false\" aria-label=\"Search for a song\">\n  </div>\n  <section id=\"tracks\" class=\"tracks\" aria-live=\"polite\"></section>\n</main>\n\n<div id=\"modal\" class=\"modal\" hidden>\n  <div class=\"card\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"card-title\">\n    <button id=\"close\" class=\"close\" type=\"button\" aria-label=\"Close\"><i data-lucide=\"x\"></i></button>\n    <div class=\"art-wrap\">\n      <img id=\"art\" class=\"art\" alt=\"Cover art\" hidden>\n      <div id=\"art-fallback\" class=\"art-fallback\"><i data-lucide=\"music-2\"></i></div>\n      <div id=\"controls\" class=\"controls\" hidden>\n        <button id=\"play\" class=\"play-btn\" type=\"button\" aria-label=\"Play\"></button>\n        <input id=\"seek\" class=\"seek\" type=\"range\" min=\"0\" max=\"1000\" step=\"1\" value=\"0\" aria-label=\"Seek\">\n        <span id=\"time\" class=\"time\"></span>\n      </div>\n    </div>\n    <div class=\"info\">\n      <h2 id=\"card-title\"></h2>\n      <p id=\"card-artist\" class=\"artist\"></p>\n      <div id=\"card-rows\" class=\"rows\"></div>\n      <div id=\"card-extra\"></div>\n      <div class=\"card-links\">\n        <div id=\"card-links-extra\"></div>\n        <a id=\"link-deezer\" class=\"ext-link\" target=\"_blank\" rel=\"noopener noreferrer\" hidden><i data-lucide=\"external-link\"></i><span>Open on Deezer</span></a>\n        <a id=\"link-tidal\" class=\"ext-link\" target=\"_blank\" rel=\"noopener noreferrer\" hidden><i data-lucide=\"external-link\"></i><span>Open on TIDAL</span></a>\n      </div>\n    </div>\n    <div class=\"lyrics-col\">\n      <div class=\"lyrics-box\">\n        <div id=\"amll-host\" class=\"amll-host\"></div>\n        <div id=\"lyrics-status\" class=\"lyrics-status\" hidden></div>\n      </div>\n    </div>\n  </div>\n</div>\n\n<div id=\"api-modal\" class=\"modal\" hidden>\n  <div class=\"api-card\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"api-title\">\n    <button id=\"api-close\" class=\"close api-close\" type=\"button\" aria-label=\"Close\"><i data-lucide=\"x\"></i></button>\n    <div class=\"api-head\">\n      <div class=\"api-title-row\">\n        <h2 id=\"api-title\">Kuro API</h2>\n        <span class=\"api-ver\">v1</span>\n        <span class=\"api-oas\">OAS 3.0</span>\n      </div>\n      <p class=\"api-desc\">Read lyrics, track info and artwork. Submit tracks. Send two headers on every API request: identify your client with a custom User-Agent header or an X-Client-ID header, and send X-Platform-Link with a link to your website or app. For a native app, send the App Store or Google Play page link instead. Limit: 240 requests per minute per IP. Submissions: 5 per hour per IP. No permission code is needed.</p>\n      <div class=\"api-server\"><span class=\"api-server-label\">Base URL</span><code id=\"api-base\"></code></div>\n      <div class=\"api-server\"><span class=\"api-server-label\">Client ID (send one)</span><code>User-Agent: YourApp/1.0\nX-Client-ID: YourApp/1.0</code></div>\n      <div class=\"api-server\"><span class=\"api-server-label\">Platform link (required)</span><code>X-Platform-Link: https://www.your-app.com</code></div>\n      <p class=\"api-desc api-note\">Lyrics come from the Kuro community catalog. Lyric rights belong to their original owners. Availability can change: a track may have no lyrics yet, or its lyrics may be removed or corrected. Some tracks or regions may not be available. Do not use lyrics in ways that break the rights of the owners.</p>\n    </div>\n    <div id=\"api-ops\" class=\"api-ops\"></div>\n    <div class=\"api-errors\">\n      <h3>Errors</h3>\n      <table class=\"op-table\">\n        <thead>\n          <tr><th>Status</th><th>When</th></tr>\n        </thead>\n        <tbody>\n          <tr><td><code>400</code></td><td>Missing title and artist or ID, invalid TTML or LRC, failed the line or timestamp quality check, a plain or instrumental-only publish, or more than 10 batch items.</td></tr>\n          <tr><td><code>403</code></td><td>Missing, expired, replayed, or invalid X-Publish-Token Proof-of-Work header.</td></tr>\n          <tr><td><code>404</code></td><td>No lyrics found. Try search.</td></tr>\n          <tr><td><code>409</code></td><td>The track already has word timing, or a word upload targets a syllable track.</td></tr>\n          <tr><td><code>429</code></td><td>Rate limit reached. Wait for the Retry-After header.</td></tr>\n        </tbody>\n      </table>\n    </div>\n  </div>\n</div>\n\n\n<div id=\"submit-modal\" class=\"modal\" hidden>\n  <div class=\"api-card\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"submit-title\">\n    <button id=\"submit-close\" class=\"close api-close\" type=\"button\" aria-label=\"Close\"><i data-lucide=\"x\"></i></button>\n    <div class=\"api-head\">\n      <div class=\"api-title-row\">\n        <h2 id=\"submit-title\">Submit a track</h2>\n      </div>\n      <p class=\"api-desc\">Add a new track to the community catalog. Send word-by-word or syllable-by-syllable TTML lyrics. Line-by-line lyrics are not allowed. The submission is checked here, then written to the repo in one commit. Put an ISRC, or leave the ID blank and the workflow gives the track a KURO ID. Limit: 5 submissions per hour per IP. Required fields have *.</p>\n    </div>\n    <form id=\"submit-form\" class=\"submit-form\" autocomplete=\"off\">\n      <div class=\"form-grid\">\n        <label>ISRC (optional)<input name=\"id\" type=\"text\" placeholder=\"e.g. USJAY0900287\" spellcheck=\"false\"><span class=\"field-hint\">Leave blank and the workflow gives the track a KURO ID.</span></label>\n        <label>Title *<input name=\"title\" type=\"text\" required></label>\n        <label>Artist *<input name=\"artist\" type=\"text\" required></label>\n        <label>Label *<input name=\"label\" type=\"text\" required></label>\n        <label>Duration (ms) *<input name=\"duration_ms\" type=\"number\" min=\"1\" step=\"1\" required placeholder=\"210000\"></label>\n        <label>Source *<input name=\"source\" type=\"text\" required value=\"Community\"></label>\n        <label>Language<input name=\"language\" type=\"text\" placeholder=\"en\"></label>\n        <label>Album<input name=\"album\" type=\"text\"></label>\n        <label>Sync type<select name=\"sync_type\"><option value=\"\">Detect from TTML</option><option value=\"word\">Word by word</option><option value=\"syllable\">Syllable by syllable</option></select></label>\n        <label>Tags (comma separated)<input name=\"tags\" type=\"text\" placeholder=\"r&amp;b, soul\"></label>\n      </div>\n      <label class=\"form-check\"><input name=\"explicit\" type=\"checkbox\"> Explicit lyrics</label>\n      <div class=\"form-files\">\n        <label>Lyrics file * (.ttml or .ttml.gz)<input id=\"submit-lyrics\" type=\"file\" accept=\".ttml,.xml,.gz,application/gzip,application/xml,text/xml\" required></label>\n        <label>Artwork * (.jpeg)<input id=\"submit-art\" type=\"file\" accept=\"image/jpeg,.jpeg,.jpg\" required></label>\n      </div>\n      <div class=\"submit-actions\">\n        <button id=\"submit-send\" class=\"btn-exec\" type=\"submit\">Submit track</button>\n        <span id=\"submit-status\" class=\"submit-status\" role=\"status\"></span>\n      </div>\n    </form>\n  </div>\n</div>\n\n<script src=\"https://unpkg.com/lucide@1.96.0/dist/umd/lucide.min.js\"></script>\n<script type=\"module\">\n\nconst REPO = \"bit4bitdepth/kuro-db\";\nconst BRANCH = \"main\";\nconst API = \"/api/v1\";\nconst CLIENT = \"KuroWeb/1.0\";\nconst PLATFORM_LINK = location.origin;\nconst ISRC_RE = /^(?:[A-Z]{2}[A-Z0-9]{3}\\d{7}|KURO-[A-Z0-9]{8})$/;\n\nfunction apiFetch(url) {\n  return fetch(url, {\n    cache: \"no-store\",\n    headers: {\n      \"X-Client-ID\": CLIENT,\n      \"X-Platform-Link\": PLATFORM_LINK,\n    },\n  });\n}\n\nfunction apiPost(url, body) {\n  return fetch(url, {\n    method: \"POST\",\n    cache: \"no-store\",\n    headers: {\n      \"Content-Type\": \"application/json\",\n      \"X-Client-ID\": CLIENT,\n      \"X-Platform-Link\": PLATFORM_LINK,\n    },\n    body: JSON.stringify(body),\n  });\n}\n\nfunction artworkUrl(isrc) {\n  return apiFetch(API + \"/get-artwork/?isrc=\" + encodeURIComponent(isrc))\n    .then(function (res) {\n      if (!res.ok) throw new Error(\"HTTP \" + res.status);\n      return res.blob();\n    })\n    .then(function (blob) { return URL.createObjectURL(blob); })\n    .catch(function () { return \"\"; });\n}\n\nconst ICON_PLAY = '<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M8.2 5.2v13.6a1.3 1.3 0 0 0 1.99 1.1l11.1-6.8a1.3 1.3 0 0 0 0-2.2L10.19 4.1a1.3 1.3 0 0 0-1.99 1.1Z\" fill=\"currentColor\"/></svg>';\nconst ICON_PAUSE = '<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"6.2\" y=\"4.8\" width=\"4.2\" height=\"14.4\" rx=\"1.6\" fill=\"currentColor\"/><rect x=\"13.6\" y=\"4.8\" width=\"4.2\" height=\"14.4\" rx=\"1.6\" fill=\"currentColor\"/></svg>';\n\nconst searchInput = document.getElementById(\"search\");\nconst tracksEl = document.getElementById(\"tracks\");\nconst modal = document.getElementById(\"modal\");\nconst closeBtn = document.getElementById(\"close\");\nconst artImg = document.getElementById(\"art\");\nconst artFallback = document.getElementById(\"art-fallback\");\nconst cardTitle = document.getElementById(\"card-title\");\nconst cardArtist = document.getElementById(\"card-artist\");\nconst cardRows = document.getElementById(\"card-rows\");\nconst cardExtra = document.getElementById(\"card-extra\");\nconst linkDeezer = document.getElementById(\"link-deezer\");\nconst linkTidal = document.getElementById(\"link-tidal\");\nconst cardLinksExtra = document.getElementById(\"card-links-extra\");\nconst amllHost = document.getElementById(\"amll-host\");\nconst lyricsStatus = document.getElementById(\"lyrics-status\");\nconst controls = document.getElementById(\"controls\");\nconst playBtn = document.getElementById(\"play\");\nconst timeEl = document.getElementById(\"time\");\nconst seekEl = document.getElementById(\"seek\");\nlet seeking = false;\nconst apiOpen = document.getElementById(\"api-open\");\nconst apiModal = document.getElementById(\"api-modal\");\nconst apiClose = document.getElementById(\"api-close\");\nconst apiBase = document.getElementById(\"api-base\");\nconst apiOps = document.getElementById(\"api-ops\");\nconst submitOpen = document.getElementById(\"submit-open\");\nconst submitModal = document.getElementById(\"submit-modal\");\nconst submitClose = document.getElementById(\"submit-close\");\nconst submitForm = document.getElementById(\"submit-form\");\nconst submitLyrics = document.getElementById(\"submit-lyrics\");\nconst submitArt = document.getElementById(\"submit-art\");\nconst submitStatus = document.getElementById(\"submit-status\");\nconst submitSend = document.getElementById(\"submit-send\");\nlet currentIsrc = \"\";\n\nlet tracks = [];\nlet openToken = 0;\nlet modalState = null;\nlet amllPromise = null;\n\nfunction icons() {\n  if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();\n}\n\nfunction formatTime(ms) {\n  const total = Math.max(0, Math.floor(ms / 1000));\n  const m = Math.floor(total / 60);\n  const s = total % 60;\n  return m + \":\" + (s < 10 ? \"0\" : \"\") + s;\n}\n\nfunction formatDuration(sec) {\n  return formatTime(sec * 1000);\n}\n\nasync function mapLimit(items, limit, fn) {\n  const results = new Array(items.length);\n  let next = 0;\n  async function worker() {\n    while (next < items.length) {\n      const i = next++;\n      results[i] = await fn(items[i]);\n    }\n  }\n  const workers = [];\n  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());\n  await Promise.all(workers);\n  return results;\n}\n\nasync function listInfoIsrcs() {\n  const url = \"https://api.github.com/repos/\" + REPO + \"/contents/info?ref=\" + BRANCH;\n  const res = await fetch(url, { headers: { Accept: \"application/vnd.github+json\" } });\n  if (!res.ok) throw new Error(\"GitHub returned HTTP \" + res.status);\n  const files = await res.json();\n  if (!Array.isArray(files)) throw new Error(\"Unexpected GitHub response\");\n  const seen = new Set();\n  const out = [];\n  for (const f of files) {\n    if (!f || f.type !== \"file\") continue;\n    const name = String(f.name || \"\");\n    if (!name.endsWith(\".xml.gz\")) continue;\n    const isrc = name.slice(0, -\".xml.gz\".length).toUpperCase();\n    if (ISRC_RE.test(isrc) && !seen.has(isrc)) {\n      seen.add(isrc);\n      out.push(isrc);\n    }\n  }\n  return out;\n}\n\nfunction normalizeDeezer(d) {\n  if (!d || !d.id) return null;\n  const cover = d.album && (d.album.cover_medium || d.album.cover_big || d.album.cover_small || d.album.cover);\n  return {\n    source: \"deezer\",\n    id: d.id,\n    title: d.title || \"\",\n    artist: (d.artist && d.artist.name) || \"\",\n    album: (d.album && d.album.title) || \"\",\n    duration: d.duration || 0,\n    release_date: d.release_date || \"\",\n    explicit: !!d.explicit_lyrics,\n    link: d.link || (\"https://www.deezer.com/track/\" + d.id),\n    cover: cover || \"\",\n  };\n}\n\nasync function fetchDeezer(isrc) {\n  try {\n    const res = await apiFetch(API + \"/deezer-track/?isrc=\" + encodeURIComponent(isrc));\n    if (!res.ok) return null;\n    return normalizeDeezer(await res.json());\n  } catch (err) {\n    return null;\n  }\n}\n\nasync function fetchTidal(isrc) {\n  try {\n    const res = await apiFetch(API + \"/tidal-track/?isrc=\" + encodeURIComponent(isrc));\n    if (!res.ok) return null;\n    const data = await res.json();\n    return data && data.id ? data : null;\n  } catch (err) {\n    return null;\n  }\n}\n\nconst INFO_LABELS = {\n  bpm: \"BPM\",\n  key: \"Key\",\n  time_signature: \"Time signature\",\n  language: \"Language\",\n  file_format: \"Format\",\n  bitrate_kbps: \"Bitrate\",\n  preview_url: \"Preview URL\",\n  album: \"Album\",\n  album_artist: \"Album artist\",\n  composers: \"Composers\",\n  lyricists: \"Lyricists\",\n  producers: \"Producers\",\n  publisher: \"Publisher\",\n  copyright: \"Copyright\",\n  date: \"Release date\",\n  country: \"Release country\",\n  type: \"Release type\",\n  catalog_number: \"Catalog number\",\n  upc: \"UPC\",\n  iswc: \"ISWC\",\n};\n\nasync function fetchInfo(isrc) {\n  try {\n    const res = await apiFetch(API + \"/get-info/?isrc=\" + encodeURIComponent(isrc));\n    if (!res.ok) return null;\n    const xml = await res.text();\n    const doc = new DOMParser().parseFromString(xml, \"application/xml\");\n    if (doc.getElementsByTagName(\"parsererror\").length) return null;\n    const root = doc.documentElement;\n    if (!root) return null;\n    function pick(tag) {\n      const el = doc.getElementsByTagName(tag)[0];\n      return el && el.textContent ? el.textContent.trim() : \"\";\n    }\n    function localName(el) {\n      return el.localName || el.nodeName || \"\";\n    }\n    const extra = [];\n    const tags = [];\n    function scan(el) {\n      for (const c of Array.from(el.children || [])) {\n        const name = localName(c);\n        if (INFO_LABELS[name]) {\n          const value = (c.textContent || \"\").trim();\n          if (value) {\n            extra.push({\n              label: INFO_LABELS[name],\n              value: name === \"bitrate_kbps\" ? value + \" kbps\" : value,\n            });\n          }\n          continue;\n        }\n        if (name === \"tag\") {\n          const value = (c.textContent || \"\").trim();\n          if (value) tags.push(value);\n          continue;\n        }\n        if (name === \"link\" || name === \"field\") {\n          const key = (c.getAttribute(\"name\") || \"\").trim();\n          const value = (c.textContent || \"\").trim();\n          if (key && value) extra.push({ label: key, value: value });\n          continue;\n        }\n        scan(c);\n      }\n    }\n    scan(root);\n    if (tags.length) extra.push({ label: \"Tags\", value: tags.join(\", \") });\n\n    const durationMs = parseInt(pick(\"duration_ms\"), 10) || 0;\n    const label = pick(\"label\");\n    const album = pick(\"album\");\n    return {\n      title: pick(\"title\"),\n      artist: pick(\"artist\"),\n      album: album || label,\n      duration: Math.round(durationMs / 1000),\n      explicit: pick(\"explicit\") === \"true\",\n      label: label,\n      release_date: pick(\"date\"),\n      extra: extra,\n    };\n  } catch (err) {\n    return null;\n  }\n}\n\nconst INDEX_FIELDS = [\n  [\"track_id\", \"Track ID\", \"fingerprint\"],\n  [\"label\", \"Label\", \"building-2\"],\n  [\"album_artist\", \"Album artist\", \"user-round\"],\n  [\"composers\", \"Composers\", \"music\"],\n  [\"lyricists\", \"Lyricists\", \"pen-line\"],\n  [\"producers\", \"Producers\", \"sliders-horizontal\"],\n  [\"publisher\", \"Publisher\", \"building\"],\n  [\"copyright\", \"Copyright\", \"copyright\"],\n  [\"bpm\", \"BPM\", \"activity\"],\n  [\"key\", \"Key\", \"music\"],\n  [\"time_signature\", \"Time signature\", \"timer\"],\n  [\"language\", \"Language\", \"languages\"],\n  [\"file_format\", \"Format\", \"file-audio\"],\n  [\"bitrate_kbps\", \"Bitrate\", \"gauge\"],\n  [\"release_type\", \"Release type\", \"disc-3\"],\n  [\"release_country\", \"Release country\", \"globe\"],\n  [\"upc\", \"UPC\", \"barcode\"],\n  [\"iswc\", \"ISWC\", \"hash\"],\n  [\"catalog_number\", \"Catalog number\", \"library\"],\n  [\"sync_type\", \"Sync type\", \"captions\"],\n  [\"source\", \"Source\", \"database\"],\n  [\"has_lyrics\", \"Has lyrics\", \"captions\"],\n  [\"has_artwork\", \"Has artwork\", \"image\"],\n];\n\nfunction fieldText(value) {\n  if (typeof value === \"boolean\") return value ? \"Yes\" : \"No\";\n  if (Array.isArray(value)) return value.join(\", \");\n  if (value && typeof value === \"object\") return JSON.stringify(value);\n  return String(value);\n}\n\nfunction entryText(entry) {\n  if (!entry) return \"\";\n  const parts = [entry.isrc, entry.track_id, entry.title, entry.artist, entry.album, entry.label, entry.album_artist, entry.composers, entry.lyricists, entry.producers, entry.publisher, entry.copyright, entry.release_date, entry.release_country, entry.release_type, entry.upc, entry.iswc, entry.catalog_number, entry.language, entry.key, entry.source, entry.sync_type];\n  if (Array.isArray(entry.tags)) parts.push(entry.tags.join(\" \"));\n  if (entry.links && typeof entry.links === \"object\") {\n    parts.push(Object.keys(entry.links).join(\" \"), Object.values(entry.links).join(\" \"));\n  }\n  if (entry.extra && typeof entry.extra === \"object\") {\n    parts.push(Object.keys(entry.extra).join(\" \"), Object.values(entry.extra).join(\" \"));\n  }\n  return parts.filter(Boolean).join(\" \").toLowerCase();\n}\n\nfunction metaFromEntry(entry) {\n  return {\n    title: entry.title || \"\",\n    artist: entry.artist || \"\",\n    album: entry.album || entry.label || \"\",\n    label: entry.label || \"\",\n    duration: entry.duration_ms ? Math.round(Number(entry.duration_ms) / 1000) : 0,\n    explicit: entry.explicit === true,\n    release_date: entry.release_date || \"\",\n    cover: \"\",\n  };\n}\n\nasync function listIndexEntries() {\n  const res = await apiFetch(API + \"/read-index/\");\n  if (!res.ok) throw new Error(\"Index returned HTTP \" + res.status);\n  const data = await res.json();\n  const list = data && Array.isArray(data.tracks) ? data.tracks : [];\n  const seen = new Set();\n  const out = [];\n  for (const raw of list) {\n    if (!raw || typeof raw !== \"object\" || typeof raw.isrc !== \"string\") continue;\n    const isrc = raw.isrc.trim().toUpperCase();\n    if (!ISRC_RE.test(isrc) || seen.has(isrc)) continue;\n    seen.add(isrc);\n    out.push(Object.assign({}, raw, { isrc: isrc }));\n  }\n  return out;\n}\n\nfunction setTracksState(html) {\n  tracksEl.innerHTML = html;\n  icons();\n}\n\nfunction renderLoading() {\n  setTracksState('<div class=\"state\"><i data-lucide=\"loader-circle\" class=\"spin\"></i><span>Loading tracks...</span></div>');\n}\n\nfunction renderError(message) {\n  tracksEl.innerHTML = \"\";\n  const box = document.createElement(\"div\");\n  box.className = \"state\";\n  const icon = document.createElement(\"i\");\n  icon.setAttribute(\"data-lucide\", \"circle-alert\");\n  const text = document.createElement(\"span\");\n  text.textContent = \"Could not load tracks. \" + message;\n  const btn = document.createElement(\"button\");\n  btn.type = \"button\";\n  btn.className = \"retry\";\n  btn.textContent = \"Try again\";\n  btn.addEventListener(\"click\", loadTracks);\n  box.appendChild(icon);\n  box.appendChild(text);\n  box.appendChild(btn);\n  tracksEl.appendChild(box);\n  icons();\n}\n\nfunction thumbFallback() {\n  const el = document.createElement(\"span\");\n  el.className = \"thumb fallback\";\n  el.innerHTML = '<i data-lucide=\"music-2\"></i>';\n  return el;\n}\n\nfunction normText(s) {\n  return String(s || \"\").toLowerCase().replace(/\\s+/g, \" \").trim();\n}\n\nfunction matchesName(t, q) {\n  if (!q) return true;\n  const m = t.meta || {};\n  const hay = [t.isrc, m.title, m.artist, m.album, entryText(t.entry)].filter(Boolean).join(\" \").toLowerCase();\n  return q.split(/\\s+/).filter(Boolean).every(function (word) { return hay.includes(word); });\n}\n\nfunction renderTracks() {\n  const q = normText(searchInput.value);\n  const list = tracks.filter(function (t) { return matchesName(t, q); });\n  tracksEl.innerHTML = \"\";\n\n  if (!tracks.length) {\n    setTracksState('<div class=\"state\"><i data-lucide=\"music-2\"></i><span>No tracks in the database yet.</span></div>');\n    return;\n  }\n  if (!list.length) {\n    setTracksState('<div class=\"state\"><i data-lucide=\"search\"></i><span>No tracks match your search.</span></div>');\n    return;\n  }\n\n  list.forEach(function (t, i) {\n    const m = t.meta;\n    const btn = document.createElement(\"button\");\n    btn.type = \"button\";\n    btn.className = \"track\";\n    btn.dataset.isrc = t.isrc;\n\n    const idx = document.createElement(\"span\");\n    idx.className = \"track-index\";\n    idx.textContent = String(i + 1);\n    btn.appendChild(idx);\n\n    const hasLocalArt = t.hasLocalArt !== false;\n    if (t.cover || hasLocalArt) {\n      const img = document.createElement(\"img\");\n      img.className = \"thumb\";\n      img.loading = \"lazy\";\n      img.alt = \"\";\n      img.referrerPolicy = \"no-referrer\";\n      let triedLocal = false;\n      const fail = function () {\n        img.replaceWith(thumbFallback());\n        icons();\n      };\n      const tryLocal = function () {\n        if (!hasLocalArt) { fail(); return; }\n        artworkUrl(t.isrc).then(function (u) {\n          if (u) img.src = u;\n          else fail();\n        });\n      };\n      img.addEventListener(\"error\", function () {\n        if (!triedLocal) {\n          triedLocal = true;\n          tryLocal();\n          return;\n        }\n        fail();\n      });\n      if (t.cover) {\n        img.src = t.cover;\n      } else {\n        triedLocal = true;\n        tryLocal();\n      }\n      btn.appendChild(img);\n    } else {\n      btn.appendChild(thumbFallback());\n    }\n\n    const main = document.createElement(\"span\");\n    main.className = \"track-main\";\n    const title = document.createElement(\"span\");\n    title.className = \"track-title\";\n    title.textContent = m && m.title ? m.title : \"Unknown track\";\n    const sub = document.createElement(\"span\");\n    sub.className = \"track-artist\";\n    const artist = m && m.artist ? m.artist : \"\";\n    const album = m && m.album ? m.album : \"\";\n    sub.textContent = [artist, album].filter(Boolean).join(\" \\u00b7 \") || \"Unknown artist\";\n    main.appendChild(title);\n    main.appendChild(sub);\n    btn.appendChild(main);\n\n    const side = document.createElement(\"span\");\n    side.className = \"track-side\";\n    if (t.source && t.source !== \"info\") {\n      const badge = document.createElement(\"span\");\n      badge.className = \"src-badge\";\n      badge.textContent = t.source === \"tidal\" ? \"TIDAL\" : \"Deezer\";\n      side.appendChild(badge);\n    }\n    if (m && m.duration) {\n      const dur = document.createElement(\"span\");\n      dur.className = \"track-duration\";\n      dur.textContent = formatDuration(m.duration);\n      side.appendChild(dur);\n    }\n    const chev = document.createElement(\"i\");\n    chev.setAttribute(\"data-lucide\", \"chevron-right\");\n    side.appendChild(chev);\n    btn.appendChild(side);\n\n    tracksEl.appendChild(btn);\n  });\n  icons();\n}\n\nasync function loadTracks() {\n  renderLoading();\n  try {\n    const entries = await listIndexEntries();\n    const items = await mapLimit(entries, 4, async function (entry) {\n      const isrc = entry.isrc;\n      const results = await Promise.all([fetchDeezer(isrc), fetchTidal(isrc)]);\n      const deezer = results[0];\n      const tidal = results[1];\n      const base = metaFromEntry(entry);\n      const meta = {\n        title: base.title || (deezer && deezer.title) || (tidal && tidal.title) || \"\",\n        artist: base.artist || (deezer && deezer.artist) || (tidal && tidal.artist) || \"\",\n        album: base.album || (deezer && deezer.album) || (tidal && tidal.album) || \"\",\n        label: base.label,\n        duration: base.duration || (deezer && deezer.duration) || (tidal && tidal.duration) || 0,\n        explicit: base.explicit || !!(deezer && deezer.explicit) || !!(tidal && tidal.explicit),\n        release_date: base.release_date || (deezer && deezer.release_date) || (tidal && tidal.release_date) || \"\",\n        cover: (deezer && deezer.cover) || (tidal && tidal.cover) || \"\",\n      };\n      const cover = meta.cover || \"\";\n      const source = deezer ? \"deezer\" : (tidal ? \"tidal\" : \"info\");\n      return {\n        isrc: isrc,\n        entry: entry,\n        deezer: deezer,\n        tidal: tidal,\n        info: null,\n        infoTried: true,\n        meta: meta,\n        source: source,\n        cover: cover,\n        hasLocalArt: entry.has_artwork !== false,\n      };\n    });\n    tracks = items;\n    renderTracks();\n  } catch (err) {\n    renderError(err && err.message ? err.message : \"Unknown error.\");\n  }\n}\n\nsearchInput.addEventListener(\"input\", function () {\n  renderTracks();\n});\n\ntracksEl.addEventListener(\"click\", function (e) {\n  const item = e.target.closest ? e.target.closest(\".track\") : null;\n  if (item && item.dataset.isrc) openTrack(item.dataset.isrc);\n});\n\nfunction loadAmll() {\n  if (!amllPromise) {\n    amllPromise = Promise.all([\n      import(\"https://cdn.jsdelivr.net/npm/@applemusic-like-lyrics/core@0.7.2/+esm\"),\n      import(\"https://cdn.jsdelivr.net/npm/@applemusic-like-lyrics/lyric@1.1.0/+esm\")\n    ]).then(function (mods) {\n      return { LyricPlayer: mods[0].LyricPlayer, parseTTML: mods[1].parseTTML };\n    });\n  }\n  return amllPromise;\n}\n\nfunction addRow(iconName, text) {\n  const row = document.createElement(\"div\");\n  row.className = \"row\";\n  row.innerHTML = '<i data-lucide=\"' + iconName + '\"></i>';\n  const span = document.createElement(\"span\");\n  span.textContent = text;\n  row.appendChild(span);\n  cardRows.appendChild(row);\n}\n\nfunction addFieldRow(label, value, iconName) {\n  const row = document.createElement(\"div\");\n  row.className = \"row field\";\n  const icon = document.createElement(\"i\");\n  icon.setAttribute(\"data-lucide\", iconName || \"info\");\n  row.appendChild(icon);\n  const key = document.createElement(\"span\");\n  key.className = \"field-key\";\n  key.textContent = label + \": \";\n  const val = document.createElement(\"span\");\n  val.className = \"field-val\";\n  val.textContent = value;\n  row.appendChild(key);\n  row.appendChild(val);\n  cardRows.appendChild(row);\n}\n\nfunction fillCard(t) {\n  const m = t.meta || {};\n  const entry = t.entry || {};\n  cardTitle.textContent = m.title || \"Unknown track\";\n  cardArtist.textContent = m.artist || \"Unknown artist\";\n  cardRows.innerHTML = \"\";\n  cardExtra.innerHTML = \"\";\n  cardLinksExtra.innerHTML = \"\";\n\n  if (m.explicit || entry.explicit === true) {\n    const pill = document.createElement(\"span\");\n    pill.className = \"pill\";\n    pill.textContent = \"Explicit\";\n    cardArtist.appendChild(document.createTextNode(\" \"));\n    cardArtist.appendChild(pill);\n  }\n  if (entry.instrumental === true) {\n    const pill = document.createElement(\"span\");\n    pill.className = \"pill\";\n    pill.textContent = \"Instrumental\";\n    cardArtist.appendChild(document.createTextNode(\" \"));\n    cardArtist.appendChild(pill);\n  }\n\n  const shownVals = new Set();\n  if (m.album) { addRow(\"disc-3\", m.album); shownVals.add(normText(m.album)); }\n  if (m.duration) addRow(\"clock\", formatDuration(m.duration));\n  if (m.release_date) { addRow(\"calendar\", m.release_date); shownVals.add(normText(m.release_date)); }\n  addRow(\"tag\", t.isrc);\n\n  for (const pair of INDEX_FIELDS) {\n    const key = pair[0];\n    const label = pair[1];\n    const value = entry[key];\n    if (value === undefined || value === null || value === \"\") continue;\n    let text = fieldText(value);\n    if (!text) continue;\n    if (key === \"label\" && shownVals.has(normText(text))) continue;\n    if (key === \"bitrate_kbps\") text += \" kbps\";\n    addFieldRow(label, text, pair[2]);\n  }\n\n  const tags = Array.isArray(entry.tags)\n    ? entry.tags.map(function (tag) { return String(tag).trim(); }).filter(Boolean)\n    : [];\n  if (tags.length) {\n    const labelRow = document.createElement(\"div\");\n    labelRow.className = \"row field\";\n    const tagIcon = document.createElement(\"i\");\n    tagIcon.setAttribute(\"data-lucide\", \"tags\");\n    labelRow.appendChild(tagIcon);\n    const keyEl = document.createElement(\"span\");\n    keyEl.className = \"field-key\";\n    keyEl.textContent = \"Tags:\";\n    labelRow.appendChild(keyEl);\n    cardRows.appendChild(labelRow);\n    const chips = document.createElement(\"div\");\n    chips.className = \"chips field-chips\";\n    for (const tag of tags) {\n      const chip = document.createElement(\"span\");\n      chip.className = \"chip\";\n      chip.textContent = tag;\n      chips.appendChild(chip);\n    }\n    cardRows.appendChild(chips);\n  }\n\n  if (entry.extra && typeof entry.extra === \"object\" && !Array.isArray(entry.extra)) {\n    for (const name of Object.keys(entry.extra)) {\n      const value = entry.extra[name];\n      if (value === undefined || value === null) continue;\n      const text = String(value).trim();\n      if (!text) continue;\n      addFieldRow(name, text, \"info\");\n    }\n  }\n\n  const linkItems = [];\n  if (entry.links && typeof entry.links === \"object\" && !Array.isArray(entry.links)) {\n    for (const name of Object.keys(entry.links)) {\n      const url = String(entry.links[name] || \"\").trim();\n      if (/^https?:\\/\\//i.test(url)) linkItems.push([name, url]);\n    }\n  }\n  if (entry.preview_url && /^https?:\\/\\//i.test(String(entry.preview_url).trim())) {\n    linkItems.push([\"Preview\", String(entry.preview_url).trim()]);\n  }\n  for (const item of linkItems) {\n    const a = document.createElement(\"a\");\n    a.className = \"ext-link\";\n    a.href = item[1];\n    a.target = \"_blank\";\n    a.rel = \"noopener noreferrer\";\n    a.innerHTML = '<i data-lucide=\"external-link\"></i>';\n    const span = document.createElement(\"span\");\n    span.textContent = item[0];\n    a.appendChild(span);\n    cardLinksExtra.appendChild(a);\n  }\n\n  if (t.deezer && t.deezer.link) {\n    linkDeezer.href = t.deezer.link;\n    linkDeezer.hidden = false;\n  } else {\n    linkDeezer.hidden = true;\n  }\n  if (t.tidal && t.tidal.link) {\n    linkTidal.href = t.tidal.link;\n    linkTidal.hidden = false;\n  } else {\n    linkTidal.hidden = true;\n  }\n\n  if (!t.deezer && !t.tidal) {\n    const note = document.createElement(\"p\");\n    note.className = \"note\";\n    note.textContent = \"This track is not on Deezer or TIDAL. Details come from the database info file.\";\n    cardExtra.appendChild(note);\n  }\n  icons();\n}\n\nfunction showLyricsStatus(html) {\n  amllHost.innerHTML = \"\";\n  lyricsStatus.innerHTML = html;\n  lyricsStatus.hidden = false;\n  icons();\n}\n\nfunction hideLyricsStatus() {\n  lyricsStatus.hidden = true;\n  lyricsStatus.innerHTML = \"\";\n}\n\nfunction updatePlayButton() {\n  const playing = !!(modalState && modalState.playing);\n  playBtn.setAttribute(\"aria-label\", playing ? \"Pause\" : \"Play\");\n  playBtn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;\n}\n\nfunction updateTime() {\n  if (!modalState) return;\n  timeEl.textContent = formatTime(modalState.currentMs) + \" / \" + formatTime(modalState.totalMs);\n  if (seekEl && !seeking) {\n    const total = modalState.totalMs || 1;\n    const value = Math.max(0, Math.min(1000, Math.round((modalState.currentMs / total) * 1000)));\n    seekEl.value = String(value);\n    const pct = value / 10;\n    seekEl.style.background = \"linear-gradient(to right, #f5f5f5 \" + pct + \"%, #3a3a3e \" + pct + \"%)\";\n  }\n}\n\nfunction disposePlayer() {\n  if (modalState) {\n    const st = modalState;\n    modalState = null;\n    cancelAnimationFrame(st.raf);\n    const player = st.player;\n    try { player.dispose(); } catch (err) {}\n    const el = player.getElement();\n    if (el && el.parentNode) el.parentNode.removeChild(el);\n  }\n  if (seekEl) {\n    seekEl.value = \"0\";\n    seekEl.style.background = \"#3a3a3e\";\n  }\n  seeking = false;\n  amllHost.innerHTML = \"\";\n}\n\nfunction startPlayback(st) {\n  st.playing = true;\n  st.lastTs = performance.now();\n  try { st.player.resume(); } catch (err) {}\n  updatePlayButton();\n}\n\nfunction pausePlayback(st) {\n  st.playing = false;\n  try { st.player.pause(); } catch (err) {}\n  updatePlayButton();\n}\n\nfunction seekTo(st, ms) {\n  if (!st) return;\n  const target = Math.max(0, Math.min(Number(ms) || 0, st.totalMs));\n  st.currentMs = target;\n  try { st.player.setCurrentTime(target, true); } catch (err) {}\n  st.lastTs = performance.now();\n  updateTime();\n}\n\nasync function startLyrics(t, tokenNow) {\n  controls.hidden = true;\n  disposePlayer();\n  showLyricsStatus('<i data-lucide=\"loader-circle\" class=\"spin\"></i><span>Loading lyrics...</span>');\n\n  let amll;\n  try {\n    amll = await loadAmll();\n  } catch (err) {\n    if (tokenNow !== openToken) return;\n    showLyricsStatus('<i data-lucide=\"circle-alert\"></i><span>Could not load the lyrics renderer.</span>');\n    return;\n  }\n  if (tokenNow !== openToken) return;\n\n  let text;\n  try {\n    const res = await apiFetch(API + \"/get-lyrics/?isrc=\" + encodeURIComponent(t.isrc));\n    if (tokenNow !== openToken) return;\n    if (res.status === 404) {\n      showLyricsStatus('<i data-lucide=\"file-x-2\"></i><span>No lyrics found for this track.</span>');\n      return;\n    }\n    if (!res.ok) throw new Error(\"HTTP \" + res.status);\n    text = await res.text();\n  } catch (err) {\n    if (tokenNow !== openToken) return;\n    showLyricsStatus('<i data-lucide=\"circle-alert\"></i><span>Could not load the lyrics.</span>');\n    return;\n  }\n  if (tokenNow !== openToken) return;\n\n  let parsed;\n  try {\n    parsed = amll.parseTTML(text);\n  } catch (err) {\n    showLyricsStatus('<i data-lucide=\"circle-alert\"></i><span>Could not read the lyrics for this track.</span>');\n    return;\n  }\n  const lines = parsed && Array.isArray(parsed.lines) ? parsed.lines : [];\n  if (!lines.length) {\n    showLyricsStatus('<i data-lucide=\"file-x-2\"></i><span>No lyrics found for this track.</span>');\n    return;\n  }\n\n  let player;\n  try {\n    player = new amll.LyricPlayer();\n    const el = player.getElement();\n    el.style.width = \"100%\";\n    el.style.height = \"100%\";\n    amllHost.appendChild(el);\n    player.setLyricLines(lines, 0);\n    player.addEventListener(\"line-click\", function (evt) {\n      const st = modalState;\n      if (!st || st.player !== player) return;\n      let data = null;\n      try { data = evt.line && evt.line.getLine ? evt.line.getLine() : null; } catch (err) {}\n      if (!data && typeof evt.lineIndex === \"number\" && evt.lineIndex >= 0) data = lines[evt.lineIndex] || null;\n      if (!data) return;\n      seekTo(st, data.startTime || 0);\n    });\n  } catch (err) {\n    if (player) {\n      try { player.dispose(); } catch (e) {}\n    }\n    showLyricsStatus('<i data-lucide=\"circle-alert\"></i><span>Could not show the lyrics for this track.</span>');\n    return;\n  }\n\n  if (tokenNow !== openToken) {\n    try { player.dispose(); } catch (err) {}\n    return;\n  }\n\n  hideLyricsStatus();\n  controls.hidden = false;\n\n  let lastEnd = 0;\n  for (const line of lines) {\n    if (line && line.endTime > lastEnd) lastEnd = line.endTime;\n  }\n  const deezerMs = t.deezer && t.deezer.duration ? t.deezer.duration * 1000 : 0;\n  const metaMs = t.meta && t.meta.duration ? t.meta.duration * 1000 : 0;\n  const totalMs = Math.max(deezerMs, metaMs, lastEnd + 1200, 1000);\n\n  const st = {\n    player: player,\n    raf: 0,\n    playing: false,\n    currentMs: 0,\n    totalMs: totalMs,\n    lastTs: performance.now(),\n    token: tokenNow,\n  };\n  modalState = st;\n\n  updatePlayButton();\n  updateTime();\n  startPlayback(st);\n\n  function loop(now) {\n    const cur = modalState;\n    if (!cur || cur.token !== tokenNow) return;\n    const dt = Math.min(Math.max(now - cur.lastTs, 0), 100);\n    cur.lastTs = now;\n    if (cur.playing) {\n      cur.currentMs = Math.min(cur.currentMs + dt, cur.totalMs);\n      if (cur.currentMs >= cur.totalMs) {\n        cur.currentMs = cur.totalMs;\n        pausePlayback(cur);\n      }\n    }\n    player.setCurrentTime(cur.currentMs);\n    player.update(dt);\n    updateTime();\n    cur.raf = requestAnimationFrame(loop);\n  }\n  st.raf = requestAnimationFrame(loop);\n}\n\nfunction openTrack(isrc) {\n  const t = tracks.find(function (x) { return x.isrc === isrc; });\n  if (!t) return;\n\n  openToken++;\n  const tokenNow = openToken;\n  currentIsrc = isrc;\n  disposePlayer();\n  fillCard(t);\n\n  modal.hidden = false;\n  document.body.classList.add(\"modal-open\");\n\n  const fallbackCover = t.meta && t.meta.cover ? t.meta.cover : (t.cover || \"\");\n  artImg.hidden = true;\n  artFallback.hidden = false;\n  artImg.classList.remove(\"using-fallback\");\n  artImg.onload = function () {\n    if (tokenNow !== openToken) return;\n    artImg.hidden = false;\n    artFallback.hidden = true;\n  };\n  artImg.onerror = function () {\n    if (tokenNow !== openToken) return;\n    if (fallbackCover && !artImg.classList.contains(\"using-fallback\") && artImg.getAttribute(\"src\") !== fallbackCover) {\n      artImg.classList.add(\"using-fallback\");\n      artImg.src = fallbackCover;\n      return;\n    }\n    artImg.hidden = true;\n    artFallback.hidden = false;\n  };\n  const localArt = t.hasLocalArt === false ? Promise.resolve(\"\") : artworkUrl(isrc);\n  localArt.then(function (url) {\n    if (tokenNow !== openToken) return;\n    if (url) {\n      artImg.src = url;\n      return;\n    }\n    if (fallbackCover) {\n      artImg.classList.add(\"using-fallback\");\n      artImg.src = fallbackCover;\n    } else {\n      artImg.hidden = true;\n      artFallback.hidden = false;\n    }\n  });\n\n  startLyrics(t, tokenNow);\n  try { closeBtn.focus(); } catch (err) {}\n}\n\nfunction closeModal() {\n  openToken++;\n  currentIsrc = \"\";\n  disposePlayer();\n  modal.hidden = true;\n  document.body.classList.remove(\"modal-open\");\n  controls.hidden = true;\n  artImg.onload = null;\n  artImg.onerror = null;\n  artImg.removeAttribute(\"src\");\n  artImg.hidden = true;\n  artFallback.hidden = false;\n}\n\ncloseBtn.addEventListener(\"click\", closeModal);\nmodal.addEventListener(\"mousedown\", function (e) {\n  if (e.target === modal) closeModal();\n});\ndocument.addEventListener(\"keydown\", function (e) {\n  if (e.key !== \"Escape\") return;\n  if (!submitModal.hidden) { closeSubmit(); return; }\n  if (!apiModal.hidden) { closeApi(); return; }\n  if (!modal.hidden) closeModal();\n});\n\nplayBtn.addEventListener(\"click\", function () {\n  const st = modalState;\n  if (!st) return;\n  if (!st.playing) {\n    if (st.currentMs >= st.totalMs) {\n      st.currentMs = 0;\n      st.player.setCurrentTime(0, true);\n    }\n    startPlayback(st);\n  } else {\n    pausePlayback(st);\n  }\n});\n\nif (seekEl) {\n  seekEl.addEventListener(\"pointerdown\", function () { seeking = true; });\n  seekEl.addEventListener(\"input\", function () {\n    const st = modalState;\n    if (!st) return;\n    const target = (Number(seekEl.value) / 1000) * st.totalMs;\n    seekTo(st, target);\n  });\n  seekEl.addEventListener(\"change\", function () {\n    seeking = false;\n    const st = modalState;\n    if (!st) return;\n    seekTo(st, (Number(seekEl.value) / 1000) * st.totalMs);\n  });\n  window.addEventListener(\"pointerup\", function () { seeking = false; });\n  window.addEventListener(\"pointercancel\", function () { seeking = false; });\n}\n\nconst API_DOCS = [\n  {\n    path: \"/api/v1/get-lyrics/\",\n    method: \"GET\",\n    summary: \"Timed lyrics\",\n    description: \"Returns the lyrics file for a track as TTML XML (UTF-8 text). Every word or syllable has a start and an end time. Line-by-line lyrics are not allowed in Kuro.\",\n    paramName: \"isrc\",\n    example: \"QZHNC1933865\",\n    kind: \"text\",\n  },\n  {\n    path: \"/api/v1/get-lyrics/batch/\",\n    method: \"GET\",\n    summary: \"Timed lyrics for up to 10 tracks\",\n    description: \"Returns lyrics for up to 10 tracks in one JSON response. Send GET with ?isrcs=ID1,ID2, or POST with a JSON array or an object with an isrcs array, like {\\\"isrcs\\\":[\\\"QZHNC1933865\\\"]}. Each result has isrc, id, ok, and either lyrics or an error and status. More than 10 items returns 400.\",\n    paramName: \"isrcs\",\n    paramDesc: \"Comma-separated ISRCs or track IDs, up to 10, for example QZHNC1933865,USJAY0900287.\",\n    example: \"QZHNC1933865,USJAY0900287\",\n    kind: \"json\",\n  },\n  {\n    path: \"/api/v1/get-info/\",\n    method: \"GET\",\n    summary: \"Track info\",\n    description: \"Returns the track info file as XML (UTF-8 text). It has the title, artist, label, duration and explicit flag. It can also have many optional fields: album, release date, BPM, key, language, composers, producers, publisher, tags, links and more.\",\n    paramName: \"isrc\",\n    example: \"QZHNC1933865\",\n    kind: \"text\",\n  },\n  {\n    path: \"/api/v1/get-artwork/\",\n    method: \"GET\",\n    summary: \"Cover artwork\",\n    description: \"Returns the cover artwork for a track as a JPEG image.\",\n    paramName: \"isrc\",\n    example: \"QZHNC1933865\",\n    kind: \"image\",\n  },\n  {\n    path: \"/api/v1/search-index/\",\n    method: \"GET\",\n    summary: \"Search the index\",\n    description: \"Searches the compact search index for tracks. Every word must match the title, artist, album, ISRC, tags, links or any other field. Returns JSON with a count and a page of matching tracks. Use limit (max 100, default 50) and offset to page through large results.\",\n    paramName: \"q\",\n    paramDesc: \"Words to search for, for example king von.\",\n    example: \"king von\",\n    kind: \"json\",\n  },\n  {\n    path: \"/api/v1/read-index/\",\n    method: \"GET\",\n    summary: \"Read index.json\",\n    description: \"Returns the whole index.json file as JSON. It has the track count and a list of all tracks with their fields.\",\n    paramName: \"\",\n    example: \"\",\n    kind: \"json\",\n  },\n  {\n    path: \"/health/\",\n    method: \"GET\",\n    summary: \"Health check\",\n    description: \"Returns JSON with ok true and status ok when the Worker is running. This route does not need a client ID or platform link.\",\n    paramName: \"\",\n    example: \"\",\n    kind: \"json\",\n  },\n  {\n    path: \"/api/v1/submit/\",\n    method: \"POST\",\n    summary: \"Submit a track\",\n    description: \"Adds a new track to the repo in one commit, or publishes lyrics for an existing track. For a new track, send JSON with optional id (an ISRC, or leave it out or empty to get a KURO ID from the validation workflow), metadata (title, artist, label, duration_ms, source, language, sync_type word or syllable, and optional fields), lyrics_ttml (TTML XML text) and artwork_jpeg_base64 (base64 JPEG, required). For an existing track, send only id and lyrics_ttml; the Worker keeps the existing metadata and artwork and checks the timing type. A syllable upload can replace word timing as an upgrade. Another word upload on a word track returns 409, and a word upload cannot target a syllable track (409). The Worker checks the XML, timing, word or syllable spans and metadata before it writes. Limit: 5 submissions per hour per IP. Use the Submit button on the page to send files.\",\n    body: \"{\\n  \\\"id\\\": \\\"USJAY0900287\\\",\\n  \\\"metadata\\\": {\\n    \\\"title\\\": \\\"Song title\\\",\\n    \\\"artist\\\": \\\"Artist\\\",\\n    \\\"label\\\": \\\"Label\\\",\\n    \\\"duration_ms\\\": 210000,\\n    \\\"source\\\": \\\"Community\\\",\\n    \\\"language\\\": \\\"en\\\"\\n  },\\n  \\\"lyrics_ttml\\\": \\\"<?xml version=\\\\\\\"1.0\\\\\\\" ...\\\"\\n}\",\n    noTry: true,\n    kind: \"json\",\n  },\n];\n\nfunction el(tag, cls, text) {\n  const n = document.createElement(tag);\n  if (cls) n.className = cls;\n  if (text !== undefined) n.textContent = text;\n  return n;\n}\n\nfunction docsFetch(url, method, body) {\n  const opts = {\n    method: method || \"GET\",\n    cache: \"no-store\",\n    headers: {\n      \"X-Client-ID\": \"API-Docs/1.0\",\n      \"X-Platform-Link\": location.origin,\n    },\n  };\n  if (body !== undefined && body !== null) {\n    opts.headers[\"Content-Type\"] = \"application/json\";\n    opts.body = body;\n  }\n  return fetch(url, opts);\n}\n\nfunction buildApiDocs() {\n  apiBase.textContent = location.origin + \"/api/v1\";\n  apiOps.innerHTML = \"\";\n  API_DOCS.forEach(function (doc) {\n    const method = doc.method || \"GET\";\n    const op = el(\"div\", \"op\");\n    const head = el(\"button\", \"op-head\");\n    head.type = \"button\";\n    head.setAttribute(\"aria-expanded\", \"false\");\n    head.appendChild(el(\"span\", \"op-method\" + (method === \"POST\" ? \" post\" : \"\"), method));\n    head.appendChild(el(\"code\", \"op-path\", doc.path));\n    head.appendChild(el(\"span\", \"op-summary\", doc.summary));\n    const chev = el(\"span\", \"op-chev\");\n    chev.innerHTML = '<i data-lucide=\"chevron-down\"></i>';\n    head.appendChild(chev);\n    op.appendChild(head);\n\n    const body = el(\"div\", \"op-body\");\n    body.appendChild(el(\"p\", \"op-desc\", doc.description));\n\n    const hasParam = !!doc.paramName;\n    if (hasParam) {\n      const table = el(\"table\", \"op-table\");\n      const thead = document.createElement(\"thead\");\n      const hr = document.createElement(\"tr\");\n      [\"Name\", \"In\", \"Required\", \"Type\", \"Description\"].forEach(function (h) {\n        hr.appendChild(el(\"th\", \"\", h));\n      });\n      thead.appendChild(hr);\n      table.appendChild(thead);\n      const tbody = document.createElement(\"tbody\");\n      const tr = document.createElement(\"tr\");\n      const nameTd = document.createElement(\"td\");\n      nameTd.appendChild(el(\"code\", \"\", doc.paramName));\n      nameTd.appendChild(el(\"span\", \"req-star\", \" *\"));\n      tr.appendChild(nameTd);\n      tr.appendChild(el(\"td\", \"\", \"query\"));\n      tr.appendChild(el(\"td\", \"\", \"Yes\"));\n      tr.appendChild(el(\"td\", \"\", \"string\"));\n      const descTd = document.createElement(\"td\");\n      if (doc.paramDesc) {\n        descTd.textContent = doc.paramDesc;\n      } else {\n        descTd.appendChild(document.createTextNode(\"Track ISRC or track ID, for example \"));\n        descTd.appendChild(el(\"code\", \"\", \"QZHNC1933865\"));\n        descTd.appendChild(document.createTextNode(\" or \"));\n        descTd.appendChild(el(\"code\", \"\", \"KURO-ABCD2345\"));\n        descTd.appendChild(document.createTextNode(\".\"));\n      }\n      tr.appendChild(descTd);\n      tbody.appendChild(tr);\n      table.appendChild(tbody);\n      body.appendChild(table);\n    }\n\n    let bodyInput = null;\n    if (doc.body) {\n      const bodyWrap = el(\"div\", \"try-body\");\n      bodyWrap.appendChild(el(\"label\", \"\", \"Request body (JSON):\"));\n      bodyInput = document.createElement(\"textarea\");\n      bodyInput.className = \"try-json\";\n      bodyInput.rows = 5;\n      bodyInput.spellcheck = false;\n      bodyInput.value = doc.body;\n      bodyInput.setAttribute(\"aria-label\", \"Request body JSON\");\n      bodyWrap.appendChild(bodyInput);\n      body.appendChild(bodyWrap);\n    }\n\n    const tryRow = el(\"div\", \"try\");\n    let input = null;\n    if (hasParam) {\n      tryRow.appendChild(el(\"label\", \"\", \"Try it out:\"));\n      input = document.createElement(\"input\");\n      input.type = \"text\";\n      input.value = doc.example;\n      input.spellcheck = false;\n      input.autocomplete = \"off\";\n      input.setAttribute(\"aria-label\", doc.paramName);\n      tryRow.appendChild(input);\n    }\n    if (!doc.noTry) {\n      const exec = el(\"button\", \"btn-exec\", \"Execute\");\n      exec.type = \"button\";\n      tryRow.appendChild(exec);\n      body.appendChild(tryRow);\n      body.appendChild(el(\"p\", \"op-note\", \"Try it sends X-Client-ID: API-Docs/1.0 and X-Platform-Link: this page's origin. You do not need a permission code.\"));\n\n      const resp = el(\"div\", \"resp\");\n      const respHead = el(\"div\", \"resp-head\");\n      const status = el(\"span\", \"resp-status\", \"\");\n      const meta = el(\"span\", \"resp-meta\", \"\");\n      respHead.appendChild(status);\n      respHead.appendChild(meta);\n      resp.appendChild(respHead);\n      const respPre = el(\"pre\", \"resp-body\", \"\");\n      respPre.hidden = true;\n      resp.appendChild(respPre);\n      const respImg = document.createElement(\"img\");\n      respImg.className = \"resp-img\";\n      respImg.alt = \"Artwork response\";\n      respImg.hidden = true;\n      resp.appendChild(respImg);\n      body.appendChild(resp);\n\n      async function execute() {\n        const val = input ? input.value.trim() : \"\";\n        if (input && !val) { input.focus(); return; }\n        let payload;\n        if (bodyInput) {\n          try { payload = JSON.stringify(JSON.parse(bodyInput.value)); }\n          catch (err) {\n            resp.classList.add(\"show\");\n            status.textContent = \"Invalid JSON\";\n            status.className = \"resp-status err\";\n            meta.textContent = \"\";\n            respPre.textContent = \"Fix the request body JSON first: \" + err.message;\n            respPre.hidden = false;\n            respImg.hidden = true;\n            return;\n          }\n        }\n        resp.classList.add(\"show\");\n        respPre.hidden = true;\n        respImg.hidden = true;\n        respPre.textContent = \"\";\n        meta.textContent = \"\";\n        status.textContent = \"Loading...\";\n        status.className = \"resp-status\";\n        exec.disabled = true;\n        const started = performance.now();\n        const url = input ? doc.path + \"?\" + doc.paramName + \"=\" + encodeURIComponent(val) : doc.path;\n        try {\n          const res = await docsFetch(url, method, payload);\n          const ms = Math.round(performance.now() - started);\n          status.textContent = res.status + (res.statusText ? \" \" + res.statusText : \"\");\n          status.className = \"resp-status \" + (res.ok ? \"ok\" : \"err\");\n          const ct = res.headers.get(\"content-type\") || \"\";\n          const isrcHdr = res.headers.get(\"x-isrc\");\n          meta.textContent = ms + \" ms\" + (isrcHdr ? \" \\u00b7 ISRC \" + isrcHdr : \"\");\n          if (doc.kind === \"image\" && res.ok) {\n            respImg.src = URL.createObjectURL(await res.blob());\n            respImg.hidden = false;\n          } else {\n            const text = await res.text();\n            let out = text;\n            if (doc.kind !== \"text\" || ct.includes(\"json\")) {\n              try { out = JSON.stringify(JSON.parse(text), null, 2); } catch (err) {}\n            }\n            if (out.length > 4000) out = out.slice(0, 4000) + \"\\n\\u2026 (\" + text.length + \" characters in total)\";\n            respPre.textContent = out;\n            respPre.hidden = false;\n          }\n        } catch (err) {\n          status.textContent = \"Request failed\";\n          status.className = \"resp-status err\";\n          meta.textContent = \"\";\n          respPre.textContent = String(err && err.message ? err.message : err);\n          respPre.hidden = false;\n        } finally {\n          exec.disabled = false;\n        }\n      }\n      exec.addEventListener(\"click\", execute);\n      if (input) {\n        input.addEventListener(\"keydown\", function (e) {\n          if (e.key === \"Enter\") { e.preventDefault(); execute(); }\n        });\n      }\n    } else {\n      body.appendChild(tryRow);\n    }\n    op.appendChild(body);\n    apiOps.appendChild(op);\n\n    head.addEventListener(\"click\", function () {\n      const open = op.classList.toggle(\"open\");\n      head.setAttribute(\"aria-expanded\", open ? \"true\" : \"false\");\n    });\n  });\n  icons();\n}\n\nfunction openApi() {\n  apiModal.hidden = false;\n  document.body.classList.add(\"modal-open\");\n  try { apiClose.focus(); } catch (err) {}\n}\n\nfunction closeApi() {\n  apiModal.hidden = true;\n  if (modal.hidden) document.body.classList.remove(\"modal-open\");\n}\n\napiOpen.addEventListener(\"click\", openApi);\napiClose.addEventListener(\"click\", closeApi);\napiModal.addEventListener(\"mousedown\", function (e) {\n  if (e.target === apiModal) closeApi();\n});\n\n\nfunction openSubmit() {\n  submitModal.hidden = false;\n  document.body.classList.add(\"modal-open\");\n  try { submitClose.focus(); } catch (err) {}\n}\nfunction closeSubmit() {\n  submitModal.hidden = true;\n  if (modal.hidden && apiModal.hidden) document.body.classList.remove(\"modal-open\");\n}\nsubmitOpen.addEventListener(\"click\", openSubmit);\nsubmitClose.addEventListener(\"click\", closeSubmit);\nsubmitModal.addEventListener(\"mousedown\", function (e) {\n  if (e.target === submitModal) closeSubmit();\n});\n\nfunction bytesToB64(bytes) {\n  let bin = \"\";\n  const chunk = 0x8000;\n  for (let i = 0; i < bytes.length; i += chunk) {\n    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));\n  }\n  return btoa(bin);\n}\n\nasync function readLyricsUpload(file) {\n  const bytes = new Uint8Array(await file.arrayBuffer());\n  if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {\n    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(\"gzip\"));\n    return await new Response(stream).text();\n  }\n  return new TextDecoder(\"utf-8\", { fatal: true }).decode(bytes);\n}\n\nasync function readArtworkUpload(file) {\n  if (!file) throw new Error(\"Pick a JPEG artwork file first.\");\n  if (file.type && file.type !== \"image/jpeg\") throw new Error(\"Artwork must be a JPEG file.\");\n  const bytes = new Uint8Array(await file.arrayBuffer());\n  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new Error(\"Artwork must be a JPEG file.\");\n  return bytesToB64(bytes);\n}\n\nsubmitForm.addEventListener(\"submit\", async function (e) {\n  e.preventDefault();\n  submitStatus.className = \"submit-status\";\n  submitStatus.textContent = \"\";\n  const fd = new FormData(submitForm);\n  const file = submitLyrics.files && submitLyrics.files[0];\n  if (!file) {\n    submitStatus.className = \"submit-status err\";\n    submitStatus.textContent = \"Pick a lyrics file first.\";\n    return;\n  }\n  const artFile = submitArt.files && submitArt.files[0];\n  if (!artFile) {\n    submitStatus.className = \"submit-status err\";\n    submitStatus.textContent = \"Pick a JPEG artwork file first.\";\n    return;\n  }\n  submitSend.disabled = true;\n  submitStatus.textContent = \"Reading files...\";\n  try {\n    const metadata = {};\n    const keys = [\"title\", \"artist\", \"label\", \"source\", \"language\", \"album\", \"sync_type\", \"key\", \"time_signature\", \"bpm\", \"preview_url\", \"file_format\", \"composers\", \"lyricists\", \"producers\", \"publisher\", \"copyright\", \"release_date\", \"release_country\", \"release_type\", \"upc\", \"iswc\", \"catalog_number\"];\n    for (const key of keys) {\n      const v = String(fd.get(key) || \"\").trim();\n      if (v) metadata[key] = v;\n    }\n    metadata.duration_ms = Number(String(fd.get(\"duration_ms\") || \"\").trim());\n    const rawTags = String(fd.get(\"tags\") || \"\").trim();\n    if (rawTags) metadata.tags = rawTags.split(\",\").map(function (s) { return s.trim(); }).filter(Boolean);\n    metadata.explicit = !!fd.get(\"explicit\");\n    const lyrics = await readLyricsUpload(file);\n    const artwork = await readArtworkUpload(submitArt.files && submitArt.files[0]);\n    const payload = {\n      id: String(fd.get(\"id\") || \"\").trim().toUpperCase(),\n      metadata: metadata,\n      lyrics_ttml: lyrics,\n    };\n    if (artwork) payload.artwork_jpeg_base64 = artwork;\n    submitStatus.textContent = \"Submitting...\";\n    const res = await apiPost(API + \"/submit/\", payload);\n    let data = null;\n    try { data = await res.json(); } catch (err) {}\n    if (!res.ok) throw new Error((data && data.error) || (\"HTTP \" + res.status));\n    submitStatus.className = \"submit-status ok\";\n    submitStatus.textContent = data.id ? (\"Submitted \" + data.id + \". The workflow will add it to the catalog in a few minutes.\") : \"Submitted. The workflow will assign a KURO ID and add it to the catalog in a few minutes.\";\n    submitForm.reset();\n  } catch (err) {\n    submitStatus.className = \"submit-status err\";\n    submitStatus.textContent = String(err && err.message ? err.message : err);\n  } finally {\n    submitSend.disabled = false;\n  }\n});\n\nbuildApiDocs();\nicons();\nloadTracks();\n</script>\n";
