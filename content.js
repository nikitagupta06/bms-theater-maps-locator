/**
 * BookMyShow Theater Maps Locator - Content Script
 * Scrapes theater listings, injects the Map FAB, manages the modal overlay,
 * caches geocoding coordinates, handles theme switching, lists theaters in a sidebar,
 * calculates user-to-theater distances, syncs favorites using extension local storage,
 * injects star icons next to BookMyShow hearts, and plots markers onto the map.
 */

// Global state variables
const CACHE_SCHEMA_VERSION = 3;
const MAX_PERSISTENT_CACHE_ENTRIES = 300;
const geocodeCache = new Map();  // Cache for geocoded theaters: "theatername|city" -> result
const activeMarkers = new Map();  // Map to hold references to Leaflet markers: "theatername" -> L.marker
const venueMetadataMap = new Map(); // Page JSON & DOM metadata: "theatername" -> { venueCode?, address?, lat?, lon? }
const pendingShowcaseRequests = new Map(); // requestId -> resolve callback for MAIN-world BMS Showcase API
let nextShowcaseRequestId = 1;
let userCoords = null;            // Stores user's geolocation lat/lon
let starredTheaters = new Set();  // Set of starred theater name strings (normalized)
let currentResults = [];          // Caches the results of the currently viewed list of theaters
let currentCity = '';             // Caches the current scraped city
let currentTheme = 'light';       // Current modal theme: 'dark' or 'light'
let tileLayerInstance = null;     // Leaflet tile layer reference
let map = null;                   // Leaflet map instance
let userLocationMarker = null;    // Reference to user GPS marker to avoid duplicates
let currentGeocodePort = null;    // Port communication with background service worker
let lastPathname = window.location.pathname; // Stores last path to detect date changes
let domObserver = null;           // Single MutationObserver instance for booking page
let modalKeydownBound = false;    // Ensures Escape listener is only registered once
let activeGeocodeRunId = 0;       // Cancellation token to abort stale port/fallback loops
let sidebarSearchQuery = '';      // Active sidebar search filter text
let filterStarredOnly = false;    // Active starred-only sidebar/map filter

// Utility: Escape HTML safely to prevent DOM injection
function escapeHtml(str) {
  if (str === undefined || str === null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Utility: Clean theater names extracted from the DOM
function cleanTheaterName(text) {
  if (!text) return '';
  let clean = text.replace(/[\r\n\t]+/g, ' ');
  
  // Remove trailing info badges, maps, cancel options, or distance indicators
  clean = clean.replace(/\bINFO\b/gi, '');
  clean = clean.replace(/\bMAP\b/gi, '');
  clean = clean.replace(/\bINFO MAP\b/gi, '');
  clean = clean.replace(/\d+(\.\d+)?\s*km\b/gi, '');
  clean = clean.replace(/\bNon-cancellable\b/gi, '');
  clean = clean.replace(/\bCancellation available\b/gi, '');
  
  // Remove emojis
  clean = clean.replace(/🧡|❤️|🍿/g, '');
  
  // Normalize whitespace
  clean = clean.trim().replace(/\s+/g, ' ');
  return clean;
}

// Utility: Validate if a scraped string is a valid theater
function isValidTheaterName(name) {
  if (!name || name.length < 5) return false;
  
  const lowercase = name.toLowerCase();
  
  // Exact match blacklist (e.g. for navigation bar menu items)
  const exactBlacklist = [
    'movies', 'stream', 'events', 'plays', 'sports', 'activities', 
    'corporates', 'offers', 'gift cards', 'listyourshow', 'sign in'
  ];
  
  // Substring match blacklist (for language selectors, metadata, formats, help text, etc.)
  const substringBlacklist = [
    'price range', 'showtimes', 'available', 'filling fast', 'sold out',
    'non-cancellable', 'cancellation available', 'preferred time',
    'special formats', 'other filters', 'sort by', 
    'english', 'hindi', 'kannada', 'tamil', 'telugu', 'malayalam', 'bengali', 'marathi',
    'movie runtime', 'runtime:', 'terms of', 'privacy policy', 'feedback', 'help',
    'select city', 'search for', 'select-city',
    '2d', '3d', '4dx', 'mx4d', 'screenx', 'ice 3d',
    
    // UI instructions, helper text, descriptive labels, and headings
    'latest movies', 'trending movies', 'upcoming movies', 'popular movies',
    'favourite', 'favorite', 'tapping', 'tap on', 'click', 'press',
    'heart icon', 'star icon', 'select', 'by tapping', 'tap the', 'tapping on',
    'search', 'filter', 'popular cinemas', 'trending cinemas', 'nearby cinemas',
    'cinemas near', 'theaters near', 'theatres near', 'movie tickets', 'book tickets',
    'how to', 'step 1', 'step 2', 'step 3', 'instructions', 'guide', 'faq',
    'terms', 'policy', 'disclaimer', 'rights reserved', 'copyright', 'social media',
    'contact us', 'about us', 'download app', 'get app', 'play store', 'app store',
    'newsletter', 'subscribe', 'sign up', 'register', 'login', 'log in', 'my account',
    'my bookings', 'settings', 'notification', 'support', 'customer care', 'ticket booking',
    'all cinemas', 'cinema chains', 'best of ', 'watch online', 'coming soon', 'now showing'
  ];
  
  if (exactBlacklist.includes(lowercase)) {
    return false;
  }
  
  if (substringBlacklist.some(item => lowercase.includes(item))) {
    return false;
  }
  
  return true;
}

// Helper to save bounded exact successful geocode entries (never temporary approximations)
function savePersistentGeocodeCache() {
  if (chrome.storage && chrome.storage.local) {
    const entries = [];
    for (const [key, val] of geocodeCache.entries()) {
      if (val && val.success && !val.approximate && Number.isFinite(val.lat) && Number.isFinite(val.lon)) {
        entries.push([key, val]);
      }
    }
    const capped = entries.slice(-MAX_PERSISTENT_CACHE_ENTRIES);
    const obj = {};
    for (const [key, val] of capped) {
      obj[key] = val;
    }
    chrome.storage.local.set({ persistentGeocodeCache: obj, cacheSchemaVersion: CACHE_SCHEMA_VERSION });
  }
}

// Load persistent extension configuration from storage on startup
function loadExtensionData() {
  if (chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(['userCoords', 'persistentGeocodeCache', 'cacheSchemaVersion'], (result) => {
      if (result.userCoords) {
        userCoords = result.userCoords;
        console.log('[BMS Maps] Loaded cached user location:', userCoords);
      }

      if (result.persistentGeocodeCache) {
        const needsSchemaUpgrade = result.cacheSchemaVersion !== CACHE_SCHEMA_VERSION;
        let cacheDirty = needsSchemaUpgrade;
        const knownCityNames = [
          'bengaluru', 'lucknow', 'mumbai', 'delhi', 'hyderabad', 'chennai',
          'pune', 'kolkata', 'ahmedabad', 'jaipur', 'chandigarh', 'kochi',
          'indore', 'surat', 'nagpur', 'bhopal', 'noida', 'gurugram', 'gurgaon'
        ];
        for (const [key, val] of Object.entries(result.persistentGeocodeCache)) {
          if (!val || !val.success || val.approximate || (needsSchemaUpgrade && !val.fromBms)) {
            cacheDirty = true;
            continue;
          }
          const lowerDisplay = (val.displayName || '').toLowerCase();
          const lowerKey = key.toLowerCase();
          const keyParts = lowerKey.split('|');
          const keyName = keyParts[0] || '';
          const keyCity = keyParts[1] || '';

          const hasCityMismatchInKey = knownCityNames.some(c =>
            c !== keyCity &&
            !(c === 'delhi' && keyCity.includes('delhi')) &&
            new RegExp(`\\b${c}\\b`).test(keyName)
          );

          if (
            (lowerKey.includes('phoenix') && lowerDisplay.includes('fitness')) ||
            (lowerKey.includes('forum') && !lowerDisplay.includes('forum') && !lowerDisplay.includes('nexus')) ||
            (lowerKey.includes('nexus') && !lowerDisplay.includes('nexus') && !lowerDisplay.includes('forum')) ||
            hasCityMismatchInKey ||
            (lowerDisplay.includes('via lucknow') && keyCity !== 'lucknow')
          ) {
            console.log(`[BMS Maps] Invalidating incorrect cached entry for "${key}": "${val.displayName}"`);
            cacheDirty = true;
            continue;
          }
          geocodeCache.set(key, val);
        }
        if (cacheDirty) {
          savePersistentGeocodeCache();
        }
        console.log('[BMS Maps] Loaded persistent geocode cache of size:', geocodeCache.size);
      } else if (result.cacheSchemaVersion !== CACHE_SCHEMA_VERSION) {
        chrome.storage.local.set({ cacheSchemaVersion: CACHE_SCHEMA_VERSION });
      }
      
      // Reset stars on startup / browser page reload
      starredTheaters = new Set();
      chrome.storage.local.remove('starredTheaters');
      
      // Request bridge replay of any venues captured during document_start load
      try {
        window.postMessage({ source: 'bms-maps-content', type: 'rescan' }, window.location.origin);
      } catch (e) {}

      // Inject star buttons next to BMS heart icons on the main page
      injectStarsOnMainPage();
    });
  } else {
    starredTheaters = new Set();
    injectStarsOnMainPage();
  }
}

// Helper: Format city URL slug cleanly (e.g. "delhi-ncr" -> "Delhi NCR", "lucknow" -> "Lucknow")
function formatCitySlug(slug) {
  if (!slug) return '';
  const lower = slug.toLowerCase().trim();
  const specialSlugs = {
    'national-capital-region-ncr': 'Delhi NCR',
    'delhi-ncr': 'Delhi NCR',
    'ncr': 'Delhi NCR',
    'bangalore': 'Bengaluru',
    'bengaluru': 'Bengaluru',
    'navi-mumbai': 'Navi Mumbai',
    'greater-noida': 'Greater Noida'
  };
  if (specialSlugs[lower]) return specialSlugs[lower];

  return lower
    .split('-')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// Scrape city name from URL, page title, inline JSON, or header dropdown text
function scrapeCity() {
  const nonCityTokens = new Set([
    'buytickets', 'movies', 'cinemas', 'events', 'plays', 'sports', 'activities',
    '2d', '3d', '4dx', 'imax', 'screenx', 'mx4d', 'ice', 'english', 'hindi',
    'kannada', 'tamil', 'telugu', 'malayalam', 'bengali', 'marathi', 'select city', 'select-city'
  ]);

  // 1. Modern BookMyShow URL patterns: /movies/<city>/... or /cinemas/<city>/...
  try {
    const pathParts = window.location.pathname.split('/').filter(Boolean);
    if (pathParts.length >= 2 && (pathParts[0] === 'movies' || pathParts[0] === 'cinemas')) {
      const candidateSlug = pathParts[1].toLowerCase();
      if (candidateSlug && !nonCityTokens.has(candidateSlug) && !/^ET\d+/i.test(candidateSlug)) {
        return formatCitySlug(candidateSlug);
      }
    }
  } catch (e) {
    console.error('[BMS Maps] Error parsing modern city URL:', e);
  }

  // 2. Document title: e.g. "Avengers: Doomsday Movie Showtimes in Lucknow & Online Ticket Booking"
  try {
    const titleMatch = (document.title || '').match(/\bshowtimes\s+in\s+([A-Za-z][A-Za-z\s-]{1,35}?)(?:\s*(?:&|\||-|\u2013|\u2014|online\b)|$)/i);
    if (titleMatch && titleMatch[1]) {
      const titleCity = titleMatch[1].trim();
      if (titleCity.length > 1 && !nonCityTokens.has(titleCity.toLowerCase())) {
        return titleCity;
      }
    }
  } catch (e) {}

  // 3. Inline JSON script state (cityName / regionName)
  try {
    const scripts = document.querySelectorAll('script:not([src])');
    for (const script of scripts) {
      const text = script.textContent || '';
      if (!text.includes('cityName') && !text.includes('regionName')) continue;
      const jsonMatch = text.match(/"(?:cityName|regionName)"\s*:\s*"([^"]{2,40})"/);
      if (jsonMatch && jsonMatch[1]) {
        const jsonCity = jsonMatch[1].trim();
        if (!nonCityTokens.has(jsonCity.toLowerCase())) {
          return jsonCity;
        }
      }
    }
  } catch (e) {}

  // 4. DOM location header selectors
  const citySelectors = [
    '[data-city]',
    '[class*="cityname" i]',
    '[class*="selected-city" i]',
    '[class*="locationdropdown" i]',
    '.city-select',
    '#selectedCity'
  ];

  for (const selector of citySelectors) {
    try {
      const el = document.querySelector(selector);
      if (el) {
        const attrCity = el.getAttribute && el.getAttribute('data-city');
        const text = attrCity || el.textContent || el.innerText;
        if (text && text.trim().length > 1) {
          const parsed = text.trim().split(',').pop().trim();
          if (parsed && !nonCityTokens.has(parsed.toLowerCase()) && parsed.length < 35) {
            return parsed;
          }
        }
      }
    } catch (e) {}
  }

  // 5. Legacy URL pattern: /buytickets/<movie-name-city>/...
  try {
    const pathParts = window.location.pathname.split('/').filter(Boolean);
    if (pathParts.length >= 2 && pathParts[0] === 'buytickets') {
      const slug = pathParts[1].toLowerCase();
      const multiWordCitySuffixes = [
        'national-capital-region-ncr', 'delhi-ncr', 'navi-mumbai', 'greater-noida'
      ];
      for (const suffix of multiWordCitySuffixes) {
        if (slug.endsWith('-' + suffix) || slug === suffix) {
          return formatCitySlug(suffix);
        }
      }
      const lastHyphen = slug.lastIndexOf('-');
      if (lastHyphen !== -1) {
        const potentialCity = slug.substring(lastHyphen + 1);
        if (potentialCity && potentialCity.length > 2 && !nonCityTokens.has(potentialCity)) {
          return formatCitySlug(potentialCity);
        }
      }
    }
  } catch (e) {
    console.error('[BMS Maps] Error parsing legacy city URL:', e);
  }

  return 'Bengaluru';
}

// Check if an element is inside the footer, header/nav, dialogs, SEO, or carousels
function isFooterOrSeoElement(el) {
  if (!el) return false;
  try {
    const footerContainer = el.closest(
      'footer, #footer, .footer, header, nav, [role="navigation"], [role="dialog"], ' +
      '[class*="footer" i], [class*="seo" i], [class*="breadcrumb" i], ' +
      '[class*="carousel" i], [class*="banner" i], [class*="recommended" i], [class*="similar" i], ' +
      '.seo-links, .seo-link-container, .top-cinemas, .link-section, #top-cinemas'
    );
    if (footerContainer) {
      return true;
    }
  } catch (e) {}
  return false;
}

// Check if a text string is a candidate theater name
function isCandidateTheaterName(text) {
  if (!text || text.length < 5 || text.length > 80) return false;
  
  // Exclude showtimes (like 09:50 AM or 10:30 PM)
  if (/\b\d{1,2}:\d{2}\s*(AM|PM)\b/i.test(text)) return false;
  
  // Exclude distance (like 3.8 km or 4.1 km)
  if (/\b\d+(\.\d+)?\s*km\b/i.test(text)) return false;
  
  // Exclude pricing or seat availability
  if (text.toLowerCase().includes('rs.') || text.toLowerCase().includes('seats') || text.toLowerCase().includes('available')) return false;

  // Exclude SEO directory link patterns (e.g. "PVR Cinemas in Lucknow")
  const norm = text.toLowerCase();
  if (/\b(cinemas?|theatres?|theaters?|movies?)\s+in\s+/i.test(norm)) return false;
  
  // Ensure it looks like a theater name (contains venue/chain keywords; exclude generic 'movies'/'imax' noise)
  const hasKeywords = 
    norm.includes('pvr') || norm.includes('inox') || norm.includes('cinepolis') || 
    norm.includes('cinema') || norm.includes('multiplex') || norm.includes('theatre') || 
    norm.includes('theater') || norm.includes('miniplex') || norm.includes('gopalan') || 
    norm.includes('miraj') || norm.includes('movietime') || norm.includes('moviemax') || 
    norm.includes('mukta a2') || norm.includes('rajhans') || norm.includes('city pride') || 
    norm.includes('bioscope') || norm.includes('prasads') || norm.includes('mayajaal') || 
    norm.includes('sathyam') || norm.includes('fun cinemas') || norm.includes('carnival');
    
  if (!hasKeywords) return false;

  const clean = cleanTheaterName(text);
  return isValidTheaterName(clean);
}

// Utility: Helper to extract JSON objects from script text (including balanced braces parsing)
function extractJSONFromScript(text) {
  const results = [];
  const trimmed = text.trim();
  
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      results.push(parsed);
      return results;
    }
  } catch (e) {}

  let index = 0;
  while (index < trimmed.length) {
    const start = trimmed.indexOf('{', index);
    if (start === -1) break;
    
    let braceCount = 0;
    let end = -1;
    for (let i = start; i < trimmed.length; i++) {
      if (trimmed[i] === '{') {
        braceCount++;
      } else if (trimmed[i] === '}') {
        braceCount--;
        if (braceCount === 0) {
          end = i;
          break;
        }
      }
    }
    
    if (end !== -1) {
      const candidate = trimmed.substring(start, end + 1);
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object') {
          results.push(parsed);
        }
      } catch (e) {}
      index = end + 1;
    } else {
      break;
    }
  }

  return results;
}

// Helper: Extract optional address/coordinates from the same JSON venue object
function extractVenueMetadataFromObj(parentObj) {
  if (!parentObj || typeof parentObj !== 'object' || Array.isArray(parentObj)) return null;

  const latKeys = ['lat', 'latitude', 'venueLat', 'VenueLatitude', 'geoLat', 'Lat'];
  const lonKeys = ['lon', 'lng', 'longitude', 'venueLon', 'venueLng', 'VenueLongitude', 'geoLon', 'Long'];
  const addrKeys = ['venueAddress', 'VenueAddress', 'address', 'Address', 'address1', 'Address1', 'locality', 'Locality', 'subRegionName', 'SubRegionName', 'area', 'Area'];

  const pickCoord = (obj, keys, min, max) => {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
        const parsed = parseFloat(obj[k]);
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
          return parsed;
        }
      }
    }
    return null;
  };

  let lat = pickCoord(parentObj, latKeys, 6, 38);
  let lon = pickCoord(parentObj, lonKeys, 68, 98);

  if (lat === null || lon === null) {
    for (const nestedKey of ['geo', 'location', 'coordinates', 'coords', 'geoCode']) {
      const nested = parentObj[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        if (lat === null) lat = pickCoord(nested, latKeys, 6, 38);
        if (lon === null) lon = pickCoord(nested, lonKeys, 68, 98);
      }
    }
  }

  let address = '';
  for (const k of addrKeys) {
    if (typeof parentObj[k] === 'string' && parentObj[k].trim().length > 2) {
      address = parentObj[k].trim();
      break;
    }
  }

  let venueCode = '';
  for (const k of ['venueCode', 'VenueCode', 'cinemaCode', 'CinemaCode', 'vc', 'VC', 'venueId', 'VenueId', 'code', 'Code']) {
    if (typeof parentObj[k] === 'string' && /^[A-Za-z0-9_-]{2,12}$/.test(parentObj[k].trim())) {
      venueCode = parentObj[k].trim().toUpperCase();
      break;
    }
  }

  if ((lat !== null && lon !== null) || address || venueCode) {
    return {
      ...(venueCode ? { venueCode } : {}),
      ...(lat !== null && lon !== null ? { lat, lon } : {}),
      ...(address ? { address } : {})
    };
  }
  return null;
}

const JSON_IGNORED_BRANCH_KEYS = new Set([
  'seo', 'footer', 'header', 'nav', 'menu', 'menus', 'breadcrumb', 'breadcrumbs',
  'movies', 'movie', 'events', 'plays', 'sports', 'activities', 'offers', 'stream',
  'genres', 'languages', 'formats', 'cities', 'regions', 'states', 'filters', 'facets',
  'recommendations', 'recommended', 'similar', 'upcoming', 'comingsoon', 'nowshowing',
  'trending', 'popular', 'popularcinemas', 'topcinemas', 'banners', 'carousels',
  'analytics', 'meta', 'links', 'seolinks', 'searchsuggestions', 'allcities'
]);

const JSON_VENUE_ARRAY_KEYS = new Set([
  'venues', 'cinemas', 'theaters', 'theatres', 'showdetails', 'venuelist', 'cinemalist'
]);

function hasVenueSiblingProof(parentObj, parentArrayKey = '') {
  if (parentArrayKey && JSON_VENUE_ARRAY_KEYS.has(parentArrayKey.toLowerCase())) {
    return true;
  }
  if (!parentObj || typeof parentObj !== 'object' || Array.isArray(parentObj)) return false;
  const siblingKeys = Object.keys(parentObj).map(k => k.toLowerCase());
  return siblingKeys.some(k =>
    k === 'venuecode' || k === 'cinemacode' || k === 'venueaddress' ||
    k === 'showdetails' || k === 'showtimes' || k === 'shows' || k === 'sessions' ||
    k === 'venuelatitude' || k === 'venuelongitude' || k === 'iscinema'
  );
}

// Utility: Helper to recursively find valid theater names inside a parsed JSON object
function findTheatersInJSON(obj, foundSet, key = '', parentObj = null, containerKey = '', depth = 0) {
  if (!obj || depth > 14) return;
  
  if (typeof obj === 'string') {
    const lowercaseKey = key.toLowerCase();
    const isExplicitVenueKey =
      lowercaseKey.includes('venuename') ||
      lowercaseKey.includes('cinemaname') ||
      lowercaseKey.includes('theatername') ||
      lowercaseKey.includes('theatrename') ||
      (lowercaseKey.includes('venue') && !lowercaseKey.includes('url') && !lowercaseKey.includes('code') && !lowercaseKey.includes('address'));
    const isVerifiedGenericName = lowercaseKey === 'name' && hasVenueSiblingProof(parentObj, containerKey);

    if (isExplicitVenueKey || isVerifiedGenericName) {
      const trimmed = obj.trim();
      if (isCandidateTheaterName(trimmed)) {
        const clean = cleanTheaterName(trimmed);
        foundSet.add(clean);
        const meta = extractVenueMetadataFromObj(parentObj);
        if (meta) {
          const normKey = clean.toLowerCase().trim();
          const prev = venueMetadataMap.get(normKey) || {};
          venueMetadataMap.set(normKey, { ...prev, ...meta });
        }
      }
    }
    return;
  }
  
  if (Array.isArray(obj)) {
    for (const item of obj) {
      findTheatersInJSON(item, foundSet, key, null, key, depth + 1);
    }
  } else if (typeof obj === 'object') {
    for (const k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) {
        const lowerK = k.toLowerCase();
        if (JSON_IGNORED_BRANCH_KEYS.has(lowerK)) continue;
        findTheatersInJSON(obj[k], foundSet, k, obj, containerKey, depth + 1);
      }
    }
  }
}

// Scrape theater names currently listed on the page by finding active leaf name elements and searching JSON scripts
function scrapeTheaters() {
  const theaters = new Set();

  // 1. Scrape from script tags (JSON payload) to find virtualized/hidden theaters
  try {
    const scripts = document.querySelectorAll('script');
    scripts.forEach(script => {
      // Skip external scripts
      if (script.src) return;
      
      const text = script.textContent || '';
      if (!text) return;
      
      // Look for indicators of theater lists/initial states
      if (text.includes('venue') || text.includes('showDetail') || text.includes('__INITIAL_STATE__') || text.includes('__NEXT_DATA__')) {
        const jsonObjects = extractJSONFromScript(text);
        jsonObjects.forEach(obj => {
          findTheatersInJSON(obj, theaters);
        });
      }
    });
    console.log('[BMS Maps] Scraped from JSON script tags:', Array.from(theaters));
  } catch (e) {
    console.error('[BMS Maps] Error parsing script tags for theaters:', e);
  }

  // 2. Fallback/supplement: Scrape from DOM leaf elements
  try {
    const candidates = document.querySelectorAll('span, a, h4, h5, p, div');
    candidates.forEach(el => {
      if (el.closest('#bms-map-modal-overlay') || isFooterOrSeoElement(el)) {
        return;
      }
      if (el.children.length > 0) {
        return;
      }
      const text = (el.textContent || el.innerText || '').trim();
      if (isCandidateTheaterName(text)) {
        const clean = cleanTheaterName(text);
        if (isValidTheaterName(clean)) {
          theaters.add(clean);
        }
      }
    });
  } catch (e) {
    console.error('[BMS Maps] Error in DOM scrapeTheaters:', e);
  }

  return Array.from(theaters);
}

// Matches a BookMyShow cinema URL (/cinemas/<city>/<venue-slug>/buytickets/<VC>/... or /cinemas/<city>/<venue-slug>/<VC>)
function parseCinemaBuyticketsUrl(rawUrl, requireBuytickets = false) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const pattern = requireBuytickets
    ? /\/cinemas\/[^/]+\/([^/?#]+)\/buytickets\/([A-Za-z0-9]{2,12})(?:\/|\?|#|$)/i
    : /\/cinemas\/[^/]+\/([^/?#]+)\/(?:buytickets\/)?([A-Za-z0-9]{2,12})(?:\/|\?|#|$)/i;
  const match = rawUrl.match(pattern);
  if (!match) return null;
  return {
    slug: match[1].toLowerCase(),
    venueCode: match[2].toUpperCase()
  };
}

// Validates a BookMyShow cinema URL before placing in DOM links or navigating
function sanitizeBmsUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    const hostOk = parsed.hostname === 'in.bookmyshow.com' || parsed.hostname.endsWith('.bookmyshow.com');
    if (parsed.protocol === 'https:' && hostOk && parsed.pathname.includes('/cinemas/')) {
      return parsed.toString();
    }
  } catch (e) {}
  return '';
}

// Extracts BMS venue codes automatically from visible row links, logo alt attributes, and page cinema links
function scrapeVenueCodesFromDom(theaters) {
  const knownList = Array.isArray(theaters) ? theaters : scrapeTheaters();
  const assignCode = (theaterName, venueCode, rawVenueUrl = '') => {
    if (!theaterName || !venueCode) return;
    const normKey = theaterName.toLowerCase().trim();
    const prev = venueMetadataMap.get(normKey) || {};
    const safeUrl = sanitizeBmsUrl(rawVenueUrl);
    const nextMeta = { ...prev };
    let changed = false;
    if (!nextMeta.venueCode) {
      nextMeta.venueCode = venueCode;
      changed = true;
    }
    if (safeUrl && (!nextMeta.venueUrl || (safeUrl.includes('/buytickets/') && !nextMeta.venueUrl.includes('/buytickets/')))) {
      nextMeta.venueUrl = safeUrl;
      changed = true;
    }
    if (changed) {
      venueMetadataMap.set(normKey, nextMeta);
    }
  };

  // Check if current page itself is a single-cinema page
  const pathInfo = parseCinemaBuyticketsUrl(window.location.pathname, true);
  if (pathInfo && knownList.length === 1) {
    assignCode(knownList[0], pathInfo.venueCode, window.location.href);
  }

  const cityStopWords = new Set(
    (currentCity || scrapeCity() || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
  );
  const normalizeTokens = (str) =>
    (str || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(t => t.length >= 2 && !cityStopWords.has(t) && !['cinema', 'cinemas', 'mall', 'the', 'and', 'centre', 'center'].includes(t));

  const matchKnownByNameOrSlug = (candidateText, slug) => {
    if (candidateText) {
      const cleanCand = cleanTheaterName(candidateText).toLowerCase().trim();
      const directMatch = knownList.find(k => k.toLowerCase().trim() === cleanCand);
      if (directMatch) return directMatch;
    }
    const slugTokens = normalizeTokens(slug);
    if (slugTokens.length > 0 && knownList.length > 0) {
      let bestMatch = '';
      let bestScore = 0;
      let tieCount = 0;
      for (const tName of knownList) {
        const nameTokens = new Set(normalizeTokens(tName));
        let score = 0;
        for (const st of slugTokens) {
          if (nameTokens.has(st)) score++;
        }
        if (score > bestScore) {
          bestScore = score;
          bestMatch = tName;
          tieCount = 1;
        } else if (score > 0 && score === bestScore) {
          tieCount++;
        }
      }
      if (bestMatch && (bestScore >= 2 || (bestScore === 1 && slugTokens.length === 1 && tieCount === 1))) {
        return bestMatch;
      }
    }
    return '';
  };

  try {
    const seenVc = new Set();

    // Pass 1: Active theater grid links (/cinemas/<city>/<slug>/buytickets/<VC>/...)
    const buyticketLinks = document.querySelectorAll('a[href*="/buytickets/"]');
    for (const link of buyticketLinks) {
      if (link.closest('#bms-map-modal-overlay') || isFooterOrSeoElement(link)) continue;
      const href = link.getAttribute('href') || '';
      const parsed = parseCinemaBuyticketsUrl(href, true);
      if (!parsed || seenVc.has(parsed.venueCode)) continue;

      let matchedName = '';
      const altLabel = (link.getAttribute('alt') || link.getAttribute('aria-label') || '').trim();
      if (altLabel) {
        matchedName = matchKnownByNameOrSlug(altLabel, '');
      }

      // Row-scoped DOM climb (logo link and title span are siblings inside the row container)
      if (!matchedName) {
        let container = link;
        for (let d = 0; d < 6 && container; d++) {
          const rowLinks = container.querySelectorAll ? container.querySelectorAll('a[href*="/buytickets/"]') : [];
          const rowVcs = new Set();
          rowLinks.forEach(rl => {
            const p = parseCinemaBuyticketsUrl(rl.getAttribute('href') || '', true);
            if (p) rowVcs.add(p.venueCode);
          });
          if (rowVcs.size > 1) break;

          const textNodes = container.querySelectorAll ? container.querySelectorAll('span, a, h4, h5, p, div') : [];
          for (const tn of textNodes) {
            if (tn.children && tn.children.length > 0) continue;
            const rawTxt = (tn.textContent || tn.innerText || '').trim();
            if (!isCandidateTheaterName(rawTxt)) continue;
            const clean = cleanTheaterName(rawTxt);
            const norm = clean.toLowerCase().trim();
            const found = knownList.find(k => k.toLowerCase().trim() === norm);
            if (found || isValidTheaterName(clean)) {
              matchedName = found || clean;
              break;
            }
          }
          if (matchedName) break;
          container = container.parentElement;
        }
      }

      if (!matchedName) {
        matchedName = matchKnownByNameOrSlug('', parsed.slug);
      }

      if (matchedName) {
        seenVc.add(parsed.venueCode);
        assignCode(matchedName, parsed.venueCode, href);
      }
    }

    // Pass 2: Static /cinemas/<city>/<slug>/<VC> page links (e.g. offscreen virtualized venues present in Top Cinemas footer)
    const cinemaLinks = document.querySelectorAll('a[href*="/cinemas/"]');
    for (const link of cinemaLinks) {
      if (link.closest('#bms-map-modal-overlay')) continue;
      const href = link.getAttribute('href') || '';
      const parsed = parseCinemaBuyticketsUrl(href, false);
      if (!parsed || seenVc.has(parsed.venueCode)) continue;

      const labelText = (link.textContent || link.getAttribute('alt') || link.getAttribute('aria-label') || '').trim();
      const matchedName = matchKnownByNameOrSlug(labelText, parsed.slug);
      if (matchedName) {
        seenVc.add(parsed.venueCode);
        assignCode(matchedName, parsed.venueCode, href);
      }
    }
  } catch (e) {
    console.warn('[BMS Maps] Error scraping DOM venue codes:', e);
  }
}

// Requests exact BMS Showcase API coordinates/address for a venueCode via MAIN-world page_bridge.js
function fetchBmsShowcaseVenue(venueCode) {
  const safeCode = typeof venueCode === 'string' ? venueCode.trim().toUpperCase() : '';
  if (!/^[A-Z0-9_-]{2,12}$/.test(safeCode)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const requestId = `showcase_${nextShowcaseRequestId++}`;
    const timer = setTimeout(() => {
      if (pendingShowcaseRequests.has(requestId)) {
        pendingShowcaseRequests.delete(requestId);
        resolve(null);
      }
    }, 5000);

    pendingShowcaseRequests.set(requestId, {
      timer,
      resolve: (payload) => {
        clearTimeout(timer);
        resolve(payload);
      }
    });

    try {
      window.postMessage(
        { source: 'bms-maps-content', type: 'fetch_showcase', requestId, venueCode: safeCode },
        window.location.origin
      );
    } catch (e) {
      clearTimeout(timer);
      pendingShowcaseRequests.delete(requestId);
      resolve(null);
    }
  });
}

// Ingests venue metadata captured passively by MAIN-world page_bridge.js
function ingestBridgeVenues(venues) {
  if (!Array.isArray(venues)) return;
  const knownCity = (currentCity || scrapeCity() || '').toLowerCase().trim();
  let updatedActiveMap = false;

  venues.forEach(item => {
    if (!item || typeof item.name !== 'string') return;
    const rawName = item.name.trim().slice(0, 150);
    const clean = cleanTheaterName(rawName);
    if (!clean || !isValidTheaterName(clean)) return;

    const normKey = clean.toLowerCase().trim();
    const matchesKnown = isCandidateTheaterName(rawName) ||
      currentResults.some(r => r.name.toLowerCase().trim() === normKey);
    if (!matchesKnown) return;

    const safeLat = Number.isFinite(item.lat) && item.lat >= 6 && item.lat <= 38 ? item.lat : null;
    const safeLon = Number.isFinite(item.lon) && item.lon >= 68 && item.lon <= 98 ? item.lon : null;
    const rawCode = typeof item.venueCode === 'string' ? item.venueCode.trim().toUpperCase() : '';
    const safeCode = /^[A-Z0-9_-]{2,12}$/.test(rawCode) ? rawCode : '';
    const safeAddress = typeof item.address === 'string' ? item.address.trim().slice(0, 300) : '';

    const prev = venueMetadataMap.get(normKey) || {};
    const nextMeta = {
      ...prev,
      ...(safeCode ? { venueCode: safeCode } : {}),
      ...(safeAddress ? { address: safeAddress } : {}),
      ...(safeLat !== null && safeLon !== null ? { lat: safeLat, lon: safeLon } : {})
    };
    venueMetadataMap.set(normKey, nextMeta);

    // If exact BookMyShow coordinates arrived automatically, store and upgrade active markers
    if (knownCity && typeof nextMeta.lat === 'number' && typeof nextMeta.lon === 'number') {
      const cacheKey = `${normKey}|${knownCity}`;
      const existingCache = geocodeCache.get(cacheKey);
      if (!existingCache || !existingCache.success || existingCache.approximate || !existingCache.fromBms) {
        const upgraded = {
          name: (existingCache && existingCache.name) || clean,
          lat: nextMeta.lat,
          lon: nextMeta.lon,
          displayName: nextMeta.address || (existingCache && existingCache.displayName) || `${currentCity || 'India'}`,
          success: true,
          approximate: false,
          fromBms: true
        };
        geocodeCache.set(cacheKey, upgraded);
        savePersistentGeocodeCache();

        const idx = currentResults.findIndex(r => r.name.toLowerCase().trim() === normKey);
        if (idx !== -1) {
          currentResults[idx] = upgraded;
          updatedActiveMap = true;
        }
      }
    }
  });

  if (updatedActiveMap && map) {
    renderMap(getFilteredResults(currentResults), currentCity || scrapeCity(), false);
    renderSidebar(currentResults, currentCity || scrapeCity());
  }
}

window.addEventListener('message', (event) => {
  if (
    event.source !== window ||
    event.origin !== window.location.origin ||
    !event.data ||
    event.data.source !== 'bms-maps-bridge'
  ) {
    return;
  }
  if (event.data.type === 'venues') {
    ingestBridgeVenues(event.data.venues);
  } else if (event.data.type === 'showcase_result' && typeof event.data.requestId === 'string') {
    const entry = pendingShowcaseRequests.get(event.data.requestId);
    if (entry) {
      pendingShowcaseRequests.delete(event.data.requestId);
      const venue = event.data.venue && typeof event.data.venue === 'object' ? event.data.venue : null;
      const validVenue = venue && Number.isFinite(venue.lat) && Number.isFinite(venue.lon) &&
        venue.lat >= 6 && venue.lat <= 38 && venue.lon >= 68 && venue.lon <= 98
        ? {
            venueCode: typeof venue.venueCode === 'string' ? venue.venueCode.slice(0, 12) : '',
            name: typeof venue.name === 'string' ? venue.name.slice(0, 150) : '',
            lat: venue.lat,
            lon: venue.lon,
            ...(typeof venue.address === 'string' ? { address: venue.address.slice(0, 300) } : {})
          }
        : (venue && typeof venue.address === 'string' ? { address: venue.address.slice(0, 300) } : null);
      entry.resolve(event.data.ok ? validVenue : validVenue);
    }
  }
});

// Scrape BookMyShow date selectors from main page using stable URL patterns and robust text fallbacks
function scrapeDates() {
  const datesMap = new Map(); // Key: "YYYY-MM-DD" -> Date Info
  
  try {
    // 1. Baseline Year and Month from URL or Today
    let currentYear = new Date().getFullYear();
    let currentMonth = new Date().getMonth(); // 0-indexed
    let currentDay = new Date().getDate();
    
    // Support optional trailing slash or query params
    const pathDateMatch = window.location.pathname.match(/\/(\d{8})(?:\?|#|$|\/)/);
    if (pathDateMatch) {
      currentYear = parseInt(pathDateMatch[1].substring(0, 4));
      currentMonth = parseInt(pathDateMatch[1].substring(4, 6)) - 1;
      currentDay = parseInt(pathDateMatch[1].substring(6, 8));
    }
    
        const pathHasDate = !!pathDateMatch;

    // Helper to check if element is disabled / grayed out
    function isElementDisabled(el) {
      if (!el) return false;
      let current = el;
      for (let i = 0; i < 3 && current; i++) {
        // 1. Check classes and attributes
        const classStr = String(current.className || '').toLowerCase();
        if (
          classStr.includes('disabled') || 
          classStr.includes('inactive') || 
          classStr.includes('grayed') || 
          classStr.includes('greyed') ||
          current.getAttribute('disabled') === 'true' || 
          current.getAttribute('aria-disabled') === 'true'
        ) {
          return true;
        }

        // 2. Check computed styles (very robust for obfuscated styled-components)
        try {
          const style = window.getComputedStyle(current);
          if (style) {
            if (style.pointerEvents === 'none') {
              return true;
            }
            const opacity = parseFloat(style.opacity);
            if (!isNaN(opacity) && opacity < 0.6) {
              return true;
            }
            // Check if text color is grayed-out in light theme (RGB values all high/close to light gray)
            const color = style.color || '';
            const match = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
            if (match) {
              const r = parseInt(match[1]);
              const g = parseInt(match[2]);
              const b = parseInt(match[3]);
              if (r > 165 && g > 165 && b > 165 && Math.abs(r - g) < 15 && Math.abs(g - b) < 15) {
                return true;
              }
            }
          }
        } catch (e) {}

        current = current.parentElement;
      }
      return false;
    }

    // Helper to score how "good" a DOM element is for click targets
    function getElementScore(el) {
      if (!el) return 0;
      let score = 1;
      const tagName = String(el.tagName || '').toLowerCase();
      if (tagName === 'a' || tagName === 'button') {
        score += 3;
      }
      if (el.getAttribute('href')) {
        score += 2;
      }
      const classStr = String(el.className || '').toLowerCase();
      if (classStr.includes('active') || classStr.includes('selected') || classStr.includes('current') || classStr.includes('select')) {
        score += 5;
      }
      if (el.getAttribute('aria-selected') === 'true') {
        score += 5;
      }
      return score;
    }

    // Helper to add a resolved date to the map
    function addDate(dateObj, element, isActiveLabel = false) {
      const yyyy = dateObj.getFullYear();
      const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
      const dd = String(dateObj.getDate()).padStart(2, '0');
      const key = `${yyyy}-${mm}-${dd}`;
      
      const displayStr = dateObj.toLocaleDateString('en-US', { 
        weekday: 'short', 
        day: 'numeric', 
        month: 'short' 
      }).toUpperCase();

      const isPathMatch = pathHasDate && (pathDateMatch[1] === `${yyyy}${mm}${dd}`);
      const isToday = (dateObj.getDate() === new Date().getDate() && dateObj.getMonth() === new Date().getMonth() && dateObj.getFullYear() === new Date().getFullYear());

      const newScore = getElementScore(element);
      const existing = datesMap.get(key);
      const existingScore = existing ? getElementScore(existing.element) : -1;

      if (!existing || newScore > existingScore) {
        datesMap.set(key, {
          text: displayStr,
          element: element,
          dateObj: dateObj,
          isPathMatch: isPathMatch,
          hasActiveLabel: isActiveLabel,
          isToday: isToday,
          active: false // Will resolve later
        });
      } else {
        if (isActiveLabel) {
          existing.hasActiveLabel = true;
        }
      }
    }

    // ==========================================
    // Method 1: Scan stable anchor links with date endings
    // ==========================================
    const currentPath = window.location.pathname;
    const pathPrefix = currentPath.replace(/\/\d{8}\/?$/, '/');

    const links = document.querySelectorAll('a');
    for (const link of links) {
      if (link.closest('#bms-map-modal-overlay') || isElementDisabled(link)) {
        continue;
      }
      
      const href = link.getAttribute('href') || '';
      if (!href || href.startsWith('javascript:')) {
        continue;
      }

      try {
        const resolvedPath = new URL(href, window.location.href).pathname;
        // Verify that this link actually belongs to the current movie/cinema page prefix (excludes other theater links)
        if (!resolvedPath.startsWith(pathPrefix)) {
          continue;
        }

        const match = resolvedPath.match(/\/(\d{8})\/?$/);
        if (match) {
          const dateStr = match[1];
          const y = parseInt(dateStr.substring(0, 4));
          const m = parseInt(dateStr.substring(4, 6)) - 1;
          const d = parseInt(dateStr.substring(6, 8));
          const dateObj = new Date(y, m, d);
          addDate(dateObj, link);
        }
      } catch (err) {}
    }

    // ==========================================
    // Method 2: Scan DOM text elements (broad fallbacks for SPAs/buttons)
    // ==========================================
    const weekdaysMap = {
      TODAY: 'TODAY', TOM: 'TOM', TOMORROW: 'TOMORROW',
      SUN: 'SUN', MON: 'MON', TUE: 'TUE', WED: 'WED', THU: 'THU', FRI: 'FRI', SAT: 'SAT',
      SUNDAY: 'SUN', MONDAY: 'MON', TUESDAY: 'TUE', WEDNESDAY: 'WED', THURSDAY: 'THU', FRIDAY: 'FRI', SATURDAY: 'SAT'
    };

    const monthsMap = {
      JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
      JANUARY: 0, FEBRUARY: 1, MARCH: 2, APRIL: 3, JUNE: 5, JULY: 6, AUGUST: 7, SEPTEMBER: 8, OCTOBER: 9, NOVEMBER: 10, DECEMBER: 11
    };

    function parseDateFromTokens(text) {
      const cleaned = text.toUpperCase().replace(/[^A-Z0-9]/g, ' ').trim();
      const tokens = cleaned.split(/\s+/);
      if (tokens.length > 8 || tokens.length === 0 || tokens[0] === '') {
        return null;
      }

      let weekdayVal = null;
      let dayVal = null;
      let monthVal = null;

      for (const t of tokens) {
        if (weekdaysMap[t]) {
          weekdayVal = weekdaysMap[t];
        } else if (monthsMap[t] !== undefined) {
          monthVal = monthsMap[t];
        } else if (/^\d{1,2}$/.test(t)) {
          dayVal = parseInt(t);
        }
      }

      if (weekdayVal === 'TODAY' || weekdayVal === 'TOM' || weekdayVal === 'TOMORROW') {
        return { weekday: weekdayVal, day: dayVal, month: monthVal };
      }

      // Allow matching if we have a day and (either a weekday or a month)
      if (dayVal !== null && (weekdayVal || monthVal !== null)) {
        return { weekday: weekdayVal, day: dayVal, month: monthVal };
      }

      return null;
    }

    // Query candidate elements globally
    const candidates = document.querySelectorAll('a, button, li, div, span');
    for (const el of candidates) {
      if (el.closest('#bms-map-modal-overlay')) {
        continue;
      }
      
      // Limit child count to avoid matching huge parent panels/containers (allow complex/decorated wrappers)
      if (el.children.length > 12) {
        continue;
      }

      // Fast pre-filter using textContent (very fast, no reflow) to check if weekday/relative day/month is present
      const textContentLower = (el.textContent || '').toLowerCase();
      if (!/(today|tom|tomorrow|sun|mon|tue|wed|thu|fri|sat|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/.test(textContentLower)) {
        continue;
      }

      // Safe to query innerText/textContent for token parsing
      const text = (el.innerText || el.textContent || '').trim();
      if (!text) continue;

      const parsed = parseDateFromTokens(text);
      if (parsed) {
        let y = currentYear;
        let m = currentMonth;
        let d = currentDay;

        if (parsed.day !== null) {
          d = parsed.day;
          if (parsed.month !== null) {
            m = parsed.month;
            if (m < currentMonth - 6) {
              y += 1;
            } else if (m > currentMonth + 6) {
              y -= 1;
            }
          } else if (d < currentDay - 10) {
            m += 1;
            if (m > 11) {
              m = 0;
              y += 1;
            }
          } else if (d > currentDay + 20) {
            m -= 1;
            if (m < 0) {
              m = 11;
              y -= 1;
            }
          }
        } else {
          // Relative TODAY / TOMORROW labels always anchor to real wall-clock today
          const now = new Date();
          y = now.getFullYear();
          m = now.getMonth();
          d = now.getDate();
          if (parsed.weekday === 'TOM' || parsed.weekday === 'TOMORROW') {
            d += 1;
          }
          if (parsed.month !== null) {
            m = parsed.month;
          }
        }

        const dateObj = new Date(y, m, d);
        const clickable = el.closest('li, button, a, div') || el;
        
        // Skip disabled/inactive/grayed-out date button elements
        if (isElementDisabled(el) || isElementDisabled(clickable)) {
          continue;
        }
        
        const classStr = String(clickable.className || '') + ' ' + String(el.className || '');
        const isActiveLabel = 
          classStr.includes('active') || 
          classStr.includes('selected') || 
          classStr.includes('current') || 
          classStr.includes('select') ||
          el.getAttribute('aria-selected') === 'true' ||
          clickable.getAttribute('aria-selected') === 'true';

        addDate(dateObj, clickable, isActiveLabel);
      }
    }
  } catch (e) {
    console.error('Error scraping dates:', e);
  }

  // Convert map to sorted list by date value
  const sortedDates = Array.from(datesMap.values()).sort((a, b) => a.dateObj - b.dateObj);
  
  let activeIndex = -1;
  // Priority 1: Match path date
  activeIndex = sortedDates.findIndex(d => d.isPathMatch);
  
  // Priority 2: Match active label
  if (activeIndex === -1) {
    activeIndex = sortedDates.findIndex(d => d.hasActiveLabel);
  }
  
  // Priority 3: Match today's date
  if (activeIndex === -1) {
    activeIndex = sortedDates.findIndex(d => d.isToday);
  }
  
  // Priority 4: Default to first date
  if (activeIndex === -1 && sortedDates.length > 0) {
    activeIndex = 0;
  }
  
  // Set the resolved active flag
  sortedDates.forEach((d, idx) => {
    d.active = (idx === activeIndex);
  });

  console.log('[BMS Maps] Scraped dates resolved:', sortedDates.map(d => `${d.text} (active: ${d.active}, path: ${d.isPathMatch}, label: ${d.hasActiveLabel}, today: ${d.isToday})`));
  return sortedDates;
}

// Locate the DOM element for the theater name
function getTheaterNameElement(theaterName) {
  try {
    const tNameNorm = theaterName.toLowerCase().replace(/\s+/g, ' ').trim();
    
    const candidates = document.querySelectorAll('span, a, h4, h5, p, div');
    for (const el of candidates) {
      if (el.closest('#bms-map-modal-overlay') || isFooterOrSeoElement(el)) {
        continue;
      }
      if (el.children.length > 0) {
        continue;
      }
      
      const text = (el.textContent || el.innerText || '').trim();
      if (isCandidateTheaterName(text)) {
        const clean = cleanTheaterName(text).toLowerCase().replace(/\s+/g, ' ').trim();
        if (clean === tNameNorm || clean.includes(tNameNorm) || tNameNorm.includes(clean)) {
          return el;
        }
      }
    }
  } catch (e) {
    console.error('[BMS Maps] Error finding theater name element:', e);
  }
  return null;
}

// Scan up to 6 parent levels for a native favorite/heart button
function getNativeFavoriteButtonFromElement(nameEl) {
  if (!nameEl) return null;
  try {
    let parent = nameEl;
    for (let i = 0; i < 6 && parent; i++) {
      // Look for buttons, links, div, spans or svgs that match favorite keywords
      const elements = parent.querySelectorAll('a, button, div, span, svg, i');
      for (const el of elements) {
        if (el.closest('#bms-map-modal-overlay')) {
          continue;
        }

        const classStr = String(el.getAttribute('class') || '').toLowerCase();
        const idStr = String(el.id || '').toLowerCase();
        const ariaStr = String(el.getAttribute('aria-label') || '').toLowerCase();
        const titleStr = String(el.getAttribute('title') || '').toLowerCase();
        const textStr = String(el.textContent || '').toLowerCase();

        // Skip info buttons
        if (
          classStr.includes('info') || 
          idStr.includes('info') || 
          ariaStr.includes('info') || 
          titleStr.includes('info')
        ) {
          continue;
        }

        // Check for favorite keywords or heart character
        const isFavorite = 
          classStr.includes('heart') || classStr.includes('fav') || classStr.includes('shortlist') || 
          classStr.includes('like') || classStr.includes('wish') || classStr.includes('interest') ||
          classStr.includes('love') || classStr.includes('save') ||
          idStr.includes('heart') || idStr.includes('fav') || idStr.includes('shortlist') || 
          ariaStr.includes('heart') || ariaStr.includes('fav') || ariaStr.includes('shortlist') || 
          titleStr.includes('heart') || titleStr.includes('fav') || titleStr.includes('shortlist') ||
          textStr.includes('heart') || textStr.includes('fav') || textStr.includes('shortlist') ||
          textStr.includes('♡') || textStr.includes('♥');

        if (isFavorite) {
          // Return the clickable element container (or the element itself)
          return el.closest('button, a, [role="button"]') || el;
        }
      }

      // Check for any SVGs that might represent icons (excluding info)
      const svgs = parent.querySelectorAll('svg');
      for (const svg of svgs) {
        const clickable = svg.closest('button, a, div, span') || svg;
        const classStr = String(clickable.getAttribute('class') || '').toLowerCase();
        const idStr = String(clickable.id || '').toLowerCase();
        const ariaStr = String(clickable.getAttribute('aria-label') || '').toLowerCase();
        const titleStr = String(clickable.getAttribute('title') || '').toLowerCase();
        
        if (
          classStr.includes('info') || 
          idStr.includes('info') || 
          ariaStr.includes('info') || 
          titleStr.includes('info')
        ) {
          continue;
        }

        const path = svg.querySelector('path');
        if (path) {
          const d = path.getAttribute('d') || '';
          if (d.length > 15) { // typical icon path length
            return clickable;
          }
        }
      }
    }
  } catch (e) {
    console.error('[BMS Maps] Error scanning for native favorite button:', e);
  }
  return null;
}

// Scan up to 6 parent levels for an info button/icon
function findInfoButtonInRow(nameEl) {
  if (!nameEl) return null;
  try {
    let parent = nameEl;
    for (let i = 0; i < 6 && parent; i++) {
      const elements = parent.querySelectorAll('a, button, div, span, svg, i');
      for (const el of elements) {
        if (el.closest('#bms-map-modal-overlay')) {
          continue;
        }

        const classStr = String(el.getAttribute('class') || '').toLowerCase();
        const idStr = String(el.id || '').toLowerCase();
        const ariaStr = String(el.getAttribute('aria-label') || '').toLowerCase();
        const titleStr = String(el.getAttribute('title') || '').toLowerCase();

        if (
          classStr.includes('info') || 
          idStr.includes('info') || 
          ariaStr.includes('info') || 
          titleStr.includes('info')
        ) {
          return el.closest('button, a, [role="button"]') || el;
        }
      }
    }
  } catch (e) {
    console.error('[BMS Maps] Error scanning for info button:', e);
  }
  return null;
}

// Scrape BookMyShow native favorite buttons (Heart icon) - scoping filtered to main page
function getNativeFavoriteButton(theaterName) {
  const nameEl = getTheaterNameElement(theaterName);
  if (!nameEl) return null;
  return getNativeFavoriteButtonFromElement(nameEl);
}

// Detect if the native heart is currently active
function isNativeFavoriteActive(favButton) {
  if (!favButton) return false;
  try {
    const svg = favButton.querySelector('svg');
    if (svg) {
      const fill = svg.getAttribute('fill');
      if (fill && fill !== 'none' && fill !== 'currentColor' && fill !== '#fff' && fill !== '#ffffff') {
        return true;
      }
      const path = svg.querySelector('path');
      if (path) {
        const pathFill = path.getAttribute('fill');
        if (pathFill && pathFill !== 'none' && pathFill !== 'currentColor' && pathFill !== '#fff' && pathFill !== '#ffffff') {
          return true;
        }
      }
    }
    const classStr = String(favButton.getAttribute('class') || '');
    if (classStr.includes('active') || classStr.includes('selected') || classStr.includes('fav-active')) {
      return true;
    }
  } catch (e) {}
  return false;
}

// Injects our custom favorites star next to BookMyShow's native heart icon on the main page
function injectStarsOnMainPage() {
  try {
    const theaters = scrapeTheaters();
    console.log('[BMS Maps] injectStarsOnMainPage starting. Scraped theaters:', theaters);
    
    const existingStarsMap = new Map();
    document.querySelectorAll('.bms-main-page-star').forEach(star => {
      const tName = star.getAttribute('data-theater');
      if (tName) {
        existingStarsMap.set(tName.toLowerCase().trim(), star);
      }
    });

    theaters.forEach(name => {
      const key = name.toLowerCase().trim();
      // Check if star is already injected
      const existingStar = existingStarsMap.get(key);
      if (existingStar) {
        // Sync the star color state in case it changed
        const svg = existingStar.querySelector('svg');
        if (svg) {
          const isStarred = starredTheaters.has(key);
          svg.setAttribute('fill', isStarred ? '#ff9800' : 'none');
        }
        return;
      }

      console.log(`[BMS Maps] Processing star injection for theater: "${name}"`);
      const nameEl = getTheaterNameElement(name);
      if (nameEl) {
        const nativeHeart = getNativeFavoriteButtonFromElement(nameEl);
        let targetInsertEl = nativeHeart;
        let insertionSource = 'native heart';

        if (!targetInsertEl) {
          // Fallback 1: Find info button in the theater row to insert after
          targetInsertEl = findInfoButtonInRow(nameEl);
          insertionSource = 'info button';
        }

        if (!targetInsertEl) {
          // Fallback 2: Insert directly after theater name element
          targetInsertEl = nameEl;
          insertionSource = 'name element';
        }

        if (targetInsertEl) {
          const isStarred = starredTheaters.has(key);
          const starFill = isStarred ? '#ff9800' : 'none';

          const starSpan = document.createElement('span');
          starSpan.className = 'bms-main-page-star';
          starSpan.setAttribute('data-theater', name);
          starSpan.setAttribute('title', 'Favorite this theater (Extension)');
          starSpan.innerHTML = `
            <svg class="bms-star-svg" viewBox="0 0 24 24" fill="${starFill}" style="width: 16px; height: 16px; stroke: #ff9800; stroke-width: 2px; transition: all 0.2s;"><path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>
          `;

          // Insert right next to target element
          targetInsertEl.insertAdjacentElement('afterend', starSpan);
          console.log(`[BMS Maps] Successfully injected star for "${name}" after ${insertionSource}. Element:`, targetInsertEl);

          starSpan.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            toggleStarredState(name);
          });
        } else {
          console.warn(`[BMS Maps] Could not resolve insertion element for theater: "${name}"`);
        }
      } else {
        console.log(`[BMS Maps] Could not find nameEl for theater name: "${name}" (expected if theater row is virtualized/off-screen)`);
      }
    });
  } catch (e) {
    console.error('[BMS Maps] Error in injectStarsOnMainPage:', e);
  }
}

// Toggles the starred status persistently in chrome storage and syncs all UI elements
function toggleStarredState(theaterName) {
  const key = theaterName.toLowerCase().trim();
  const isStarred = starredTheaters.has(key);

  if (isStarred) {
    starredTheaters.delete(key);
  } else {
    starredTheaters.add(key);
  }

  // Session-only favorites: Do NOT save starredTheaters to local storage.
  const newFill = !isStarred ? '#ff9800' : 'none';

  // Update main page stars
  document.querySelectorAll('.bms-main-page-star').forEach(star => {
    const attr = star.getAttribute('data-theater');
    if (attr && attr.toLowerCase().trim() === key) {
      const svg = star.querySelector('svg');
      if (svg) svg.setAttribute('fill', newFill);
    }
  });

  // Update sidebar list star if open
  document.querySelectorAll('.bms-sidebar-star').forEach(star => {
    const attr = star.getAttribute('data-theater');
    if (attr && attr.toLowerCase().trim() === key) {
      const svg = star.querySelector('svg');
      if (svg) svg.setAttribute('fill', newFill);
    }
  });

  // Update active DOM popup star if open
  document.querySelectorAll('.bms-popup-star').forEach(star => {
    const attr = star.getAttribute('data-theater');
    if (attr && attr.toLowerCase().trim() === key) {
      const svg = star.querySelector('svg');
      if (svg) svg.setAttribute('fill', newFill);
    }
  });

  // Update Leaflet marker's bound popup template content and re-binds if open
  const marker = activeMarkers.get(key);
  if (marker) {
    const latlng = marker.getLatLng();
    const rawLat = marker.options.rawLat ?? latlng.lat;
    const rawLon = marker.options.rawLon ?? latlng.lng;
    const displayName = marker.options.displayName || 'Location found';
    marker.setPopupContent(buildMarkerPopupHtml(theaterName, rawLat, rawLon, currentCity, displayName, marker.options.approximate));

    // Re-bind popup click listener immediately if the popup is currently open
    if (marker.isPopupOpen()) {
      bindPopupStarHandler(marker, theaterName);
    }
  }

  if (filterStarredOnly) {
    applySidebarFilter();
  }
}

// Builds shared Leaflet popup HTML for a theater marker
function buildMarkerPopupHtml(theaterName, lat, lon, city, displayName, isApproximate = false) {
  const numLat = Number(lat);
  const numLon = Number(lon);
  const hasCoords = Number.isFinite(numLat) && Number.isFinite(numLon);
  const normKey = String(theaterName || '').toLowerCase().trim();
  const isStarred = starredTheaters.has(normKey);
  const starFill = isStarred ? '#ff9800' : 'none';
  const distanceText = userCoords && hasCoords ? getFormattedDistance(numLat, numLon) : '';
  const mapsUrl = hasCoords
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${numLat},${numLon}`)}`
    : '#';
  const meta = venueMetadataMap.get(normKey);
  const safeShowtimesUrl = meta && meta.venueUrl ? sanitizeBmsUrl(meta.venueUrl) : '';
  const hasDomRow = Boolean(getTheaterNameElement(theaterName));

  return `
    <div class="bms-popup-content">
      <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;">
        <h4 class="bms-popup-title">${escapeHtml(theaterName)}</h4>
        <span class="bms-popup-star" data-theater="${escapeHtml(theaterName)}" style="cursor: pointer; display: inline-flex; align-items: center;" title="Favorite this theater">
          <svg class="bms-star-svg" viewBox="0 0 24 24" fill="${starFill}" style="width: 18px; height: 18px; stroke: #ff9800; stroke-width: 2px; transition: all 0.2s;"><path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>
        </span>
      </div>
      ${isApproximate ? `<div class="bms-popup-approx">Approximate area (exact pin unavailable)</div>` : ''}
      <div class="bms-popup-details">
        <div class="bms-popup-detail-row">
          <svg class="bms-popup-icon" viewBox="0 0 24 24"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
          <span>${escapeHtml(city)}</span>
        </div>
        ${distanceText ? `
          <div class="bms-popup-detail-row" style="color: #f84464; font-weight: 700;">
            <svg class="bms-popup-icon" style="fill: #f84464;" viewBox="0 0 24 24"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
            <span>${distanceText} away</span>
          </div>
        ` : ''}
      </div>
      <p class="bms-popup-address">${escapeHtml(displayName || 'Location found')}</p>
      <div class="bms-popup-actions">
        ${hasCoords ? `<a class="bms-popup-directions" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Google Maps &#8599;</a>` : ''}
        ${hasDomRow ? `<button type="button" class="bms-popup-jump-btn" data-theater="${escapeHtml(theaterName)}">Showtimes &darr;</button>` : (safeShowtimesUrl ? `<a class="bms-popup-directions secondary" href="${escapeHtml(safeShowtimesUrl)}" target="_blank" rel="noopener noreferrer">Showtimes &#8599;</a>` : '')}
      </div>
    </div>
  `;
}

// Closes modal and scrolls straight to the matching theater row on BookMyShow
function jumpToTheaterOnPage(theaterName) {
  const rowEl = getTheaterNameElement(theaterName);
  const overlay = document.getElementById('bms-map-modal-overlay');
  if (overlay) overlay.classList.remove('active');
  if (rowEl && typeof rowEl.scrollIntoView === 'function') {
    rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevOutline = rowEl.style.outline;
    const prevRadius = rowEl.style.borderRadius;
    rowEl.style.outline = '2px solid #f84464';
    rowEl.style.borderRadius = '4px';
    setTimeout(() => {
      rowEl.style.outline = prevOutline;
      rowEl.style.borderRadius = prevRadius;
    }, 2200);
  }
}

// Binds favorite star and jump-to-showtimes handlers inside an open Leaflet popup DOM element
function bindPopupStarHandler(marker, theaterName) {
  const popup = marker.getPopup();
  const container = popup ? popup.getElement() : null;
  if (!container) return;
  const starIcon = container.querySelector('.bms-popup-star');
  if (starIcon && (!starIcon.dataset || !starIcon.dataset.bmsBound)) {
    if (starIcon.dataset) starIcon.dataset.bmsBound = '1';
    starIcon.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      toggleStarredState(theaterName);
    });
  }
  const jumpBtn = container.querySelector('.bms-popup-jump-btn');
  if (jumpBtn && (!jumpBtn.dataset || !jumpBtn.dataset.bmsBound)) {
    if (jumpBtn.dataset) jumpBtn.dataset.bmsBound = '1';
    jumpBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      jumpToTheaterOnPage(theaterName);
    });
  }
}

// Haversine Distance Helper: Calculates distance in km between two lat/lon coordinates
function getHaversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Radius of the Earth in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = 
    Math.sin(dLat/2) * Math.sin(dLat/2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
    Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

// Returns a formatted distance string if user location is available
function getFormattedDistance(lat, lon) {
  if (!userCoords) return '';
  const dist = getHaversineDistance(userCoords.lat, userCoords.lon, lat, lon);
  return `${dist.toFixed(1)} km`;
}

// Fetch user's current GPS location and trigger views update
function fetchUserLocation(onSuccessCallback, onErrorCallback) {
  if (!navigator.geolocation) {
    if (onErrorCallback) onErrorCallback('Geolocation not supported by browser');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (position) => {
      userCoords = {
        lat: position.coords.latitude,
        lon: position.coords.longitude
      };
      console.log('[BMS Maps] User location retrieved successfully:', userCoords);
      if (onSuccessCallback) {
        onSuccessCallback();
      }
    },
    (error) => {
      console.warn('[BMS Maps] Geolocation access denied or failed:', error.message);
      if (onErrorCallback) {
        onErrorCallback(error.message || 'Location access denied');
      }
    },
    { enableHighAccuracy: true, timeout: 6000, maximumAge: 300000 }
  );
}

// Handles theme switching: updates CSS classes (CSS tile filter themes map instantaneously)
function toggleTheme(modalContainer) {
  if (currentTheme === 'dark') {
    currentTheme = 'light';
    modalContainer.classList.remove('bms-theme-dark');
    modalContainer.classList.add('bms-theme-light');
  } else {
    currentTheme = 'dark';
    modalContainer.classList.remove('bms-theme-light');
    modalContainer.classList.add('bms-theme-dark');
  }
}

// Inject modern Map modal window with split-pane layout
function injectModal() {
  let overlay = document.getElementById('bms-map-modal-overlay');
  if (overlay) return overlay;

  overlay = document.createElement('div');
  overlay.id = 'bms-map-modal-overlay';
  overlay.className = 'bms-map-overlay';

  // Modal incorporates theme, city label, date switcher dropdown, theme-toggle, map canvas, and sidebar list
  overlay.innerHTML = `
    <div class="bms-map-modal bms-theme-light" id="bms-map-modal-card">
      <div class="bms-map-header">
        <div class="bms-map-title-wrapper">
          <h3 class="bms-map-title">Theater Map</h3>
          <span id="bms-theater-count" class="bms-map-badge" style="display: none;">0 Theaters</span>
          <span id="bms-header-progress" class="bms-map-badge">Loading (0/0) Theatres...</span>
        </div>
        <div class="bms-map-controls">
          <span class="bms-map-label">City:</span>
          <span id="bms-city-badge">Bengaluru</span>
          
          <span id="bms-date-label" class="bms-map-label" style="display: none;">Date:</span>
          <select id="bms-date-select" class="bms-map-input" style="width: 125px !important; display: none; padding: 4px 8px !important; font-size: 13px !important;"></select>

          <button id="bms-locate-btn" class="bms-map-btn" title="Locate Me">
            <svg viewBox="0 0 24 24" style="width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2px;"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/><path d="M12 2V0M12 24v-2M2 12H0m24 0h-2"/></svg>
          </button>

          <button id="bms-reload-btn" class="bms-map-btn" title="Reload Theater Data">
            <svg viewBox="0 0 24 24" style="width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2.5px;"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l.57.81"/></svg>
          </button>
          
          <button id="bms-theme-toggle-btn" class="bms-map-btn" title="Toggle Light/Dark Theme">
            <svg class="bms-theme-icon" viewBox="0 0 24 24" style="width: 18px; height: 18px; fill: currentColor;">
              <path d="M12 2A10 10 0 0 0 2 12a10 10 0 0 0 10 10 10 10 0 0 0 10-10A10 10 0 0 0 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8v16z"/>
            </svg>
          </button>
          <button id="bms-close-modal-btn" class="bms-map-close-btn">&times;</button>
        </div>
      </div>
      <div class="bms-map-content">
        <div id="bms-map-container" class="bms-map-element"></div>
        
        <!-- Right side theater panel -->
        <div class="bms-map-sidebar">
          <div class="bms-sidebar-header">List of Theaters <span id="bms-sidebar-count" style="font-size: 11px; font-weight: 500; margin-left: 6px;"></span></div>
          <div class="bms-sidebar-filters">
            <input id="bms-sidebar-search" type="search" class="bms-sidebar-search" placeholder="Search mall or area..." />
            <button id="bms-starred-filter-btn" type="button" class="bms-starred-filter-btn" title="Show only starred theaters">&#9733; Starred</button>
          </div>
          <ul id="bms-sidebar-list" class="bms-sidebar-list"></ul>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  // Bind sidebar search and starred-only filters
  const searchInput = overlay.querySelector('#bms-sidebar-search');
  const starredFilterBtn = overlay.querySelector('#bms-starred-filter-btn');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      sidebarSearchQuery = e.target.value || '';
      applySidebarFilter();
    });
  }
  if (starredFilterBtn) {
    starredFilterBtn.addEventListener('click', () => {
      filterStarredOnly = !filterStarredOnly;
      applySidebarFilter();
    });
  }

  // Bind close buttons
  const closeBtn = overlay.querySelector('#bms-close-modal-btn');
  closeBtn.addEventListener('click', () => {
    overlay.classList.remove('active');
  });

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      overlay.classList.remove('active');
    }
  });

  if (!modalKeydownBound) {
    modalKeydownBound = true;
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const activeOverlay = document.getElementById('bms-map-modal-overlay');
        if (activeOverlay && activeOverlay.classList.contains('active')) {
          activeOverlay.classList.remove('active');
        }
      }
    });
  }

  // Bind theme toggle button
  const themeToggleBtn = overlay.querySelector('#bms-theme-toggle-btn');
  const modalContainer = overlay.querySelector('#bms-map-modal-card');
  themeToggleBtn.addEventListener('click', () => {
    toggleTheme(modalContainer);
  });

  // Bind manual reload button
  const reloadBtn = overlay.querySelector('#bms-reload-btn');
  reloadBtn.addEventListener('click', () => {
    console.log('[BMS Maps] Manual reload triggered. Clearing cache...');
    geocodeCache.clear();
    savePersistentGeocodeCache();
    const progressBadge = document.getElementById('bms-header-progress');
    if (progressBadge) {
      progressBadge.style.display = 'inline-block';
      progressBadge.textContent = 'Reloading theaters...';
    }
    clearCurrentMapAndSidebar();
    handleFabClick();
  });

  // Bind Locate Me button (Only prompts GPS on request, saves locally)
  const locateBtn = overlay.querySelector('#bms-locate-btn');
  locateBtn.addEventListener('click', () => {
    console.log('[BMS Maps] Locate Me clicked. Requesting coordinates...');
    fetchUserLocation(
      () => {
        if (chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ userCoords });
        }

        plotUserLocation();

        if (map && userCoords) {
          map.setView([userCoords.lat, userCoords.lon], 13);
        }

        // Re-render markers (with distances) and re-sort sidebar nearest-first
        if (currentResults.length > 0 && currentCity) {
          renderMap(getFilteredResults(currentResults), currentCity, false);
          renderSidebar(currentResults, currentCity);
        }
      },
      (errMsg) => {
        const progressBadge = document.getElementById('bms-header-progress');
        const countBadge = document.getElementById('bms-theater-count');
        if (progressBadge) {
          if (countBadge) countBadge.style.display = 'none';
          progressBadge.style.display = 'inline-block';
          progressBadge.textContent = `GPS: ${errMsg}`;
          setTimeout(() => {
            if (progressBadge.textContent.startsWith('GPS:')) {
              progressBadge.style.display = 'none';
              if (countBadge && currentResults.length > 0) {
                countBadge.style.display = 'inline-block';
              }
            }
          }, 3000);
        }
      }
    );
  });

  return overlay;
}

// Clears all map markers, filters, pending showcase timers, active port, and resets the sidebar state
function clearCurrentMapAndSidebar() {
  activeGeocodeRunId++;
  sidebarSearchQuery = '';
  filterStarredOnly = false;
  const searchEl = document.getElementById('bms-sidebar-search');
  if (searchEl) searchEl.value = '';
  const starredBtn = document.getElementById('bms-starred-filter-btn');
  if (starredBtn) starredBtn.classList.remove('active');

  if (currentGeocodePort) {
    try {
      currentGeocodePort.disconnect();
    } catch (e) {}
    currentGeocodePort = null;
  }

  if (pendingShowcaseRequests.size > 0) {
    for (const [reqId, entry] of pendingShowcaseRequests.entries()) {
      if (entry && entry.timer) clearTimeout(entry.timer);
      if (entry && typeof entry.resolve === 'function') entry.resolve(null);
      pendingShowcaseRequests.delete(reqId);
    }
  }

  activeMarkers.forEach(marker => {
    if (map) {
      try {
        map.removeLayer(marker);
      } catch (e) {}
    }
  });
  activeMarkers.clear();

  currentResults = [];
  renderSidebar([], currentCity);
}

// Default center coordinates by city before markers finish geocoding
const CITY_DEFAULT_COORDS = {
  'bengaluru': [12.9716, 77.5946],
  'bangalore': [12.9716, 77.5946],
  'lucknow': [26.8467, 80.9462],
  'mumbai': [19.0760, 72.8777],
  'navi mumbai': [19.0330, 73.0297],
  'delhi': [28.6139, 77.2090],
  'delhi ncr': [28.6139, 77.2090],
  'new delhi': [28.6139, 77.2090],
  'noida': [28.5355, 77.3910],
  'greater noida': [28.4744, 77.5040],
  'gurugram': [28.4595, 77.0266],
  'gurgaon': [28.4595, 77.0266],
  'hyderabad': [17.3850, 78.4867],
  'chennai': [13.0827, 80.2707],
  'pune': [18.5204, 73.8567],
  'kolkata': [22.5726, 88.3639],
  'ahmedabad': [23.0225, 72.5714],
  'jaipur': [26.9124, 75.7873],
  'chandigarh': [30.7333, 76.7794],
  'kochi': [9.9312, 76.2673],
  'indore': [22.7196, 75.8577],
  'surat': [21.1702, 72.8311],
  'nagpur': [21.1458, 79.0882],
  'bhopal': [23.2599, 77.4126]
};

// Creates a keyless OpenStreetMap tile layer with automatic Esri fallback on errors
function createResilientTileLayer(mapInstance) {
  const providers = [
    {
      name: 'OpenStreetMap',
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      options: {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 19,
        referrerPolicy: 'strict-origin-when-cross-origin'
      }
    },
    {
      name: 'Esri World Street Map',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      options: {
        attribution: 'Tiles &copy; Esri &mdash; Source: Esri, TomTom, FAO, NOAA, USGS',
        maxZoom: 19
      }
    }
  ];

  let activeIdx = 0;
  let errorCount = 0;

  function attachProvider(idx) {
    const provider = providers[idx];
    const layer = L.tileLayer(provider.url, provider.options).addTo(mapInstance);
    layer.on('tileerror', () => {
      errorCount++;
      if (errorCount >= 4 && activeIdx === 0) {
        activeIdx = 1;
        console.warn(`[BMS Maps] ${provider.name} tiles failed to load. Switching to ${providers[1].name} fallback...`);
        try {
          mapInstance.removeLayer(layer);
        } catch (e) {}
        tileLayerInstance = attachProvider(1);
      }
    });
    return layer;
  }

  return attachProvider(0);
}

// Initializes Leaflet map instance (and updates center if already created with no markers)
function initMap(city) {
  const defaultCenter = CITY_DEFAULT_COORDS[(city || '').toLowerCase().trim()] || [12.9716, 77.5946];

  if (map) {
    if (activeMarkers.size === 0) {
      map.setView(defaultCenter, 12);
    }
    setTimeout(() => {
      if (map) map.invalidateSize();
    }, 100);
    return;
  }

  // Force Leaflet default PNG resolution bypass (avoids CSP 404 warnings)
  if (L.Icon.Default) {
    delete L.Icon.Default.prototype._getIconUrl;
    L.Icon.Default.mergeOptions({
      iconRetinaUrl: null,
      iconUrl: null,
      shadowUrl: null
    });
  }

  // Initialize Map centered on detected city
  map = L.map('bms-map-container').setView(defaultCenter, 12);

  // Use keyless OSM tile layer (+ automatic Esri fallback); dark theme uses CSS tile-pane filter
  tileLayerInstance = createResilientTileLayer(map);

  // Plot User Location Marker (if loaded)
  plotUserLocation();

  // Force map layout redraw
  setTimeout(() => {
    map.invalidateSize();
  }, 100);
}

// Plots user's GPS marker pin on map (replacing any previous user pin)
function plotUserLocation() {
  if (!map || !userCoords) return;

  if (userLocationMarker) {
    try {
      map.removeLayer(userLocationMarker);
    } catch (e) {}
    userLocationMarker = null;
  }

  // Custom user location SVG dot
  const userLocationIcon = L.divIcon({
    html: `
      <div style="position: relative; width: 18px; height: 18px;">
        <div style="position: absolute; top: 3px; left: 3px; width: 12px; height: 12px; border-radius: 50%; background: #007bff; border: 2px solid #ffffff; box-shadow: 0 0 8px rgba(0,123,255,0.8);"></div>
      </div>
    `,
    className: 'bms-user-location-pin',
    iconSize: [18, 18],
    iconAnchor: [9, 9]
  });

  userLocationMarker = L.marker([userCoords.lat, userCoords.lon], { icon: userLocationIcon }).addTo(map);
  userLocationMarker.bindPopup(`
    <div style="font-family: inherit; font-size: 13px; font-weight: 700; color: #007bff; text-align: center; margin: 2px 0;">
      Your Location
    </div>
  `);
}

// Re-renders all theater markers on the map (e.g., when userCoords updates or reopening modal)
function renderMap(results, city, shouldFitBounds = true) {
  initMap(city);

  activeMarkers.forEach(marker => {
    if (map) {
      try {
        map.removeLayer(marker);
      } catch (e) {}
    }
  });
  activeMarkers.clear();

  (results || []).forEach(r => {
    if (r.success) {
      plotSingleMarker(r, city);
    }
  });

  if (userCoords) {
    plotUserLocation();
  }

  if (shouldFitBounds) {
    fitMapBounds();
  }
}

// Returns results matching active sidebar search and starred filter
function getFilteredResults(results = currentResults) {
  const q = (sidebarSearchQuery || '').trim().toLowerCase();
  return (results || []).filter(r => {
    if (!r || !r.name) return false;
    if (filterStarredOnly && !starredTheaters.has(r.name.toLowerCase().trim())) {
      return false;
    }
    if (q) {
      const nameMatch = r.name.toLowerCase().includes(q);
      const addrMatch = (r.displayName || '').toLowerCase().includes(q);
      if (!nameMatch && !addrMatch) return false;
    }
    return true;
  });
}

// Re-renders sidebar list and active map pins to match current filter state
function applySidebarFilter() {
  const starredBtn = document.getElementById('bms-starred-filter-btn');
  if (starredBtn) {
    starredBtn.classList.toggle('active', filterStarredOnly);
  }
  const city = currentCity || scrapeCity();
  renderSidebar(currentResults, city);
  if (map) {
    renderMap(getFilteredResults(currentResults), city, false);
  }
}

// Plot a single theater marker pin dynamically in real-time
function plotSingleMarker(r, city) {
  if (!map || !r || !r.success || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) return;
  if ((sidebarSearchQuery || filterStarredOnly) && getFilteredResults([r]).length === 0) return;

  const cacheKey = r.name.toLowerCase().trim();
  if (activeMarkers.has(cacheKey)) return; // Already plotted

  // Custom theater marker SVG pin (amber for approximate area fallback, red for exact pin)
  const pinColor = r.approximate ? '#F59E0B' : '#F84464';
  const customIcon = L.divIcon({
    html: `
      <svg width="32" height="42" viewBox="0 0 30 42" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M15 0C6.71573 0 0 6.71573 0 15C0 26.25 15 42 15 42C15 42 30 26.25 30 15C30 6.71573 23.2843 0 15 0ZM15 20.625C11.8934 20.625 9.375 18.1066 9.375 15C9.375 11.8934 11.8934 9.375 15 9.375C18.1066 9.375 20.625 11.8934 20.625 15C20.625 18.1066 18.1066 20.625 15 20.625Z" fill="${pinColor}" stroke="#ffffff" stroke-width="1.5"/>
      </svg>
    `,
    className: r.approximate ? 'bms-custom-map-pin approx' : 'bms-custom-map-pin',
    iconSize: [32, 42],
    iconAnchor: [16, 42],
    popupAnchor: [0, -42]
  });

  // Separate overlapping/co-located markers slightly so every mapped theater stays visible & clickable
  let plotLat = r.lat;
  let plotLon = r.lon;
  let overlapCount = 0;

  activeMarkers.forEach(existingMarker => {
    const pos = existingMarker.getLatLng();
    const existingRawLat = existingMarker.options.rawLat ?? pos.lat;
    const existingRawLon = existingMarker.options.rawLon ?? pos.lng;
    if (Math.abs(existingRawLat - r.lat) < 0.00025 && Math.abs(existingRawLon - r.lon) < 0.00025) {
      overlapCount++;
    }
  });

  if (overlapCount > 0) {
    const angle = overlapCount * (Math.PI / 3);
    const radius = 0.00045 * Math.ceil(overlapCount / 6);
    plotLat = r.lat + radius * Math.sin(angle);
    plotLon = r.lon + radius * Math.cos(angle);
  }

  const marker = L.marker([plotLat, plotLon], { icon: customIcon }).addTo(map);
  marker.options.rawLat = r.lat;
  marker.options.rawLon = r.lon;
  marker.options.displayName = r.displayName || 'Location found';
  marker.options.approximate = Boolean(r.approximate);

  marker.bindPopup(buildMarkerPopupHtml(r.name, r.lat, r.lon, city, marker.options.displayName, marker.options.approximate));

  // Highlight matching sidebar item when clicking pin
  marker.on('click', () => {
    const items = document.querySelectorAll('.bms-sidebar-item');
    items.forEach(el => {
      const attr = (el.getAttribute('data-theater') || '').toLowerCase().trim();
      if (attr === cacheKey) {
        el.classList.add('selected');
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else {
        el.classList.remove('selected');
      }
    });
  });

  // Bind click inside leaflet popup when opened
  marker.on('popupopen', () => {
    bindPopupStarHandler(marker, r.name);
  });

  activeMarkers.set(cacheKey, marker);
}

// Adjusts the map view to bound all active markers on the canvas
function fitMapBounds() {
  if (!map) return;
  const markerList = Array.from(activeMarkers.values());
  if (markerList.length > 1) {
    const group = L.featureGroup(markerList);
    map.fitBounds(group.getBounds().pad(0.25));
  } else if (markerList.length === 1) {
    map.setView(markerList[0].getLatLng(), 14);
  }
}

// Handles clicking on a theater list item in the right sidebar
function handleSidebarItemClick(theaterName, itemElement, lat, lon) {
  // Reset all list selections
  document.querySelectorAll('.bms-sidebar-item').forEach(el => {
    el.classList.remove('selected');
  });

  // Highlight current item
  itemElement.classList.add('selected');

  const marker = activeMarkers.get(theaterName.toLowerCase().trim());
  if (map && marker) {
    map.setView(marker.getLatLng(), 14, { animate: true });
    marker.openPopup();
  } else if (map && lat && lon) {
    map.setView([lat, lon], 14, { animate: true });
  }
}

// Renders the list of theaters in the scrollable sidebar panel
function renderSidebar(results, city) {
  const sidebarList = document.getElementById('bms-sidebar-list');
  if (!sidebarList) return;

  sidebarList.innerHTML = '';

  // Update grayed out list count header
  const sidebarCount = document.getElementById('bms-sidebar-count');
  const progressBadge = document.getElementById('bms-header-progress');
  const progressText = progressBadge ? (progressBadge.textContent || '') : '';
  const isLoading = progressBadge && progressBadge.style.display !== 'none' &&
    (progressText.startsWith('Loading') || progressText.startsWith('Syncing') || progressText.startsWith('Reloading'));

  const hasActiveFilter = Boolean((sidebarSearchQuery || '').trim() || filterStarredOnly);
  const filteredResults = hasActiveFilter ? getFilteredResults(results) : (results || []);

  if (sidebarCount) {
    sidebarCount.style.color = currentTheme === 'light' ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.4)';
    const approxCount = results.filter(r => r.success && r.approximate).length;
    const mappedCount = results.filter(r => r.success).length;
    if (isLoading) {
      sidebarCount.textContent = `(loading...)`;
    } else if (hasActiveFilter) {
      sidebarCount.textContent = `(${filteredResults.length}/${results.length})`;
    } else if (results.some(r => !r.success)) {
      sidebarCount.textContent = `(${mappedCount}/${results.length} mapped)`;
    } else if (approxCount > 0) {
      sidebarCount.textContent = `(${results.length}, ${approxCount} approx)`;
    } else {
      sidebarCount.textContent = `(${results.length})`;
    }
  }

  // Handle empty state (loading, no theaters, or no filter matches)
  if (filteredResults.length === 0) {
    const li = document.createElement('li');
    li.className = 'bms-sidebar-item empty';
    li.style.display = 'flex';
    li.style.justifyContent = 'center';
    li.style.alignItems = 'center';
    li.style.padding = '30px 15px';
    li.style.color = currentTheme === 'light' ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.4)';
    li.style.fontStyle = 'italic';
    li.style.cursor = 'default';
    li.style.pointerEvents = 'none';
    if (isLoading && results.length === 0) {
      li.textContent = 'Loading theaters...';
    } else if (hasActiveFilter && results.length > 0) {
      li.textContent = 'No matching theaters';
    } else {
      li.textContent = 'No theaters found';
    }
    sidebarList.appendChild(li);
    return;
  }

  // Sort filtered results based on GPS availability: distance sorting (if enabled) vs alphabetical sorting
  const sortedResults = [...filteredResults].sort((a, b) => {
    if (userCoords) {
      if (a.success && b.success) {
        const distA = getHaversineDistance(userCoords.lat, userCoords.lon, a.lat, a.lon);
        const distB = getHaversineDistance(userCoords.lat, userCoords.lon, b.lat, b.lon);
        return distA - distB;
      }
      if (a.success && !b.success) return -1;
      if (!a.success && b.success) return 1;
      return a.name.localeCompare(b.name);
    } else {
      return a.name.localeCompare(b.name);
    }
  });

  sortedResults.forEach(r => {
    const li = document.createElement('li');
    li.className = 'bms-sidebar-item';
    li.setAttribute('data-theater', r.name);

    const statusClass = r.success ? (r.approximate ? 'approx' : 'success') : 'fail';
    const distanceText = r.success && userCoords ? getFormattedDistance(r.lat, r.lon) : '';

    // Check favorite status inside extension storage (Main page heart is untouched)
    const isStarred = starredTheaters.has(r.name.toLowerCase().trim());
    const starFill = isStarred ? '#ff9800' : 'none';

    li.innerHTML = `
      <div class="bms-item-status ${statusClass}"></div>
      <div class="bms-item-details">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;">
          <h5 class="bms-item-name" style="display: flex; align-items: center; gap: 6px; margin: 0;">
            ${escapeHtml(r.name)}
            <span class="bms-sidebar-star" data-theater="${escapeHtml(r.name)}" style="cursor: pointer; display: inline-flex; align-items: center;" title="Favorite this theater">
              <svg class="bms-star-svg" viewBox="0 0 24 24" fill="${starFill}" style="width: 15px; height: 15px; stroke: #ff9800; stroke-width: 2px; transition: all 0.2s;"><path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>
            </span>
          </h5>
          ${distanceText ? `
            <span class="bms-item-distance" title="Distance from your location">
              <svg viewBox="0 0 24 24"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
              ${distanceText}
            </span>
          ` : ''}
        </div>
        <p class="bms-item-address">
          ${r.success ? escapeHtml(r.displayName) : 'Location unavailable'}
          ${r.approximate ? '<span class="bms-approx-tag">Approx area</span>' : ''}
        </p>
      </div>
    `;

    // Only allow clicking geocoded theaters
    if (r.success) {
      li.addEventListener('click', () => {
        handleSidebarItemClick(r.name, li, r.lat, r.lon);
      });
    } else {
      li.style.cursor = 'default';
      li.style.opacity = '0.6';
    }

    // Bind favorite star toggler (clicks native BMS button in background)
    const starIcon = li.querySelector('.bms-sidebar-star');
    if (starIcon) {
      starIcon.addEventListener('click', (e) => {
        e.stopPropagation(); // Prevent panning map
        e.preventDefault();
        
        toggleStarredState(r.name);
      });
    }

    sidebarList.appendChild(li);
  });
}

// Automatically resolves theater locations: Cache/JSON -> BMS Showcase API -> Background Geocoder (Photon/Nominatim/Area)
async function triggerGeocoding(theaters, city) {
  const runId = ++activeGeocodeRunId;
  const progressBadge = document.getElementById('bms-header-progress');
  const countBadge = document.getElementById('bms-theater-count');

  if (countBadge) countBadge.style.display = 'none'; // Hide count while loading

  if (progressBadge) {
    progressBadge.style.display = 'inline-block';
    progressBadge.textContent = `Loading (0/${theaters.length}) Theatres...`;
  }

  // Ensure activeMarkers matches current page theaters cleanly before plotting
  activeMarkers.forEach(marker => {
    if (map) {
      try {
        map.removeLayer(marker);
      } catch (e) {}
    }
  });
  activeMarkers.clear();

  // Ask MAIN-world bridge to replay captured XHR/JSON venues and wait briefly if any theater lacks venueCode
  scrapeVenueCodesFromDom(theaters);
  if (theaters.some(t => !venueMetadataMap.get(t.toLowerCase().trim())?.venueCode)) {
    try {
      window.postMessage({ source: 'bms-maps-content', type: 'rescan' }, window.location.origin);
    } catch (e) {}
    await new Promise(resolve => setTimeout(resolve, 80));
    if (runId !== activeGeocodeRunId) return;
    scrapeVenueCodesFromDom(theaters);
  }

  const results = [];
  const showcaseQueue = [];
  const geocodeQueue = [];
  const addressHints = {};

  const upsertResult = (entry) => {
    const key = entry.name.toLowerCase().trim();
    const idx = currentResults.findIndex(r => r.name.toLowerCase().trim() === key);
    if (idx !== -1) {
      currentResults[idx] = entry;
    } else {
      currentResults.push(entry);
    }
  };

  // 1. Separate instant BMS JSON / exact cache hits from BMS Showcase lookups and geocoder fallbacks
  theaters.forEach(name => {
    const normName = name.toLowerCase().trim();
    const cacheKey = `${normName}|${city.toLowerCase().trim()}`;
    const cached = geocodeCache.get(cacheKey);
    const meta = venueMetadataMap.get(normName);

    if (meta && typeof meta.lat === 'number' && typeof meta.lon === 'number') {
      const directResult = {
        name,
        lat: meta.lat,
        lon: meta.lon,
        displayName: meta.address || (cached && cached.displayName) || `${city}, India`,
        success: true,
        approximate: false,
        fromBms: true
      };
      geocodeCache.set(cacheKey, directResult);
      savePersistentGeocodeCache();
      results.push(directResult);
      plotSingleMarker(directResult, city);
    } else if (cached && cached.success && !cached.approximate && (cached.fromBms || !(meta && meta.venueCode))) {
      results.push(cached);
      plotSingleMarker(cached, city);
    } else if (meta && meta.venueCode) {
      showcaseQueue.push({ name, venueCode: meta.venueCode });
    } else {
      if (meta && meta.address) {
        addressHints[name] = meta.address;
      }
      geocodeQueue.push(name);
    }
  });
  console.log(`[BMS Maps] Venue plan -> instant: ${results.length}, BMS Showcase API: ${showcaseQueue.length}, geocode fallback: ${geocodeQueue.length}`);

  // Render initial set of cached / instant markers
  currentResults = [...results];
  renderSidebar(currentResults, city);
  fitMapBounds();

  const finishGeocoding = () => {
    if (runId !== activeGeocodeRunId) return;
    if (progressBadge) progressBadge.style.display = 'none';
    if (countBadge) {
      countBadge.style.display = 'inline-block';
      countBadge.textContent = `${currentResults.length} Theaters`;
    }
    renderSidebar(currentResults, city);
    fitMapBounds();
  };

  if (showcaseQueue.length === 0 && geocodeQueue.length === 0) {
    console.log('[BMS Maps] All theater locations loaded from cache.');
    finishGeocoding();
    return;
  }

  // 2. Automatically query BookMyShow's same-origin Cinema Showcase endpoint for captured venueCodes
  if (showcaseQueue.length > 0) {
    console.log(`[BMS Maps] Fetching exact BMS Showcase coordinates for ${showcaseQueue.length} venues...`);
    for (let i = 0; i < showcaseQueue.length; i++) {
      if (runId !== activeGeocodeRunId) return;
      const { name, venueCode } = showcaseQueue[i];
      if (progressBadge) {
        const shortName = name.split(',')[0].trim();
        progressBadge.textContent = `Loading (${currentResults.length + 1}/${theaters.length}): ${shortName}`;
      }

      const showcaseVenue = await fetchBmsShowcaseVenue(venueCode);
      if (runId !== activeGeocodeRunId) return;

      if (showcaseVenue && typeof showcaseVenue.lat === 'number' && typeof showcaseVenue.lon === 'number') {
        const normName = name.toLowerCase().trim();
        const prevMeta = venueMetadataMap.get(normName) || {};
        venueMetadataMap.set(normName, {
          ...prevMeta,
          venueCode,
          lat: showcaseVenue.lat,
          lon: showcaseVenue.lon,
          ...(showcaseVenue.address ? { address: showcaseVenue.address } : {})
        });

        const exactRes = {
          name,
          lat: showcaseVenue.lat,
          lon: showcaseVenue.lon,
          displayName: showcaseVenue.address || `${city}, India`,
          success: true,
          approximate: false,
          fromBms: true
        };
        const cacheKey = `${normName}|${city.toLowerCase().trim()}`;
        geocodeCache.set(cacheKey, exactRes);
        savePersistentGeocodeCache();
        upsertResult(exactRes);
        plotSingleMarker(exactRes, city);
        fitMapBounds();
        renderSidebar(currentResults, city);
      } else {
        if (showcaseVenue && showcaseVenue.address) {
          addressHints[name] = showcaseVenue.address;
        }
        geocodeQueue.push(name);
      }

      if (i < showcaseQueue.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 120));
      }
    }
  }

  if (runId !== activeGeocodeRunId) return;
  if (geocodeQueue.length === 0) {
    console.log('[BMS Maps] All remaining theater locations loaded from BMS Showcase API.');
    finishGeocoding();
    return;
  }

  // 3. Fallback background geocoder queue (Photon -> Nominatim -> Approximate Area)
  const baseDoneCount = currentResults.length;
  console.log(`[BMS Maps] Background geocoder check: ${baseDoneCount} ready, ${geocodeQueue.length} requested.`);

  let fallbackNeeded = false;
  try {
    if (currentGeocodePort) {
      try {
        currentGeocodePort.disconnect();
      } catch (e) {}
    }

    currentGeocodePort = chrome.runtime.connect({ name: 'geocoderPort' });

    currentGeocodePort.postMessage({
      action: 'geocodeTheaters',
      theaters: geocodeQueue,
      city: city,
      addressHints: addressHints
    });

    currentGeocodePort.onMessage.addListener((msg) => {
      if (runId !== activeGeocodeRunId) return;

      if (msg.action === 'progress') {
        if (progressBadge) {
          const shortName = msg.theater ? msg.theater.split(',')[0].trim() : '';
          const totalDone = Math.min(theaters.length, baseDoneCount + msg.current);
          progressBadge.textContent = msg.status === 'fetching' && shortName
            ? `Loading (${totalDone}/${theaters.length}): ${shortName}`
            : `Loading (${totalDone}/${theaters.length}) Theatres...`;
        }

        if (msg.status === 'done' && msg.result) {
          const cacheKey = `${msg.theater.toLowerCase().trim()}|${city.toLowerCase().trim()}`;
          geocodeCache.set(cacheKey, msg.result);
          if (msg.result.success && !msg.result.approximate) {
            savePersistentGeocodeCache();
          }

          upsertResult(msg.result);

          if (msg.result.success) {
            plotSingleMarker(msg.result, city);
            fitMapBounds();
          }

          renderSidebar(currentResults, city);
        }
      } else if (msg.action === 'complete') {
        console.log('[BMS Maps] Real-time geocoding completed.');
        finishGeocoding();
      }
    });

    currentGeocodePort.onDisconnect.addListener(() => {
      currentGeocodePort = null;
      if (runId !== activeGeocodeRunId) return;
      console.log('[BMS Maps] Geocoder port disconnected (Service worker went idle).');

      const cacheKeys = currentResults.map(r => `${r.name.toLowerCase().trim()}|${city.toLowerCase().trim()}`);
      const stillMissing = geocodeQueue.filter(name => {
        const key = `${name.toLowerCase().trim()}|${city.toLowerCase().trim()}`;
        const cached = geocodeCache.get(key);
        return (!cached || !cached.success) && !cacheKeys.includes(key);
      });

      if (stillMissing.length > 0) {
        console.log('[BMS Maps] Port disconnected, running direct message fallback for remaining:', stillMissing);
        fallbackGeocode(stillMissing, city, runId, theaters.length);
      }
    });
  } catch (err) {
    console.error('[BMS Maps] Port connection failed, falling back to direct messaging:', err);
    fallbackNeeded = true;
  }

  if (fallbackNeeded) {
    fallbackGeocode(geocodeQueue, city, runId, theaters.length);
  }
}

// Fallback direct messaging geocoder
async function fallbackGeocode(missingTheaters, city, runId = activeGeocodeRunId, totalExpected = missingTheaters.length) {
  const progressBadge = document.getElementById('bms-header-progress');
  const countBadge = document.getElementById('bms-theater-count');

  for (let idx = 0; idx < missingTheaters.length; idx++) {
    if (runId !== activeGeocodeRunId) return;
    const theater = missingTheaters[idx];
    if (idx > 0) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (runId !== activeGeocodeRunId) return;

    if (progressBadge) {
      const shortName = theater.split(',')[0].trim();
      progressBadge.textContent = `Loading (${Math.min(totalExpected, currentResults.length + 1)}/${totalExpected}): ${shortName}`;
    }

    const meta = venueMetadataMap.get(theater.toLowerCase().trim());

    const result = await new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({
          action: 'geocodeSingleTheater',
          theater: theater,
          city: city,
          addressHint: (meta && meta.address) || ''
        }, resolve);
      } catch (e) {
        resolve(null);
      }
    });

    if (runId !== activeGeocodeRunId) return;

    const res = result || { name: theater, success: false };
    const cacheKey = `${theater.toLowerCase().trim()}|${city.toLowerCase().trim()}`;
    geocodeCache.set(cacheKey, res);
    if (res.success && !res.approximate) {
      savePersistentGeocodeCache();
    }

    const existingIdx = currentResults.findIndex(r => r.name.toLowerCase().trim() === theater.toLowerCase().trim());
    if (existingIdx !== -1) {
      currentResults[existingIdx] = res;
    } else {
      currentResults.push(res);
    }

    if (res.success) {
      plotSingleMarker(res, city);
      fitMapBounds();
    }

    renderSidebar(currentResults, city);
  }

  if (runId !== activeGeocodeRunId) return;
  if (progressBadge) progressBadge.style.display = 'none';
  if (countBadge) {
    countBadge.style.display = 'inline-block';
    countBadge.textContent = `${currentResults.length} Theaters`;
  }
  console.log('[BMS Maps] Fallback geocoding completed.');
}

// Handles FAB button click
function handleFabClick() {
  const overlay = injectModal();
  overlay.classList.add('active');

  const cityBadge = overlay.querySelector('#bms-city-badge');
  const theaterCountBadge = overlay.querySelector('#bms-theater-count');

  const theaters = scrapeTheaters();
  theaterCountBadge.textContent = `${theaters.length} Theaters`;

  // Ask MAIN-world bridge to rescan hydration globals in case they populated late
  try {
    window.postMessage({ source: 'bms-maps-content', type: 'rescan' }, window.location.origin);
  } catch (e) {}

  const city = scrapeCity();
  cityBadge.textContent = city;
  currentCity = city;

  // Initialize map immediately centered on defaults
  initMap(city);

  // Scrape dates from BookMyShow and render selector dropdown
  const dates = scrapeDates();
  const dateLabel = overlay.querySelector('#bms-date-label');
  const dateSelect = overlay.querySelector('#bms-date-select');

  if (dates.length > 0) {
    dateLabel.style.display = 'inline-block';
    dateSelect.style.display = 'inline-block';
    dateSelect.innerHTML = '';
    
    dates.forEach((d, idx) => {
      const opt = document.createElement('option');
      opt.value = idx;
      opt.textContent = d.text;
      opt.selected = d.active;
      dateSelect.appendChild(opt);
    });

    // Clone node to clear old event listeners
    const newDateSelect = dateSelect.cloneNode(true);
    dateSelect.parentNode.replaceChild(newDateSelect, dateSelect);
    
    // Explicitly restore the active selected index/value on the cloned select element
    const activeIdx = dates.findIndex(d => d.active);
    if (activeIdx !== -1) {
      newDateSelect.value = activeIdx;
    }
    
    newDateSelect.addEventListener('change', (e) => {
      const selectedIdx = parseInt(e.target.value);
      const selectedDate = dates[selectedIdx];
      if (!selectedDate) return;

      const targetDateObj = selectedDate.dateObj;
      const yyyy = targetDateObj.getFullYear();
      const mm = String(targetDateObj.getMonth() + 1).padStart(2, '0');
      const dd = String(targetDateObj.getDate()).padStart(2, '0');
      const targetDateStr = `${yyyy}${mm}${dd}`;

      console.log(`[BMS Maps] Selected date: ${selectedDate.text} (${targetDateStr})`);

      // 1. Construct the target URL pathname directly (replacing or appending target date segment)
      const pathMatch = window.location.pathname.match(/\/(\d{8})(?:\?|#|$|\/)/);
      let newPathname = window.location.pathname;
      if (pathMatch) {
        newPathname = newPathname.replace(/\/\d{8}/, `/${targetDateStr}`);
      } else {
        // Append target date to the end of pathname (e.g. /buytickets/movie/id/ -> /buytickets/movie/id/20260621)
        if (newPathname.endsWith('/')) {
          newPathname += targetDateStr;
        } else {
          newPathname += '/' + targetDateStr;
        }
      }
      if (!newPathname.startsWith('/') || newPathname.startsWith('//')) {
        return;
      }
      const targetUrl = window.location.origin + newPathname + window.location.search + window.location.hash;

      // 2. Intercept the native element's href if it's an anchor tag.
      // Always overwrite it with targetUrl to ensure navigation stays on the correct movie/cinema page layout!
      if (selectedDate.element) {
        const linkEl = selectedDate.element.closest('a') || (selectedDate.element.tagName && selectedDate.element.tagName.toLowerCase() === 'a' ? selectedDate.element : null);
        if (linkEl) {
          console.log(`[BMS Maps] Updating native anchor href from "${linkEl.getAttribute('href') || ''}" to "${targetUrl}"`);
          linkEl.setAttribute('href', targetUrl);
        }

        console.log('[BMS Maps] Triggering native element click...');
        try {
          selectedDate.element.click();
        } catch (err) {
          console.error('[BMS Maps] Native click failed:', err);
        }
      }

      // 3. Wait 400ms. If pathname hasn't updated to the expected target path, perform hard navigation fallback to targetUrl.
      setTimeout(() => {
        const currentPathname = window.location.pathname;
        const normCurrent = currentPathname.replace(/\/$/, '');
        const normTarget = newPathname.replace(/\/$/, '');
        if (normCurrent !== normTarget) {
          console.log(`[BMS Maps] SPA navigation loaded incorrect path "${currentPathname}" (expected "${newPathname}"). Forcing reload to ${targetUrl}`);
          window.location.href = targetUrl;
        }
      }, 400);
    });
  } else {
    dateLabel.style.display = 'none';
    dateSelect.style.display = 'none';
  }

  // Inject star icons on the main page for all theaters
  injectStarsOnMainPage();

  if (theaters.length === 0) {
    if (theaterCountBadge) theaterCountBadge.style.display = 'none';
    const progressBadge = document.getElementById('bms-header-progress');
    if (progressBadge) {
      progressBadge.style.display = 'inline-block';
      progressBadge.textContent = 'No theaters found on page';
    }
    renderSidebar([], city);
    return;
  }

  if (userCoords) {
    plotUserLocation();
  }

  // Initiate real-time geocoding flow (renders cached items immediately and streams missing ones)
  triggerGeocoding(theaters, city);
}

// Injects the FAB on target BookMyShow ticket booking page
function injectFab() {
  if (document.getElementById('bms-map-fab-btn')) return;

  console.log('[BMS Maps] Injecting Floating Action Button (FAB) into page body...');
  const fab = document.createElement('button');
  fab.id = 'bms-map-fab-btn';
  fab.className = 'bms-map-fab';
  fab.innerHTML = `
    <svg class="bms-map-fab-icon" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/>
    </svg>
    View on Map
  `;
  document.body.appendChild(fab);

  fab.addEventListener('click', handleFabClick);
}

// Watch URL changes for Single Page Application navigation compatibility
console.log('[BMS Maps] Content script loaded successfully. Monitoring page...');

let isInitialized = false;
let injectTimeout = null;

function checkUrlAndInit() {
  const isBookingPage = window.location.pathname.includes('/buytickets');
  
  if (isBookingPage) {
    if (!isInitialized) {
      console.log('[BMS Maps] Booking page detected. Initializing extension UI...');
      isInitialized = true;
      injectFab();
      
      // Load favorites and inject stars initially
      loadExtensionData();
      
      // Watch the DOM for changes to ensure the FAB and page stars persist with a debounce
      if (domObserver) {
        domObserver.disconnect();
      }
      domObserver = new MutationObserver(() => {
        if (injectTimeout) {
          clearTimeout(injectTimeout);
        }
        injectTimeout = setTimeout(() => {
          if (window.location.pathname.includes('/buytickets')) {
            injectFab();
            injectStarsOnMainPage(); // PERSIST star injection on BookMyShow listings
          }
        }, 150);
      });
      domObserver.observe(document.body, { childList: true, subtree: true });
    }

    // Detect SPA client-side date/movie navigation changes (path change)
    if (window.location.pathname !== lastPathname) {
      console.log(`[BMS Maps] Date path changed: ${lastPathname} -> ${window.location.pathname}`);
      lastPathname = window.location.pathname;

      // Reset stars and page-specific venue metadata on date/page change
      starredTheaters.clear();
      venueMetadataMap.clear();

      // Auto-reload the map if it's currently open
      const overlay = document.getElementById('bms-map-modal-overlay');
      if (overlay && overlay.classList.contains('active')) {
        console.log('[BMS Maps] Date changed. Preparing reload...');
        // Show loading progress banner BEFORE clearing so sidebar renders "Loading theaters..."
        const progressBadge = document.getElementById('bms-header-progress');
        if (progressBadge) {
          progressBadge.style.display = 'inline-block';
          progressBadge.textContent = 'Syncing new showtimes...';
        }
        clearCurrentMapAndSidebar();

        // Wait 1000ms for BookMyShow page DOM to finish rendering the new set of theater rows!
        setTimeout(() => {
          console.log('[BMS Maps] Reloading theaters list after date transition delay...');
          handleFabClick();
        }, 1000);
      } else {
        // Clear stale cached markers/results from previous path while modal is closed
        clearCurrentMapAndSidebar();
        // Remove old injected stars and re-inject after a delay
        document.querySelectorAll('.bms-main-page-star').forEach(el => el.remove());
        setTimeout(() => {
          console.log('[BMS Maps] Re-injecting stars after date change delay...');
          injectStarsOnMainPage();
        }, 500);
      }
    }
  } else {
    // Clean up FAB, observer, timers, and active geocoding when navigating away
    if (injectTimeout) {
      clearTimeout(injectTimeout);
      injectTimeout = null;
    }
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    clearCurrentMapAndSidebar();
    const fab = document.getElementById('bms-map-fab-btn');
    if (fab) {
      console.log('[BMS Maps] Navigated away from booking page. Cleaning up UI...');
      fab.remove();
      isInitialized = false;
    }
  }
}

// Start watching on load
if (document.readyState === 'complete' || document.readyState === 'interactive') {
  checkUrlAndInit();
} else {
  document.addEventListener('DOMContentLoaded', checkUrlAndInit);
}

// Interval monitors SPA routing updates
setInterval(checkUrlAndInit, 1000);
