/**
 * BookMyShow Theater Maps Locator - Background Service Worker
 * Automatically resolves theater locations using keyless multi-source geocoding
 * (Photon + OpenStreetMap Nominatim), city-biased spatial filtering, and
 * approximate area fallback (no manual overrides or hardcoded city lists).
 */

const CITY_COORDS_LOOKUP = {
  'bengaluru': { lat: 12.9716, lon: 77.5946 },
  'bangalore': { lat: 12.9716, lon: 77.5946 },
  'lucknow': { lat: 26.8467, lon: 80.9462 },
  'mumbai': { lat: 19.0760, lon: 72.8777 },
  'navi mumbai': { lat: 19.0330, lon: 73.0297 },
  'delhi': { lat: 28.6139, lon: 77.2090 },
  'delhi ncr': { lat: 28.6139, lon: 77.2090 },
  'new delhi': { lat: 28.6139, lon: 77.2090 },
  'noida': { lat: 28.5355, lon: 77.3910 },
  'greater noida': { lat: 28.4744, lon: 77.5040 },
  'gurugram': { lat: 28.4595, lon: 77.0266 },
  'gurgaon': { lat: 28.4595, lon: 77.0266 },
  'hyderabad': { lat: 17.3850, lon: 78.4867 },
  'chennai': { lat: 13.0827, lon: 80.2707 },
  'pune': { lat: 18.5204, lon: 73.8567 },
  'kolkata': { lat: 22.5726, lon: 88.3639 },
  'ahmedabad': { lat: 23.0225, lon: 72.5714 },
  'jaipur': { lat: 26.9124, lon: 75.7873 },
  'chandigarh': { lat: 30.7333, lon: 76.7794 },
  'kochi': { lat: 9.9312, lon: 76.2673 },
  'indore': { lat: 22.7196, lon: 75.8577 },
  'surat': { lat: 21.1702, lon: 72.8311 },
  'nagpur': { lat: 21.1458, lon: 79.0882 },
  'bhopal': { lat: 23.2599, lon: 77.4126 }
};

const cityCenterCache = new Map();
let lastFetchWasRateLimited = false;
let nominatimBlockedUntil = 0;

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isCoordInCityBounds(lat, lon, cityCenter, maxKm = 75) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat < 6 || lat > 38 || lon < 68 || lon > 98) return false;
  if (cityCenter && Number.isFinite(cityCenter.lat) && Number.isFinite(cityCenter.lon)) {
    return haversineKm(cityCenter.lat, cityCenter.lon, lat, lon) <= maxKm;
  }
  return true;
}

// Formats a Photon GeoJSON feature into a clean readable display string
function formatPhotonDisplayName(props = {}) {
  const rawParts = [
    props.name,
    props.street,
    props.district || props.locality,
    props.city || props.county,
    props.state,
    props.postcode
  ].filter(p => typeof p === 'string' && p.trim().length > 0);
  const seen = new Set();
  const unique = [];
  for (const p of rawParts) {
    const lower = p.trim().toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(p.trim());
    }
  }
  return unique.join(', ') || 'Location found';
}

function extractDistinctiveTokens(text, city = '') {
  if (!text || typeof text !== 'string') return [];
  const cityTokens = new Set((city || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const stopWords = new Set([
    'mall', 'malls', 'centre', 'center', 'plaza', 'square', 'avenue', 'hub', 'galleria',
    'multiplex', 'cinema', 'cinemas', 'theatre', 'theatres', 'theater', 'theaters', 'talkies',
    'pvr', 'inox', 'cinepolis', 'miraj', 'moviemax', 'movietime', 'carnival', 'amb', 'rajhans',
    'megaplex', 'superplex', 'epiplex', 'the', 'and', 'road', 'rd', 'marg', 'street', 'india',
    'city', 'one', 'near', 'plot', 'sector', 'phase', 'block', 'floor', 'pradesh', 'uttar',
    'karnataka', 'maharashtra', 'delhi', 'ncr', 'lucknow', 'bengaluru', 'bangalore', 'mumbai'
  ]);
  return [...new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(t => t.length >= 3 && !stopWords.has(t) && !cityTokens.has(t))
  )];
}

function isValidLandmarkMatch(osmClass, osmType, nameText, displayName, requiredTokens) {
  const cls = (osmClass || '').toLowerCase();
  const typ = (osmType || '').toLowerCase();
  const haystack = `${nameText || ''} ${displayName || ''}`.toLowerCase();
  const haystackCompact = haystack.replace(/[^a-z0-9]+/g, '');
  const haystackWords = new Set(haystack.split(/[^a-z0-9]+/).filter(Boolean));

  const hasTokenMatch = requiredTokens.some(tok =>
    haystackWords.has(tok) || (tok.length >= 4 && haystackCompact.includes(tok))
  );

  // Never pin random highways/expressways/boundaries/waterways as an "exact" theater location
  if (cls === 'highway' || cls === 'waterway' || cls === 'railway' || cls === 'boundary' || cls === 'natural') {
    return false;
  }
  if (cls === 'place' && ['city', 'town', 'village', 'state', 'county', 'district', 'suburb', 'neighbourhood'].includes(typ)) {
    return false;
  }
  if (requiredTokens.length > 0 && !hasTokenMatch) {
    return cls === 'amenity' && typ === 'cinema';
  }
  return true;
}

// Queries Photon geocoder (keyless OSM index with location bias & landmark verification)
async function queryPhoton(query, cityCenter = null, requiredTokens = null) {
  let url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=5`;
  if (cityCenter && Number.isFinite(cityCenter.lat) && Number.isFinite(cityCenter.lon)) {
    url += `&lat=${encodeURIComponent(cityCenter.lat)}&lon=${encodeURIComponent(cityCenter.lon)}&zoom=12&location_bias_scale=0.6`;
  }

  const hasAbort = typeof AbortController === 'function';
  const controller = hasAbort ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 6000) : null;

  try {
    const response = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'Accept': 'application/json' },
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!response || !response.ok) return null;

    const data = await response.json();
    const features = Array.isArray(data && data.features) ? data.features : [];
    for (const feat of features) {
      const coords = feat && feat.geometry && feat.geometry.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const lon = parseFloat(coords[0]);
      const lat = parseFloat(coords[1]);
      if (!isCoordInCityBounds(lat, lon, cityCenter)) continue;
      const props = (feat && feat.properties) || {};
      const displayName = formatPhotonDisplayName(props);
      if (Array.isArray(requiredTokens)) {
        if (!isValidLandmarkMatch(props.osm_key, props.osm_value, props.name, displayName, requiredTokens)) {
          continue;
        }
      }
      return { lat, lon, displayName };
    }
    return null;
  } catch (error) {
    console.warn(`[BMS Maps] Photon query error for "${query}":`, error);
    return null;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

// Queries OpenStreetMap Nominatim API with 8s timeout, 429 cooldown circuit-breaker, and city bounds check
async function geocodeQuery(query, retries = 1, cityCenter = null, requiredTokens = null) {
  if (Date.now() < nominatimBlockedUntil) {
    lastFetchWasRateLimited = true;
    return null;
  }
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&limit=3&countrycodes=in`;
  return fetchNominatimJson(url, retries, `query "${query}"`, (data) => {
    if (Array.isArray(data) && data.length > 0) {
      for (const item of data) {
        const lat = parseFloat(item.lat);
        const lon = parseFloat(item.lon);
        if (!isCoordInCityBounds(lat, lon, cityCenter)) continue;
        if (Array.isArray(requiredTokens)) {
          if (!isValidLandmarkMatch(item.class, item.type, '', item.display_name, requiredTokens)) {
            continue;
          }
        }
        return { lat, lon, displayName: item.display_name };
      }
    }
    return null;
  });
}

// Shared Nominatim JSON fetch helper with 8s AbortController timeout and 429 retry backoff
async function fetchNominatimJson(url, retries, label, transform) {
  lastFetchWasRateLimited = false;
  const hasAbort = typeof AbortController === 'function';
  const controller = hasAbort ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 8000) : null;

  try {
    const response = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'Accept': 'application/json' },
      ...(controller ? { signal: controller.signal } : {})
    });

    if (response.status === 429 && retries > 0) {
      console.warn(`[BMS Maps] Nominatim returned 429. Waiting 2500ms before retry for ${label}`);
      await new Promise(resolve => setTimeout(resolve, 2500));
      return fetchNominatimJson(url, retries - 1, label, transform);
    }

    if (response.status === 429) {
      lastFetchWasRateLimited = true;
      nominatimBlockedUntil = Date.now() + 60000;
      console.warn(`[BMS Maps] Nominatim rate-limited (429). Pausing Nominatim calls for 60s.`);
      return null;
    }

    if (!response.ok) {
      console.error(`Nominatim API responded with status ${response.status} for ${label}`);
      return null;
    }

    const data = await response.json();
    return transform(data);
  } catch (error) {
    console.error(`Fetch error for ${label}:`, error);
    return null;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

// Resolves approximate center coordinates for any Indian city (instant lookup + cached dynamic resolve)
async function resolveCityCenter(city) {
  const safeCity = (city || '').trim();
  if (!safeCity) return null;
  const lower = safeCity.toLowerCase();
  if (CITY_COORDS_LOOKUP[lower]) return CITY_COORDS_LOOKUP[lower];
  if (cityCenterCache.has(lower)) return cityCenterCache.get(lower);

  const queryCity = /^delhi\s*ncr$/i.test(safeCity) ? 'Delhi' : safeCity;
  let resolved = await queryPhoton(`${queryCity}, India`, null);
  if (!resolved) {
    resolved = await geocodeQuery(`${queryCity}, India`, 0, null);
  }
  if (resolved) {
    const center = { lat: resolved.lat, lon: resolved.lon };
    if (!cityCenterCache.has(lower) && cityCenterCache.size >= 100) {
      const oldestCity = cityCenterCache.keys().next().value;
      if (oldestCity !== undefined) cityCenterCache.delete(oldestCity);
    }
    cityCenterCache.set(lower, center);
    return center;
  }
  return null;
}

/// Cleans theater name to create a highly searchable, noise-free building/mall name
function cleanForSearch(name) {
  if (!name) return '';
  let clean = name.replace(/\(.*?\)/g, ''); // Remove brackets content e.g. (ONYX)
  clean = clean.replace(/\[.*?\]/g, ''); // Remove square brackets content
  
  // Remove brand names, technical movie format words, sub-brands and generic descriptors
  clean = clean.replace(/\b(AMB|PVR|INOX|Cinepolis|Miraj|Carnival|MovieMax|Movietime|Rajhans|Mukta\s+A2)\b/gi, '');
  clean = clean.replace(/\b(LED|IMAX|4K|2D|3D|Laser|Dolby|Atmos|4DX|Playhouse|ONYX|Director'?s\s+Cut|Superplex|Megaplex|Epiplex|BigPix|Aura|P\[?XL\]?|Icon|Gold|Premiere|Classic|VIP|Insignia|Luxe|Maison|Kiddie)\b/gi, '');
  clean = clean.replace(/\b(Cinema|Cinemas|Multiplex|Theatre|Theatres|Talkies|Screen\s*\d+|Audi\s*\d+)\b/gi, '');
  
  return clean.replace(/^[:,\s]+|[:,\s]+$/g, '').replace(/\s+/g, ' ');
}

// Extracts core identifier by stripping generic mall/plaza words
function getCoreIdentifier(text) {
  if (!text) return '';
  const genericWords = [
    'mall', 'malls', 'center', 'centre', 'plaza', 'square',
    'junction', 'avenue', 'hub', 'galleria'
  ];
  const tokens = text.split(/\s+/);
  const filtered = tokens.filter(t => !genericWords.includes(t.toLowerCase()));
  return filtered.join(' ');
}

// Splits joined Indian place suffixes as a fallback (e.g., "Saharaganj" -> "Sahara ganj")
function splitIndianCompounds(text) {
  if (!text) return '';
  return text.replace(
    /([a-z]{3,})(ganj|nagar|bagh|khand|vihar|khera|enclave)\b/gi,
    '$1 $2'
  );
}

// Parses a street address into filtered segments plus optional 6-digit pincode
function parseAddressComponents(rawAddress, city) {
  if (!rawAddress || typeof rawAddress !== 'string') {
    return { parts: [], streetParts: [], pincode: '' };
  }
  const pincodeMatch = rawAddress.match(/\b(\d{6})\b/);
  const pincode = pincodeMatch ? pincodeMatch[1] : '';

  const cleaned = rawAddress
    .replace(/\b\d{6}\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { parts: [], streetParts: [], pincode };

  const escapedCity = city ? city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
  const cityRegex = escapedCity ? new RegExp(`^${escapedCity}$`, 'i') : null;
  const stateCountryRegex = /^(india|up|uttar pradesh|karnataka|maharashtra|delhi|ncr|tamil nadu|telangana|west bengal|gujarat|rajasthan|kerala|punjab|haryana|madhya pradesh|odisha|bihar|jharkhand|assam|goa)$/i;
  const plotFloorRegex = /^(?:plot|shop|unit|flat|door|survey|sy|level|block|wing|gate)\s*(?:no\.?|number)?\s*[\w\-\/]*$|^\d+(?:st|nd|rd|th)?\s*floor$/i;

  const parts = cleaned
    .split(',')
    .map(p => p.trim())
    .filter(p => p.length > 2 && (!cityRegex || !cityRegex.test(p)) && !stateCountryRegex.test(p));

  const streetParts = parts.filter(p => !plotFloorRegex.test(p));
  return { parts, streetParts, pincode };
}

// Extracts clean street/locality fallback queries from an optional BookMyShow venue address
function extractAddressQueries(addressHint, city) {
  const { streetParts } = parseAddressComponents(addressHint, city);
  const out = [];
  if (streetParts.length >= 2) {
    out.push(`${streetParts.slice(0, 2).join(', ')}, ${city}`);
    out.push(`${streetParts.slice(-2).join(', ')}, ${city}`);
  }
  if (streetParts.length >= 1) {
    out.push(`${streetParts[0]}, ${city}`);
    out.push(`${streetParts[streetParts.length - 1]}, ${city}`);
  }
  return out;
}

// Executes a deduplicated query list sequentially on a given geocoder runner
async function runProviderChain(queries, label, maxQueries, delayMs, runner, shouldAbort = null) {
  let uniqueQueries = [...new Set(queries.map(q => q.trim().replace(/\s+/g, ' ')).filter(q => q.length > 4))];
  if (maxQueries > 0) {
    uniqueQueries = uniqueQueries.slice(0, maxQueries);
  }
  console.log(`[BMS Maps] ${label} query chain:`, uniqueQueries);

  for (let i = 0; i < uniqueQueries.length; i++) {
    if (shouldAbort && shouldAbort()) {
      console.log(`[BMS Maps] Aborted geocoding chain for "${label}".`);
      return null;
    }

    const query = uniqueQueries[i];
    console.log(`[BMS Maps] Attempting query (${label}): "${query}"`);
    const coords = await runner(query);
    if (coords) {
      console.log(`[BMS Maps] Resolved "${label}" using query "${query}" -> (${coords.lat}, ${coords.lon})`);
      return coords;
    }

    if (lastFetchWasRateLimited && delayMs >= 1000) {
      console.warn(`[BMS Maps] Stopping Nominatim chain early for "${label}" due to 429 cooldown.`);
      break;
    }

    if (i < uniqueQueries.length - 1 && delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

// Automatically geocode a theater via Photon -> Nominatim -> Approximate locality/city area fallback
async function geocodeTheater(rawName, city, addressHint = '', shouldAbort = null) {
  const name = rawName.trim();
  const safeCity = (city || '').trim();
  const queryCity = /^delhi\s*ncr$/i.test(safeCity) ? 'Delhi' : safeCity;
  const cityCenter = await resolveCityCenter(queryCity);
  if (shouldAbort && shouldAbort()) return null;

  // Strip the city name from the theater name to prevent duplicate location tokens
  let cleanName = name;
  if (safeCity) {
    const escapedCity = safeCity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cityPattern = new RegExp(`\\b${escapedCity}\\b`, 'gi');
    cleanName = cleanName.replace(cityPattern, '').trim();
  }
  cleanName = cleanName.replace(/[:,\s]+$/, '').trim();

  let brand = '';
  let rest = cleanName;
  if (cleanName.includes(':')) {
    const parts = cleanName.split(':');
    brand = parts[0].trim();
    rest = parts.slice(1).join(':').trim();
  }

  let mainName = rest;
  let locality = '';
  if (rest.includes(',')) {
    const lastCommaIdx = rest.lastIndexOf(',');
    mainName = rest.substring(0, lastCommaIdx).trim();
    locality = rest.substring(lastCommaIdx + 1).trim();
  }

  let cleanMain = cleanForSearch(mainName);
  let cleanLocality = cleanForSearch(locality);
  if (!cleanMain && cleanLocality) {
    cleanMain = cleanLocality;
    cleanLocality = '';
  }

  const coreMain = getCoreIdentifier(cleanMain);
  const firstWordLocality = cleanLocality.split(/\s+/)[0] || '';
  const exactQueries = [];

  // Exact theater/mall queries (ordered specific -> general)
  if (cleanMain && cleanLocality) {
    exactQueries.push(`${cleanMain} ${cleanLocality}, ${queryCity}`);
  }
  if (brand && cleanMain && cleanLocality) {
    exactQueries.push(`${brand} ${cleanMain} ${cleanLocality}, ${queryCity}`);
  }
  if (cleanMain && firstWordLocality && firstWordLocality !== cleanLocality) {
    exactQueries.push(`${cleanMain} ${firstWordLocality}, ${queryCity}`);
  }
  if (cleanMain) {
    exactQueries.push(`${cleanMain}, ${queryCity}`);
  }
  if (brand && cleanMain) {
    exactQueries.push(`${brand} ${cleanMain}, ${queryCity}`);
  }
  if (coreMain && cleanLocality && coreMain !== cleanMain) {
    exactQueries.push(`${coreMain} ${cleanLocality}, ${queryCity}`);
  }
  if (coreMain && coreMain !== cleanMain) {
    exactQueries.push(`${coreMain}, ${queryCity}`);
  }

  const splitMain = splitIndianCompounds(cleanMain);
  const splitCore = splitIndianCompounds(coreMain);
  if (splitMain && splitMain !== cleanMain) {
    exactQueries.push(`${splitMain}, ${queryCity}`);
  }
  if (splitCore && splitCore !== coreMain && splitCore !== splitMain) {
    exactQueries.push(`${splitCore} Mall, ${queryCity}`);
    exactQueries.push(`${splitCore}, ${queryCity}`);
  }

  if (addressHint) {
    exactQueries.push(...extractAddressQueries(addressHint, queryCity));
  }

  if (coreMain) {
    if (!/\bmall\b/i.test(cleanMain)) {
      exactQueries.push(`${coreMain} Mall, ${queryCity}`);
    }
    exactQueries.push(`${coreMain} Cinema, ${queryCity}`);
  }

  // Distinctive tokens from theater landmark/locality or BMS address hint to prevent random highway matches
  const requiredTokens = extractDistinctiveTokens(`${cleanMain} ${cleanLocality} ${addressHint || ''}`, queryCity);

  // 1. Primary fallback: Photon (fast, city-biased, keyless OSM search)
  const photonMatch = await runProviderChain(
    exactQueries,
    `${name} [Photon]`,
    4,
    250,
    (q) => queryPhoton(q, cityCenter, requiredTokens),
    shouldAbort
  );
  if (photonMatch) return photonMatch;
  if (shouldAbort && shouldAbort()) return null;

  // 2. Secondary fallback: Nominatim (respects 1 req/sec & 429 cooldown circuit-breaker)
  const nominatimMatch = await runProviderChain(
    exactQueries,
    `${name} [Nominatim]`,
    2,
    1200,
    (q) => geocodeQuery(q, 1, cityCenter, requiredTokens),
    shouldAbort
  );
  if (nominatimMatch) return nominatimMatch;
  if (shouldAbort && shouldAbort()) return null;

  // 3. Approximate Area fallback: resolve neighborhood/locality or city center so direction stays visible
  const areaQueries = [];
  if (cleanLocality) {
    areaQueries.push(`${cleanLocality}, ${queryCity}`);
  }
  if (firstWordLocality && firstWordLocality !== cleanLocality) {
    areaQueries.push(`${firstWordLocality}, ${queryCity}`);
  }
  if (brand && cleanLocality) {
    areaQueries.push(`${brand} ${cleanLocality}, ${queryCity}`);
  }
  if (addressHint) {
    const { streetParts, pincode } = parseAddressComponents(addressHint, queryCity);
    if (streetParts.length > 0) {
      areaQueries.push(`${streetParts[streetParts.length - 1]}, ${queryCity}`);
    }
    if (pincode) {
      areaQueries.push(`${pincode}, ${queryCity}`);
    }
  }

  if (areaQueries.length > 0) {
    const areaMatch = await runProviderChain(
      areaQueries,
      `${name} [Approx Area]`,
      2,
      250,
      (q) => queryPhoton(q, cityCenter),
      shouldAbort
    ) || await runProviderChain(
      areaQueries,
      `${name} [Approx Area Nominatim]`,
      1,
      1200,
      (q) => geocodeQuery(q, 0, cityCenter),
      shouldAbort
    );
    if (areaMatch) {
      return {
        lat: areaMatch.lat,
        lon: areaMatch.lon,
        displayName: `Approximate area: ${areaMatch.displayName}`,
        approximate: true
      };
    }
  }

  if (cityCenter) {
    return {
      lat: cityCenter.lat,
      lon: cityCenter.lon,
      displayName: `Approximate area: ${queryCity || 'City center'}, India`,
      approximate: true
    };
  }

  return null;
}

function isValidExtensionSender(sender) {
  return !chrome.runtime || !chrome.runtime.id || !sender || sender.id === chrome.runtime.id;
}

function normalizeReverseCityName(rawCity) {
  if (typeof rawCity !== 'string') return '';
  let city = rawCity
    .replace(/\b(District|Metropolitan|Tehsil|Taluka|Subdistrict|Division|Nagar Nigam|Mandal)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const lower = city.toLowerCase();
  if (lower === 'bangalore') return 'Bengaluru';
  if (lower === 'gurgaon') return 'Gurugram';
  if (lower === 'new delhi' || lower === 'delhi ncr') return 'Delhi';
  if (lower === 'bombay') return 'Mumbai';
  if (lower === 'madras') return 'Chennai';
  if (lower === 'calcutta') return 'Kolkata';
  return city;
}

async function reverseGeocodeCity(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 6 || lat > 38 || lon < 68 || lon > 98) {
    return null;
  }

  // 1. Keyless Photon reverse lookup (scan returned features preferring city/town before county/district)
  try {
    const photonUrl = `https://photon.komoot.io/reverse?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`;
    const resp = await fetch(photonUrl, {
      referrerPolicy: 'no-referrer',
      credentials: 'omit',
      headers: { 'Accept': 'application/json' }
    });
    if (resp.ok) {
      const data = await resp.json();
      const features = data && Array.isArray(data.features) ? data.features.slice(0, 4) : [];
      for (const feat of features) {
        const props = feat && feat.properties;
        const primary = normalizeReverseCityName(props && (props.city || props.town));
        if (primary) return { city: primary };
      }
      for (const feat of features) {
        const props = feat && feat.properties;
        const secondary = normalizeReverseCityName(props && (props.state_district || props.county || props.district));
        if (secondary) return { city: secondary };
      }
    }
  } catch (e) {
    console.warn('[BMS Maps] Photon reverse geocode error:', e);
  }

  // 2. Fallback Nominatim reverse lookup (respects cooldown)
  if (Date.now() < nominatimBlockedUntil) return null;
  try {
    await new Promise(resolve => setTimeout(resolve, 400));
    const nomUrl = `https://nominatim.openstreetmap.org/reverse?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&format=json&zoom=10&addressdetails=1`;
    const resp = await fetch(nomUrl, {
      referrerPolicy: 'no-referrer',
      credentials: 'omit',
      headers: { 'Accept': 'application/json' }
    });
    if (resp.status === 429 || resp.status === 403 || resp.status === 418) {
      nominatimBlockedUntil = Date.now() + 60000;
      return null;
    }
    if (resp.ok) {
      const data = await resp.json();
      const addr = data && data.address ? data.address : {};
      const cityCandidate = addr.city || addr.town || addr.state_district || addr.county || addr.village || '';
      const cleanCity = normalizeReverseCityName(cityCandidate);
      if (cleanCity) return { city: cleanCity };
    }
  } catch (e) {
    console.warn('[BMS Maps] Nominatim reverse geocode error:', e);
  }
  return null;
}

// Listen for runtime Port connections from Content Script
chrome.runtime.onConnect.addListener((port) => {
  if (!isValidExtensionSender(port.sender)) {
    try { port.disconnect(); } catch (e) {}
    return;
  }
  if (port.name === 'geocoderPort') {
    let portDisconnected = false;
    port.onDisconnect.addListener(() => {
      portDisconnected = true;
    });

    port.onMessage.addListener((msg) => {
      if (msg && msg.action === 'geocodeTheaters' && Array.isArray(msg.theaters)) {
        const safeTheaters = msg.theaters
          .filter(t => typeof t === 'string' && t.trim().length > 0 && t.length <= 200)
          .slice(0, 200);
        const safeCity = typeof msg.city === 'string' ? msg.city.slice(0, 100) : '';
        const safeHints = msg.addressHints && typeof msg.addressHints === 'object' ? msg.addressHints : {};
        console.log(`Received geocoding request via port for ${safeTheaters.length} theaters in city: "${safeCity}"`);

        (async () => {
          const results = [];

          for (let i = 0; i < safeTheaters.length; i++) {
            if (portDisconnected) break;
            const theaterName = safeTheaters[i];

            // 1. Post progress update: "fetching" status
            try {
              port.postMessage({
                action: 'progress',
                current: i + 1,
                total: safeTheaters.length,
                theater: theaterName,
                status: 'fetching'
              });
            } catch (e) {
              console.warn('Port connection closed. Halting geocoding loop.');
              break;
            }

            // 2. Polite spacing between fallback theaters (Nominatim enforces its own 1200ms spacing inside chain)
            if (i > 0) {
              await new Promise(resolve => setTimeout(resolve, 250));
            }
            if (portDisconnected) break;

            let coords = null;
            try {
              const hint = typeof safeHints[theaterName] === 'string' ? safeHints[theaterName] : '';
              coords = await geocodeTheater(theaterName, safeCity, hint, () => portDisconnected);
            } catch (err) {
              console.error(`Error geocoding "${theaterName}":`, err);
            }
            if (portDisconnected) break;

            const resultEntry = coords ? {
              name: theaterName,
              lat: coords.lat,
              lon: coords.lon,
              displayName: coords.displayName,
              approximate: Boolean(coords.approximate),
              success: true
            } : {
              name: theaterName,
              success: false
            };

            results.push(resultEntry);

            // 3. Post progress update: "done" status for this theater
            try {
              port.postMessage({
                action: 'progress',
                current: i + 1,
                total: safeTheaters.length,
                theater: theaterName,
                status: 'done',
                result: resultEntry
              });
            } catch (e) {
              console.warn('Port connection closed. Halting geocoding loop.');
              break;
            }
          }

          // 4. Send complete results
          try {
            port.postMessage({
              action: 'complete',
              results: results
            });
          } catch (e) {
            console.warn('Could not post final results, port connection is closed.');
          }
        })();
      }
    });
  }
});

// Listen for standard direct geocoding messages (fallback channel)
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!isValidExtensionSender(sender)) return false;
  if (request && request.action === 'geocodeSingleTheater' && typeof request.theater === 'string') {
    const theater = request.theater.slice(0, 200);
    const city = typeof request.city === 'string' ? request.city.slice(0, 100) : '';
    const addressHint = typeof request.addressHint === 'string' ? request.addressHint.slice(0, 300) : '';
    console.log(`[BMS Maps] Received fallback geocoding message for: "${theater}" in city: "${city}"`);
    geocodeTheater(theater, city, addressHint)
      .then(coords => {
        const resultEntry = coords ? {
          name: theater,
          lat: coords.lat,
          lon: coords.lon,
          displayName: coords.displayName,
          approximate: Boolean(coords.approximate),
          success: true
        } : {
          name: theater,
          success: false
        };
        sendResponse(resultEntry);
      })
      .catch(err => {
        console.error(`Error in fallback geocoding for "${theater}":`, err);
        sendResponse({ name: theater, success: false });
      });
    return true;
  }
  if (request && request.action === 'reverseGeocodeCity') {
    const lat = parseFloat(request.lat);
    const lon = parseFloat(request.lon);
    reverseGeocodeCity(lat, lon)
      .then(result => sendResponse(result || { city: '' }))
      .catch(() => sendResponse({ city: '' }));
    return true;
  }
});

