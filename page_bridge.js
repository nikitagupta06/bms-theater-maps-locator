/**
 * BookMyShow Theater Maps Locator - Page Bridge (MAIN World)
 * Passively inspects fetch/XHR JSON responses and initial hydration state on BookMyShow
 * booking pages to capture exact venue addresses and coordinates without altering responses.
 */
(function () {
  if (window.__bmsMapsBridgeInstalled) return;
  window.__bmsMapsBridgeInstalled = true;

  const BRIDGE_SOURCE = 'bms-maps-bridge';
  const LAT_KEYS = ['lat', 'latitude', 'venueLat', 'VenueLatitude', 'geoLat', 'Lat'];
  const LON_KEYS = ['lon', 'lng', 'longitude', 'venueLon', 'venueLng', 'VenueLongitude', 'geoLon', 'Long'];
  const NAME_KEYS = ['venueName', 'VenueName', 'cinemaName', 'CinemaName', 'theaterName', 'theatreName', 'name', 'Name', 'title', 'Title'];
  const VENUE_CODE_KEYS = ['venueCode', 'VenueCode', 'cinemaCode', 'CinemaCode', 'vc', 'VC', 'venueId', 'VenueId', 'code', 'Code'];
  const VENUE_URL_KEYS = ['venueUrl', 'VenueUrl', 'ctaUrl', 'url', 'Url', 'href', 'link'];
  const ADDR_KEYS = [
    'venueAddress', 'VenueAddress', 'address', 'Address',
    'address1', 'Address1', 'subRegionName', 'SubRegionName',
    'locality', 'Locality', 'area', 'Area'
  ];

  // Buffer captured venues for the active route so rescan replays only the current page's venues
  const capturedVenuesMap = new Map();
  const initialPagePathname = window.location.pathname;
  let lastCapturedPathname = window.location.pathname;

  function extractPathCitySlug(pathname) {
    const m = String(pathname || '').match(/\/(?:movies|cinemas)\/([^/?#]+)\//i);
    return m && m[1] ? m[1].toLowerCase().trim() : '';
  }

  function extractPathDate(rawUrl) {
    const m = String(rawUrl || '').match(/(?:\/|datecode=|date=)(\d{8})(?:\/|\?|&|#|\.json|$)/i);
    return m && m[1] ? m[1] : '';
  }

  function extractJsonCityName(data) {
    if (!data || typeof data !== 'object') return '';
    try {
      const checkObj = (o) => {
        if (!o || typeof o !== 'object') return '';
        for (const k of ['cityName', 'regionName', 'city', 'regionSlug']) {
          if (typeof o[k] === 'string' && o[k].trim().length >= 2 && o[k].trim().length <= 40) {
            return o[k].toLowerCase().trim().replace(/\s+/g, '-');
          }
        }
        return '';
      };
      return checkObj(data) || checkObj(data.meta) || checkObj(data.props && data.props.pageProps);
    } catch (e) {}
    return '';
  }

  function shouldInspectUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      if (typeof URL === 'function') {
        const parsed = new URL(rawUrl, window.location.origin);
        const host = parsed.hostname.toLowerCase();
        if (host !== 'in.bookmyshow.com' && !host.endsWith('.bookmyshow.com') && parsed.origin !== window.location.origin) {
          return false;
        }
        const p = parsed.pathname.toLowerCase();
        return p.includes('/api/') || p.includes('/_next/data/');
      }
      const lower = rawUrl.toLowerCase();
      return lower.includes('/api/') || lower.includes('/_next/data/');
    } catch (e) {
      return false;
    }
  }

  function syncRouteBuffer() {
    const currentPath = window.location.pathname;
    if (currentPath !== lastCapturedPathname) {
      const prevCitySlug = extractPathCitySlug(lastCapturedPathname);
      lastCapturedPathname = currentPath;
      const newCitySlug = extractPathCitySlug(currentPath);
      const newDate = extractPathDate(currentPath);
      for (const [k, entry] of capturedVenuesMap.entries()) {
        const entryCity = (entry && (entry.citySlug || entry.batchCity)) || '';
        const matchesNewCity = newCitySlug && entryCity && (
          entryCity === newCitySlug ||
          (entryCity === 'bangalore' && newCitySlug === 'bengaluru') ||
          (entryCity === 'bengaluru' && newCitySlug === 'bangalore')
        );
        const citySwitched = Boolean(prevCitySlug && newCitySlug && prevCitySlug !== newCitySlug);
        const matchesNewDate = Boolean(newDate && entry && entry.batchDate && entry.batchDate === newDate);
        const keep = matchesNewCity && (matchesNewDate || (citySwitched && (!entry.batchDate || !newDate)));
        if (!keep) {
          capturedVenuesMap.delete(k);
        }
      }
    }
  }
  // Passively observed non-sensitive BMS routing headers (never stores cookies or credentials)
  const capturedBmsHeaders = {
    'x-app-code': 'WEB',
    'x-platform': 'WEB',
    'x-platform-code': 'WEB'
  };
  const ALLOWED_CAPTURE_HEADER_NAMES = new Set([
    'x-app-code', 'x-platform', 'x-platform-code', 'x-region-code', 'x-region-slug'
  ]);
  const MAX_CAPTURED_VENUES = 300;

  function parseCoord(obj, keys, min, max) {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
        const val = parseFloat(obj[k]);
        if (Number.isFinite(val) && val >= min && val <= max) {
          return val;
        }
      }
    }
    return null;
  }

  const IGNORED_BRANCH_KEYS = new Set([
    'seo', 'footer', 'header', 'nav', 'menu', 'menus', 'breadcrumb', 'breadcrumbs',
    'movies', 'movie', 'events', 'plays', 'sports', 'activities', 'offers', 'stream',
    'genres', 'languages', 'formats', 'cities', 'regions', 'states', 'filters', 'facets',
    'recommendations', 'recommended', 'similar', 'upcoming', 'comingsoon', 'nowshowing',
    'trending', 'popular', 'popularcinemas', 'topcinemas', 'banners', 'carousels',
    'analytics', 'meta', 'links', 'seolinks', 'searchsuggestions', 'allcities'
  ]);
  const VENUE_ARRAY_KEYS = new Set([
    'venues', 'cinemas', 'theaters', 'theatres', 'showdetails', 'venuelist', 'cinemalist'
  ]);

  function parseCitySlugFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return '';
    const m = rawUrl.match(/\/cinemas\/([^/?#]+)\/[^/?#]+/i);
    return m && m[1] ? m[1].toLowerCase().trim() : '';
  }

  function extractCitySlug(obj) {
    const inspectTarget = (target) => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) return '';
      for (let i = 0; i < VENUE_URL_KEYS.length; i++) {
        const slug = parseCitySlugFromUrl(target[VENUE_URL_KEYS[i]]);
        if (slug) return slug;
      }
      return '';
    };
    return inspectTarget(obj) || inspectTarget(obj.venue) || inspectTarget(obj.venueDetails) || '';
  }

  function parseVenueCodeFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return '';
    const cinemaMatch = rawUrl.match(/\/cinemas\/[^/]+\/[^/?#]+\/(?:buytickets\/)?([A-Za-z0-9]{2,12})(?:\/|\?|#|$)/i);
    if (cinemaMatch && cinemaMatch[1]) return cinemaMatch[1].toUpperCase();
    return '';
  }

  function extractVenueCode(obj, parentKey = '') {
    const inspectObj = (target) => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) return '';
      for (let i = 0; i < VENUE_CODE_KEYS.length; i++) {
        const val = target[VENUE_CODE_KEYS[i]];
        if (typeof val === 'string') {
          const trimmed = val.trim();
          if (/^[A-Za-z0-9_-]{2,12}$/.test(trimmed)) {
            return trimmed.toUpperCase();
          }
        }
      }
      for (let i = 0; i < VENUE_URL_KEYS.length; i++) {
        const code = parseVenueCodeFromUrl(target[VENUE_URL_KEYS[i]]);
        if (code) return code;
      }
      return '';
    };

    const direct = inspectObj(obj);
    if (direct) return direct;

    for (const nestedKey of ['venue', 'venueDetails', 'additionalData', 'info']) {
      const nestedCode = inspectObj(obj[nestedKey]);
      if (nestedCode) return nestedCode;
    }

    if (parentKey && /^[A-Z0-9]{3,6}$/.test(parentKey)) {
      return parentKey;
    }
    return '';
  }

  function hasVenueProof(obj, containerKey, parentKey = '') {
    if (containerKey && VENUE_ARRAY_KEYS.has(containerKey.toLowerCase())) return true;
    if (parentKey && /^[A-Z0-9]{3,6}$/.test(parentKey) && (obj.venueName || obj.VenueName || obj.cinemaName || obj.showDetails || obj.showtimes)) {
      return true;
    }
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const lk = keys[i].toLowerCase();
      if (
        lk === 'venuecode' || lk === 'cinemacode' || lk === 'vc' || lk === 'venueaddress' ||
        lk === 'venuename' || lk === 'cinemaname' || lk === 'showdetails' ||
        lk === 'showtimes' || lk === 'shows' || lk === 'sessions' ||
        lk === 'venuelatitude' || lk === 'venuelongitude' || lk === 'iscinema'
      ) {
        return true;
      }
    }
    return false;
  }

  function extractFromObject(obj, containerKey, parentKey = '') {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (!hasVenueProof(obj, containerKey, parentKey)) return null;

    let venueName = '';
    for (const k of NAME_KEYS) {
      if (typeof obj[k] === 'string' && obj[k].trim().length >= 5 && obj[k].trim().length <= 100) {
        venueName = obj[k].trim();
        break;
      }
    }
    if (!venueName) return null;

    const venueCode = extractVenueCode(obj, parentKey);
    const citySlug = extractCitySlug(obj);
    let lat = parseCoord(obj, LAT_KEYS, 6, 38);
    let lon = parseCoord(obj, LON_KEYS, 68, 98);

    // Check common nested geo objects (e.g. geo / location / coordinates)
    if (lat === null || lon === null) {
      for (const nestedKey of ['geo', 'location', 'coordinates', 'coords', 'geoCode']) {
        const nested = obj[nestedKey];
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          if (lat === null) lat = parseCoord(nested, LAT_KEYS, 6, 38);
          if (lon === null) lon = parseCoord(nested, LON_KEYS, 68, 98);
        }
      }
    }

    let address = '';
    for (const k of ADDR_KEYS) {
      if (typeof obj[k] === 'string' && obj[k].trim().length > 4) {
        address = obj[k].trim();
        break;
      }
    }

    if ((lat !== null && lon !== null) || address || venueCode) {
      return {
        name: venueName,
        ...(venueCode ? { venueCode } : {}),
        ...(citySlug ? { citySlug } : {}),
        ...(lat !== null && lon !== null ? { lat, lon } : {}),
        ...(address ? { address } : {})
      };
    }
    return null;
  }

  function inspectPayloadStructure(root) {
    const found = [];
    const seen = new WeakSet();
    let hasShowtimeData = false;

    function walk(node, depth, containerKey, parentKey) {
      if (!node || typeof node !== 'object' || depth > 24 || seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1, containerKey, '');
        }
        return;
      }

      const extracted = extractFromObject(node, containerKey, parentKey);
      if (extracted) {
        found.push(extracted);
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const lk = k.toLowerCase();
        if (lk === 'showdetails' || lk === 'showtimes' || lk === 'shows' || lk === 'sessions') {
          hasShowtimeData = true;
        }
        if (IGNORED_BRANCH_KEYS.has(lk)) continue;
        const val = node[k];
        if (val && typeof val === 'object') {
          walk(val, depth + 1, Array.isArray(val) ? k : containerKey, Array.isArray(val) ? '' : k);
        }
      }
    }

    walk(root, 0, '', '');
    return { venues: found, hasShowtimeData };
  }

  function recordVenues(venues, { replace = false, isList = true, batchCity = '', batchDate = '' } = {}) {
    if (!Array.isArray(venues)) return;
    syncRouteBuffer();
    if (replace) {
      capturedVenuesMap.clear();
    }
    for (let i = 0; i < venues.length; i++) {
      const v = venues[i];
      if (!v || !v.name) continue;
      const key = v.name.toLowerCase().trim();
      const prev = capturedVenuesMap.get(key) || {};
      if (!capturedVenuesMap.has(key) && capturedVenuesMap.size >= MAX_CAPTURED_VENUES) {
        const oldestKey = capturedVenuesMap.keys().next().value;
        if (oldestKey !== undefined) capturedVenuesMap.delete(oldestKey);
      }
      capturedVenuesMap.set(key, {
        ...prev,
        ...v,
        inShowtimesList: Boolean(isList || prev.inShowtimesList),
        ...(batchCity ? { batchCity } : {}),
        ...(batchDate ? { batchDate } : {})
      });
    }
  }

  function publishVenues(venues, opts = {}) {
    if (!venues || venues.length === 0) return;
    recordVenues(venues, opts);
    try {
      window.postMessage(
        {
          source: BRIDGE_SOURCE,
          type: 'venues',
          venues: venues,
          replace: Boolean(opts.replace),
          isList: opts.isList !== false,
          ...(opts.batchCity ? { batchCity: opts.batchCity } : {}),
          ...(opts.batchDate ? { batchDate: opts.batchDate } : {})
        },
        window.location.origin
      );
    } catch (e) {}
  }

  function inspectJsonPayload(data, publishNow = true, sourceUrl = '') {
    if (!data || typeof data !== 'object') return;
    const { venues, hasShowtimeData } = inspectPayloadStructure(data);
    if (venues.length > 0) {
      const lowerUrl = String(sourceUrl || '').toLowerCase();
      const lowerHref = String(window.location.href || '').toLowerCase();
      const isShowtimesBatch = !lowerUrl.includes('/cinema/showcase') && (
        (Boolean(lowerHref) && lowerUrl === lowerHref) ||
        lowerUrl.includes('showtimes') ||
        lowerUrl.includes('showdetails') ||
        lowerUrl.includes('primary-dynamic') ||
        lowerUrl.includes('_next/data') ||
        (venues.length >= 2 && hasShowtimeData)
      );
      const batchCity = extractPathCitySlug(sourceUrl) || extractJsonCityName(data) || extractPathCitySlug(window.location.pathname);
      const batchDate = extractPathDate(sourceUrl);
      const opts = { replace: isShowtimesBatch, isList: isShowtimesBatch, batchCity, batchDate };
      if (publishNow) {
        publishVenues(venues, opts);
      } else {
        recordVenues(venues, opts);
      }
    }
  }

  // 1. Passively tap same-origin BMS /api/ and /_next/data/ fetch() responses
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const rawUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
      const promise = origFetch.apply(this, args);
      if (window.location.pathname.includes('/buytickets') && shouldInspectUrl(rawUrl)) {
        promise.then((response) => {
          try {
            if (!response || !response.ok) return;
            const ct = ((response.headers && response.headers.get('content-type')) || '').toLowerCase();
            if (!ct.includes('json') && !ct.includes('text/plain') && ct !== '') return;
            response.clone().text().then((rawText) => {
              const trimmed = (rawText || '').trim();
              if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
                inspectJsonPayload(JSON.parse(trimmed), true, response.url || rawUrl);
              }
            }).catch(() => {});
          } catch (e) {}
        }).catch(() => {});
      }
      return promise;
    };
  }

  // 2. Passively record non-sensitive BMS app headers and tap same-origin XMLHttpRequest JSON responses
  const origOpen = XMLHttpRequest.prototype.open;
  if (typeof origOpen === 'function') {
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this._bmsUrl = typeof url === 'string' ? url : '';
      return origOpen.apply(this, [method, url, ...rest]);
    };
  }

  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  if (typeof origSetHeader === 'function') {
    XMLHttpRequest.prototype.setRequestHeader = function (header, value) {
      try {
        if (typeof header === 'string' && typeof value === 'string') {
          const lh = header.toLowerCase();
          if (ALLOWED_CAPTURE_HEADER_NAMES.has(lh) && value.length < 120) {
            capturedBmsHeaders[lh] = value;
          }
        }
      } catch (e) {}
      return origSetHeader.apply(this, arguments);
    };
  }

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      try {
        if (!window.location.pathname.includes('/buytickets')) return;
        const xhrUrl = this.responseURL || this._bmsUrl || '';
        if (!shouldInspectUrl(xhrUrl)) return;
        if (this.responseType === 'json' && this.response) {
          inspectJsonPayload(this.response, true, xhrUrl);
        } else if ((!this.responseType || this.responseType === 'text') && typeof this.responseText === 'string') {
          const trimmed = this.responseText.trim();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            inspectJsonPayload(JSON.parse(trimmed), true, xhrUrl);
          }
        }
      } catch (e) {}
    }, { once: true });
    return origSend.apply(this, args);
  };

  // 3. Scan hydration globals only on initial SSR route, and replay consolidated capture buffer on rescan
  function scanInitialGlobals(publishNow = true) {
    try {
      syncRouteBuffer();
      if (window.location.pathname !== initialPagePathname) return;
      if (window.__NEXT_DATA__) inspectJsonPayload(window.__NEXT_DATA__, publishNow, window.location.href);
      if (window.__INITIAL_STATE__) inspectJsonPayload(window.__INITIAL_STATE__, publishNow, window.location.href);
    } catch (e) {}
  }

  function replayCapturedVenues() {
    try {
      syncRouteBuffer();
      if (capturedVenuesMap.size > 0) {
        const items = Array.from(capturedVenuesMap.values());
        const batchCity = (items[0] && items[0].batchCity) || extractPathCitySlug(window.location.pathname);
        const batchDate = (items[0] && items[0].batchDate) || '';
        const listItems = items.filter(i => i.inShowtimesList);
        if (listItems.length > 0) {
          publishVenues(listItems, { replace: true, isList: true, batchCity, batchDate });
        }
        const extraItems = items.filter(i => !i.inShowtimesList);
        if (extraItems.length > 0) {
          publishVenues(extraItems, { replace: false, isList: false, batchCity });
        }
      }
    } catch (e) {}
  }

  if (typeof history !== 'undefined') {
    const wrapHistory = (method) => {
      const orig = history[method];
      if (typeof orig === 'function') {
        history[method] = function (...args) {
          const ret = orig.apply(this, args);
          syncRouteBuffer();
          return ret;
        };
      }
    };
    wrapHistory('pushState');
    wrapHistory('replaceState');
  }
  window.addEventListener('popstate', syncRouteBuffer);

  function xhrJsonGet(url) {
    return new Promise((resolve) => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.timeout = 5000;
        xhr.withCredentials = true;
        xhr.setRequestHeader('Accept', 'application/json, text/plain, */*');
        const keys = Object.keys(capturedBmsHeaders);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (capturedBmsHeaders[k] !== undefined) {
            try { xhr.setRequestHeader(k, capturedBmsHeaders[k]); } catch (e) {}
          }
        }
        xhr.onload = function () {
          try {
            if (xhr.status === 403 || xhr.status === 429) {
              resolve({ blocked: true });
              return;
            }
            if (xhr.status >= 200 && xhr.status < 300 && xhr.responseText) {
              resolve({ data: JSON.parse(xhr.responseText) });
              return;
            }
          } catch (e) {}
          resolve(null);
        };
        xhr.onerror = () => resolve(null);
        xhr.ontimeout = () => resolve(null);
        xhr.onabort = () => resolve(null);
        origSend.apply(xhr);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function fetchShowcaseVenue(requestId, venueCode) {
    const reply = (ok, venue = null, rateLimited = false) => {
      try {
        window.postMessage(
          { source: BRIDGE_SOURCE, type: 'showcase_result', requestId, ok, venue, ...(rateLimited ? { rateLimited: true } : {}) },
          window.location.origin
        );
      } catch (e) {}
    };

    const normalizedCode = typeof venueCode === 'string' ? venueCode.trim().toUpperCase() : '';
    if (!/^[A-Z0-9_-]{2,12}$/.test(normalizedCode) || typeof requestId !== 'string' || requestId.length > 64) {
      reply(false);
      return;
    }

    try {
      const url = `${window.location.origin}/api/movies/v1/cinema/showcase?vc=${encodeURIComponent(normalizedCode)}`;
      let payload = null;
      let rateLimited = false;
      if (typeof origFetch === 'function') {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timeoutId = controller ? setTimeout(() => controller.abort(), 5000) : null;
        try {
          const response = await origFetch(url, {
            credentials: 'same-origin',
            headers: {
              'Accept': 'application/json, text/plain, */*',
              ...capturedBmsHeaders
            },
            ...(controller ? { signal: controller.signal } : {})
          });
          if (response && (response.status === 403 || response.status === 429)) {
            rateLimited = true;
          } else if (response && response.ok) {
            const rawText = await response.text();
            payload = JSON.parse(rawText);
          }
        } catch (e) {} finally {
          if (timeoutId) clearTimeout(timeoutId);
        }
      }

      if (rateLimited) {
        reply(false, null, true);
        return;
      }

      if (!payload) {
        const xhrRes = await xhrJsonGet(url);
        if (xhrRes && xhrRes.blocked) {
          reply(false, null, true);
          return;
        }
        payload = xhrRes && xhrRes.data ? xhrRes.data : null;
      }

      const data = payload && payload.data;
      if (!data || typeof data !== 'object') {
        reply(false);
        return;
      }

      const lat = parseCoord(data, LAT_KEYS, 6, 38);
      const lon = parseCoord(data, LON_KEYS, 68, 98);
      const venueName = (data.venueName || '').trim();
      const address = (data.venueAddress || '').trim();
      const resolvedCode = (data.venueCode || normalizedCode).trim().toUpperCase();

      if (lat !== null && lon !== null) {
        const venue = {
          venueCode: resolvedCode,
          name: venueName,
          lat,
          lon,
          ...(address ? { address } : {})
        };
        if (venueName) publishVenues([venue]);
        reply(true, venue);
        return;
      }
      reply(false, address ? { venueCode: resolvedCode, name: venueName, address } : null);
    } catch (e) {
      reply(false);
    }
  }

  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      !event.data ||
      event.data.source !== 'bms-maps-content'
    ) {
      return;
    }
    if (event.data.type === 'clear_venues') {
      lastCapturedPathname = window.location.pathname;
      capturedVenuesMap.clear();
    } else if (event.data.type === 'rescan') {
      scanInitialGlobals(false);
      replayCapturedVenues();
    } else if (event.data.type === 'fetch_showcase') {
      fetchShowcaseVenue(event.data.requestId, event.data.venueCode);
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => scanInitialGlobals(true), { once: true });
  } else {
    scanInitialGlobals(true);
  }
})();
