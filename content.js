/**
 * BookMyShow Theater Maps Locator - Content Script
 * Scrapes theater listings, injects the Map FAB, manages the modal overlay,
 * caches geocoding coordinates, handles theme switching, lists theaters in a sidebar,
 * calculates user-to-theater distances, and plots markers onto the map.
 */

// Global state variables
const CACHE_SCHEMA_VERSION = 4;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7-day TTL for exact persistent pin cache
const MAX_PERSISTENT_CACHE_ENTRIES = 300;
const INITIAL_PAGE_PATHNAME = window.location.pathname;
const geocodeCache = new Map();  // Cache for geocoded theaters: "theatername|city" -> result
const activeMarkers = new Map();  // Map to hold references to Leaflet markers: "theatername" -> L.marker
const venueMetadataMap = new Map(); // Page JSON & DOM metadata: "theatername" -> { venueCode?, address?, lat?, lon? }
const pendingShowcaseRequests = new Map(); // requestId -> resolve callback for MAIN-world BMS Showcase API
let nextShowcaseRequestId = 1;
let persistentSaveTimer = null;   // Debounces persistent storage writes during batch resolution
let userCoords = null;            // Stores session geolocation lat/lon (never persisted across browser restarts)
let locateMeExplicit = false;     // True after user explicitly triggers Locate Me in this tab
let geoPermissionBound = false;   // Ensures Permissions API change listener is registered once
let currentResults = [];          // Caches the results of the currently viewed list of theaters
let currentCity = '';             // Caches the current scraped city
let currentTheme = 'light';       // Current modal theme: 'dark' or 'light'
let tileLayerInstance = null;     // Leaflet tile layer reference
let map = null;                   // Leaflet map instance
let userLocationMarker = null;    // Reference to user GPS marker to avoid duplicates
let currentGeocodePort = null;    // Port communication with background service worker
let lastPathname = window.location.pathname; // Stores last path to detect route/date changes
let lastScrapedCity = '';         // Tracks last active city to detect SPA city switches
let modalKeydownBound = false;    // Ensures Escape listener is only registered once
let activeGeocodeRunId = 0;       // Cancellation token to abort stale port/fallback loops
let activeModalOpenId = 0;        // Cancellation token to abort stale async handleFabClick runs
let statusNoticeTimer = null;     // Auto-hide timer for header status/error notices
let statusNoticeExpiresAt = 0;    // Prevents async finishGeocoding from clearing active notices
let sidebarSearchQuery = '';      // Active sidebar search filter text
let cachedSsrKey = '';            // Memoizes parsed SSR <script> theater names for INITIAL_PAGE_PATHNAME
let cachedSsrTheaters = null;
let showcaseBlockedUntil = 0;     // Cooldown timestamp if BMS returns 403/429 on Showcase RPC
let lastIntervalCityCheckAt = 0;  // Throttles fallback city checks inside 1s SPA interval
let spaWatcherInterval = null;    // Interval timer monitoring SPA URL/city transitions

function isExtensionContextValid() {
  try {
    return typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.id);
  } catch (e) {
    return false;
  }
}

// Default city center coordinates (used for initial map centering & spatial validation)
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

function normalizeCityName(city) {
  const lower = String(city || '').toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  if (lower === 'bangalore') return 'bengaluru';
  if (lower === 'gurgaon') return 'gurugram';
  if (lower === 'delhi' || lower === 'new delhi' || lower === 'national capital region ncr' || lower === 'ncr' || lower === 'delhi ncr') return 'delhi ncr';
  return lower;
}

function getCityCenterCoords(city) {
  const raw = String(city || '').toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  const norm = normalizeCityName(city);
  return CITY_DEFAULT_COORDS[raw] || CITY_DEFAULT_COORDS[norm] || null;
}

function isCoordValidForCity(lat, lon, city, maxKm = 75) {
  const numLat = Number(lat);
  const numLon = Number(lon);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLon)) return false;
  if (numLat < 6 || numLat > 38 || numLon < 68 || numLon > 98) return false;
  const center = getCityCenterCoords(city);
  if (!center) return true;
  return getHaversineDistance(center[0], center[1], numLat, numLon) <= maxKm;
}

function doesVenueSlugConflictWithCity(venueSlug, targetCity) {
  if (!venueSlug || !targetCity) return false;
  const slugCenter = getCityCenterCoords(venueSlug);
  const cityCenter = getCityCenterCoords(targetCity);
  if (slugCenter && cityCenter) {
    return getHaversineDistance(slugCenter[0], slugCenter[1], cityCenter[0], cityCenter[1]) > 100;
  }
  return false;
}

function cityNameToBmsSlug(city) {
  const norm = normalizeCityName(city);
  if (!norm) return '';
  if (norm === 'delhi ncr') return 'delhi-ncr';
  return norm.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function resolveNearestKnownCity(lat, lon, maxKm = 55) {
  const numLat = Number(lat);
  const numLon = Number(lon);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLon)) return '';
  let bestKey = '';
  let bestDist = Infinity;
  for (const [cityKey, coords] of Object.entries(CITY_DEFAULT_COORDS)) {
    const dist = getHaversineDistance(numLat, numLon, coords[0], coords[1]);
    if (dist <= maxKm && dist < bestDist) {
      bestDist = dist;
      bestKey = cityKey;
    }
  }
  return bestKey ? formatCitySlug(normalizeCityName(bestKey).replace(/\s+/g, '-')) : '';
}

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

// Helper to flush bounded exact successful geocode entries (never temporary approximations)
function flushPersistentGeocodeCache() {
  if (persistentSaveTimer) {
    clearTimeout(persistentSaveTimer);
    persistentSaveTimer = null;
  }
  if (!isExtensionContextValid()) return;
  try {
    if (chrome.storage && chrome.storage.local) {
      const now = Date.now();
      const entries = [];
      for (const [key, val] of geocodeCache.entries()) {
        const keyCity = (key.split('|')[1] || '').trim();
        if (
          val && val.success && !val.approximate &&
          Number.isFinite(val.lat) && Number.isFinite(val.lon) &&
          isCoordValidForCity(val.lat, val.lon, keyCity, 75)
        ) {
          entries.push([key, { ...val, cachedAt: Number.isFinite(val.cachedAt) ? val.cachedAt : now }]);
        }
      }
      const capped = entries.slice(-MAX_PERSISTENT_CACHE_ENTRIES);
      const obj = {};
      for (const [key, val] of capped) {
        obj[key] = val;
      }
      chrome.storage.local.set({ persistentGeocodeCache: obj, cacheSchemaVersion: CACHE_SCHEMA_VERSION });
    }
  } catch (e) {}
}

// Debounces storage writes during batch resolution (pass immediate = true on reload/explicit clear)
function savePersistentGeocodeCache(immediate = false) {
  if (!isExtensionContextValid()) return;
  try {
    if (!chrome.storage || !chrome.storage.local) return;
  } catch (e) {
    return;
  }
  if (immediate) {
    flushPersistentGeocodeCache();
    return;
  }
  if (persistentSaveTimer) {
    clearTimeout(persistentSaveTimer);
  }
  persistentSaveTimer = setTimeout(() => {
    flushPersistentGeocodeCache();
  }, 600);
}

function clearUserLocation({ removeFromMap = true } = {}) {
  const hadCoords = Boolean(userCoords);
  userCoords = null;
  locateMeExplicit = false;
  if (removeFromMap && map && userLocationMarker) {
    try {
      map.removeLayer(userLocationMarker);
    } catch (e) {}
    userLocationMarker = null;
  }
  if (isExtensionContextValid()) {
    try {
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.remove('userCoords');
      }
    } catch (e) {}
  }
  return hadCoords;
}

function shouldShowUserLocationForCity(city = currentCity) {
  if (!userCoords || !Number.isFinite(userCoords.lat) || !Number.isFinite(userCoords.lon)) {
    return false;
  }
  if (locateMeExplicit) return true;
  const targetCity = city || scrapeCity();
  if (!targetCity) return false;
  const center = getCityCenterCoords(targetCity);
  if (center) {
    return getHaversineDistance(center[0], center[1], userCoords.lat, userCoords.lon) <= 100;
  }
  for (const r of currentResults) {
    if (r && r.success && Number.isFinite(r.lat) && Number.isFinite(r.lon)) {
      if (getHaversineDistance(r.lat, r.lon, userCoords.lat, userCoords.lon) <= 100) {
        return true;
      }
    }
  }
  return false;
}

function refreshLocationViews() {
  if (map) {
    plotUserLocation();
  }
  if (currentResults.length > 0 && currentCity) {
    if (map) {
      renderMap(getFilteredResults(currentResults), currentCity, false);
    }
    renderSidebar(currentResults, currentCity);
  }
}

async function syncGeolocationPermission({ silentFetchIfGranted = false } = {}) {
  try {
    if (!navigator || !navigator.permissions || typeof navigator.permissions.query !== 'function') {
      return;
    }
    const permStatus = await navigator.permissions.query({ name: 'geolocation' });
    if (!geoPermissionBound) {
      geoPermissionBound = true;
      permStatus.onchange = () => {
        if (!isExtensionContextValid()) return;
        if (permStatus.state === 'denied' || (permStatus.state !== 'granted' && !locateMeExplicit)) {
          if (clearUserLocation()) {
            refreshLocationViews();
          }
        }
      };
    }

    if (permStatus.state === 'denied' || (permStatus.state !== 'granted' && !locateMeExplicit)) {
      if (clearUserLocation()) {
        refreshLocationViews();
      }
      return;
    }

    if (permStatus.state === 'granted' && silentFetchIfGranted && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (!isExtensionContextValid()) return;
          userCoords = {
            lat: pos.coords.latitude,
            lon: pos.coords.longitude
          };
          console.log('[BMS Maps] Silently refreshed granted geolocation for session:', userCoords);
          refreshLocationViews();
        },
        (err) => {
          if (!isExtensionContextValid()) return;
          console.log('[BMS Maps] Silent geolocation refresh unavailable:', (err && err.message) || 'denied');
          if (err && err.code === 1) {
            clearUserLocation();
            refreshLocationViews();
          }
        },
        { enableHighAccuracy: false, timeout: 4000, maximumAge: 60000 }
      );
    }
  } catch (e) {}
}

// Load persistent extension configuration from storage on startup
function loadExtensionData() {
  if (!isExtensionContextValid()) return;
  try {
    if (chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(['userCoords', 'persistentGeocodeCache', 'cacheSchemaVersion'], (result) => {
        if (!isExtensionContextValid()) return;
        try {
          // Never persist old userCoords across browser restarts or when location permission is off
          if (result && result.userCoords) {
            chrome.storage.local.remove('userCoords');
          }

      if (result.persistentGeocodeCache) {
        const now = Date.now();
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
          if (!Number.isFinite(val.cachedAt) || (now - val.cachedAt > CACHE_TTL_MS)) {
            cacheDirty = true;
            continue;
          }
          const lowerDisplay = (val.displayName || '').toLowerCase();
          const lowerKey = key.toLowerCase();
          const keyParts = lowerKey.split('|');
          const keyName = keyParts[0] || '';
          const keyCity = keyParts[1] || '';

          const hasCityMismatchInKey = knownCityNames.some(c =>
            normalizeCityName(c) !== normalizeCityName(keyCity) &&
            new RegExp(`\\b${c}\\b`).test(keyName)
          );

          if (
            !isCoordValidForCity(val.lat, val.lon, keyCity, 75) ||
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
          savePersistentGeocodeCache(true);
        }
        console.log('[BMS Maps] Loaded persistent geocode cache of size:', geocodeCache.size);
      } else if (result.cacheSchemaVersion !== CACHE_SCHEMA_VERSION) {
        chrome.storage.local.set({ cacheSchemaVersion: CACHE_SCHEMA_VERSION });
      }
      
      // Clean up legacy starredTheaters key if present
          chrome.storage.local.remove('starredTheaters');

          // Silently refresh user location only if geolocation permission is currently granted
          syncGeolocationPermission({ silentFetchIfGranted: !userCoords });
      
          // Request bridge replay of any venues captured during document_start load
          try {
            window.postMessage({ source: 'bms-maps-content', type: 'rescan' }, window.location.origin);
          } catch (e) {}
        } catch (e) {}
      });
    } else {
      syncGeolocationPermission({ silentFetchIfGranted: !userCoords });
    }
  } catch (e) {
    syncGeolocationPermission({ silentFetchIfGranted: !userCoords });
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

  // 3. DOM location header selectors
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

  // 4. Inline JSON script state (only trusted on initial SSR route before SPA navigations)
  if (window.location.pathname === INITIAL_PAGE_PATHNAME) {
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
function isCandidateTheaterName(text, { requireKeyword = true } = {}) {
  if (!text || text.length < 5 || text.length > 80) return false;
  if (!/[a-zA-Z]{2,}/.test(text)) return false;
  
  // Exclude showtimes (like 09:50 AM or 10:30 PM)
  if (/\b\d{1,2}:\d{2}\s*(AM|PM)\b/i.test(text)) return false;
  
  // Exclude distance (like 3.8 km or 4.1 km)
  if (/\b\d+(\.\d+)?\s*km\b/i.test(text)) return false;
  
  // Exclude pricing, seat availability, or empty-state UI copy
  const norm = text.toLowerCase();
  if (norm.includes('rs.') || norm.includes('seats') || norm.includes('available')) return false;
  if (/^(fast filling|filling fast|housefull|unable to find\b)/i.test(norm.trim())) return false;

  // Exclude SEO directory link patterns (e.g. "PVR Cinemas in Lucknow")
  if (/\b(cinemas?|theatres?|theaters?|movies?)\s+in\s+/i.test(norm)) return false;
  
  if (requireKeyword) {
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
  }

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

  let citySlug = '';
  for (const k of ['venueUrl', 'VenueUrl', 'ctaUrl', 'url', 'Url', 'href', 'link']) {
    if (typeof parentObj[k] === 'string') {
      const cm = parentObj[k].match(/\/cinemas\/([^/?#]+)\/[^/?#]+/i);
      if (cm && cm[1]) {
        citySlug = cm[1].toLowerCase().trim();
        break;
      }
    }
  }

  if ((lat !== null && lon !== null) || address || venueCode || citySlug) {
    return {
      ...(venueCode ? { venueCode } : {}),
      ...(citySlug ? { citySlug } : {}),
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
function findTheatersInJSON(obj, foundSet, key = '', parentObj = null, containerKey = '', depth = 0, targetCity = '') {
  if (!obj || depth > 14) return;
  
  if (typeof obj === 'string') {
    const lowercaseKey = key.toLowerCase();
    const isExplicitVenueKey =
      lowercaseKey.includes('venuename') ||
      lowercaseKey.includes('cinemaname') ||
      lowercaseKey.includes('theatername') ||
      lowercaseKey.includes('theatrename') ||
      lowercaseKey === 'venue' ||
      lowercaseKey === 'venuetitle';
    const isVerifiedGenericName = lowercaseKey === 'name' && hasVenueSiblingProof(parentObj, containerKey);

    if (isExplicitVenueKey || isVerifiedGenericName) {
      const trimmed = obj.trim();
      if (isCandidateTheaterName(trimmed, { requireKeyword: false })) {
        const clean = cleanTheaterName(trimmed);
        const meta = extractVenueMetadataFromObj(parentObj);
        if (meta && meta.citySlug && targetCity && doesVenueSlugConflictWithCity(meta.citySlug, targetCity)) {
          return;
        }
        foundSet.add(clean);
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
      findTheatersInJSON(item, foundSet, key, null, key, depth + 1, targetCity);
    }
  } else if (typeof obj === 'object') {
    for (const k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) {
        const lowerK = k.toLowerCase();
        if (JSON_IGNORED_BRANCH_KEYS.has(lowerK)) continue;
        findTheatersInJSON(obj[k], foundSet, k, obj, containerKey, depth + 1, targetCity);
      }
    }
  }
}

let initialPageCity = '';
try {
  initialPageCity = normalizeCityName(scrapeCity());
} catch (e) {}

// Scrape theater names currently listed on the page (ignores stale SSR script JSON after SPA route/city switches)
function scrapeTheaters(cityOverride = '') {
  const theaters = new Set();
  const targetCity = normalizeCityName(cityOverride || currentCity || scrapeCity());
  const canUseInitialSsrScripts =
    window.location.pathname === INITIAL_PAGE_PATHNAME &&
    (!initialPageCity || !targetCity || initialPageCity === targetCity);

  // 1. Scrape from SSR script tags ONLY on initial route & matching city (memoized to avoid re-parsing MB JSON)
  if (canUseInitialSsrScripts) {
    const ssrMemoKey = `${INITIAL_PAGE_PATHNAME}|${targetCity}`;
    if (cachedSsrKey === ssrMemoKey && Array.isArray(cachedSsrTheaters)) {
      cachedSsrTheaters.forEach(t => theaters.add(t));
    } else {
      try {
        const ssrFound = new Set();
        const scripts = document.querySelectorAll('script');
        scripts.forEach(script => {
          if (script.src) return;
          const text = script.textContent || '';
          if (!text) return;
          if (text.includes('venue') || text.includes('showDetail') || text.includes('__INITIAL_STATE__') || text.includes('__NEXT_DATA__')) {
            const jsonObjects = extractJSONFromScript(text);
            jsonObjects.forEach(obj => {
              findTheatersInJSON(obj, ssrFound, '', null, '', 0, targetCity);
            });
          }
        });
        cachedSsrKey = ssrMemoKey;
        cachedSsrTheaters = Array.from(ssrFound);
        cachedSsrTheaters.forEach(t => theaters.add(t));
        console.log('[BMS Maps] Scraped from JSON script tags:', cachedSsrTheaters);
      } catch (e) {
        console.error('[BMS Maps] Error parsing script tags for theaters:', e);
      }
    }
  }

  // 2. Fallback/supplement: Scrape from DOM leaf elements and single-venue /buytickets/ rows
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

    // Row-anchored fallback for standalone/single-screen cinemas without chain keywords
    const buyticketLinks = document.querySelectorAll('a[href*="/buytickets/"]');
    const seenRowVcs = new Set();
    buyticketLinks.forEach(link => {
      if (link.closest('#bms-map-modal-overlay') || isFooterOrSeoElement(link)) return;
      const href = link.getAttribute('href') || '';
      const parsed = parseCinemaBuyticketsUrl(href, true);
      if (!parsed || seenRowVcs.has(parsed.venueCode)) return;
      if (targetCity && doesVenueSlugConflictWithCity(parsed.citySlug, targetCity)) return;
      const rowTitle = findTitleInSingleVenueRow(link, parsed, Array.from(theaters));
      if (rowTitle) {
        seenRowVcs.add(parsed.venueCode);
        theaters.add(rowTitle);
      }
    });
  } catch (e) {
    console.error('[BMS Maps] Error in DOM scrapeTheaters:', e);
  }

  // 3. Supplement with live bridge XHR venues from showtimes payloads for the active city
  try {
    for (const [, meta] of venueMetadataMap.entries()) {
      if (!meta || !meta.fromBridge || !meta.inShowtimesList || !meta.rawName) continue;
      if (targetCity && meta.citySlug && doesVenueSlugConflictWithCity(meta.citySlug, targetCity)) continue;
      if (targetCity && Number.isFinite(meta.lat) && Number.isFinite(meta.lon) && !isCoordValidForCity(meta.lat, meta.lon, targetCity, 75)) {
        continue;
      }
      if (isValidTheaterName(meta.rawName)) {
        theaters.add(meta.rawName);
      }
    }
  } catch (e) {}

  return Array.from(theaters);
}

// Matches a BookMyShow cinema URL (/cinemas/<city>/<venue-slug>/buytickets/<VC>/... or /cinemas/<city>/<venue-slug>/<VC>)
function parseCinemaBuyticketsUrl(rawUrl, requireBuytickets = false) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const pattern = requireBuytickets
    ? /\/cinemas\/([^/]+)\/([^/?#]+)\/buytickets\/([A-Za-z0-9]{2,12})(?:\/|\?|#|$)/i
    : /\/cinemas\/([^/]+)\/([^/?#]+)\/(?:buytickets\/)?([A-Za-z0-9]{2,12})(?:\/|\?|#|$)/i;
  const match = rawUrl.match(pattern);
  if (!match) return null;
  return {
    citySlug: match[1].toLowerCase(),
    slug: match[2].toLowerCase(),
    venueCode: match[3].toUpperCase()
  };
}

// Climbs from a single-venue /buytickets/ link within its tightest row container to find a theater title
function findTitleInSingleVenueRow(link, parsed, knownList = []) {
  if (!link || !parsed) return '';
  const slugTokens = (parsed.slug || '')
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 2 && !['the', 'and', 'cinema', 'cinemas', 'theatre', 'theater', 'mall', 'ac'].includes(t));

  let container = link;
  for (let d = 0; d < 6 && container; d++) {
    if (container.tagName === 'BODY' || isFooterOrSeoElement(container)) break;
    if (container.querySelector && container.querySelector('h1')) break;

    const rowLinks = container.querySelectorAll ? container.querySelectorAll('a[href*="/buytickets/"]') : [];
    const rowVcs = new Set();
    rowLinks.forEach(rl => {
      const p = parseCinemaBuyticketsUrl(rl.getAttribute('href') || '', true);
      if (p) rowVcs.add(p.venueCode);
    });
    if (rowVcs.size > 1) break;

    const leafNodes = (d === 0 && (!container.children || container.children.length === 0))
      ? [container]
      : Array.from(container.querySelectorAll ? container.querySelectorAll('span, a, h4, h5, p, div') : []);

    let bestCandidate = '';
    let bestScore = -1;
    for (const tn of leafNodes) {
      if (tn !== container && tn.children && tn.children.length > 0) continue;
      const rawTxt = (tn.textContent || tn.innerText || '').trim();
      if (!isCandidateTheaterName(rawTxt, { requireKeyword: false })) continue;
      const clean = cleanTheaterName(rawTxt);
      const norm = clean.toLowerCase().trim();
      const known = knownList.find(k => k.toLowerCase().trim() === norm);
      if (!known && !isValidTheaterName(clean)) continue;

      const resolved = known || clean;
      if (known) return resolved;

      const normTokens = new Set(norm.split(/[^a-z0-9]+/).filter(Boolean));
      let overlap = 0;
      slugTokens.forEach(tok => { if (normTokens.has(tok)) overlap++; });
      const score = overlap * 10 + (tn.matches && tn.matches('h4, h5, a') ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestCandidate = resolved;
      }
    }
    if (bestCandidate) return bestCandidate;
    container = container.parentElement;
  }
  return '';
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

  const activeCity = currentCity || scrapeCity() || '';
  const cityStopWords = new Set(
    activeCity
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
      if (activeCity && doesVenueSlugConflictWithCity(parsed.citySlug, activeCity)) continue;

      let matchedName = '';
      const altLabel = (link.getAttribute('alt') || link.getAttribute('aria-label') || '').trim();
      if (altLabel) {
        matchedName = matchKnownByNameOrSlug(altLabel, '');
      }

      // Row-scoped DOM climb (logo link and title span are siblings inside the row container)
      if (!matchedName) {
        matchedName = findTitleInSingleVenueRow(link, parsed, knownList);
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
      if (activeCity && doesVenueSlugConflictWithCity(parsed.citySlug, activeCity)) continue;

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
function ingestBridgeVenues(venues, opts = {}) {
  if (!Array.isArray(venues)) return;
  const knownCity = (scrapeCity() || currentCity || '').toLowerCase().trim();
  const batchCity = typeof opts.batchCity === 'string' ? opts.batchCity.toLowerCase().trim() : '';
  if (batchCity && knownCity && doesVenueSlugConflictWithCity(batchCity, knownCity)) {
    return;
  }

  const isListBatch = opts.isList !== false;
  const batchDate = typeof opts.batchDate === 'string' ? opts.batchDate : '';

  if (opts.replace && isListBatch) {
    for (const [k, meta] of venueMetadataMap.entries()) {
      if (meta && meta.fromBridge && meta.inShowtimesList) {
        venueMetadataMap.delete(k);
      }
    }
  }

  let updatedActiveMap = false;

  venues.forEach(item => {
    if (!item || typeof item.name !== 'string') return;
    const rawName = item.name.trim().slice(0, 150);
    const clean = cleanTheaterName(rawName);
    if (!clean || !isValidTheaterName(clean)) return;

    const normKey = clean.toLowerCase().trim();
    const matchesKnown = isCandidateTheaterName(rawName, { requireKeyword: false }) ||
      currentResults.some(r => r.name.toLowerCase().trim() === normKey);
    if (!matchesKnown) return;

    if (typeof item.citySlug === 'string' && knownCity && doesVenueSlugConflictWithCity(item.citySlug, knownCity)) {
      return;
    }

    const rawLat = Number.isFinite(item.lat) && item.lat >= 6 && item.lat <= 38 ? item.lat : null;
    const rawLon = Number.isFinite(item.lon) && item.lon >= 68 && item.lon <= 98 ? item.lon : null;
    const coordsInCity = rawLat !== null && rawLon !== null && (!knownCity || isCoordValidForCity(rawLat, rawLon, knownCity, 75));
    const safeLat = coordsInCity ? rawLat : null;
    const safeLon = coordsInCity ? rawLon : null;
    const rawCode = typeof item.venueCode === 'string' ? item.venueCode.trim().toUpperCase() : '';
    const safeCode = /^[A-Z0-9_-]{2,12}$/.test(rawCode) ? rawCode : '';
    const safeAddress = typeof item.address === 'string' ? item.address.trim().slice(0, 300) : '';

    const prev = venueMetadataMap.get(normKey) || {};
    const safeCitySlug = typeof item.citySlug === 'string' ? item.citySlug.toLowerCase().trim() : '';
    const effectiveBatchCity = batchCity || (typeof item.batchCity === 'string' ? item.batchCity.toLowerCase().trim() : '');
    const effectiveBatchDate = batchDate || (typeof item.batchDate === 'string' ? item.batchDate : '') || prev.batchDate || '';
    const nextMeta = {
      ...prev,
      rawName: clean,
      fromBridge: true,
      inShowtimesList: Boolean(isListBatch || prev.inShowtimesList),
      ...(safeCode ? { venueCode: safeCode } : {}),
      ...(safeCitySlug ? { citySlug: safeCitySlug } : {}),
      ...(effectiveBatchCity ? { batchCity: effectiveBatchCity } : {}),
      ...(effectiveBatchDate ? { batchDate: effectiveBatchDate } : {}),
      ...(safeAddress ? { address: safeAddress } : {}),
      ...(safeLat !== null && safeLon !== null ? { lat: safeLat, lon: safeLon } : {})
    };
    venueMetadataMap.set(normKey, nextMeta);

    // If exact BookMyShow coordinates arrived automatically, store and upgrade active markers
    if (knownCity && typeof nextMeta.lat === 'number' && typeof nextMeta.lon === 'number' && isCoordValidForCity(nextMeta.lat, nextMeta.lon, knownCity, 75)) {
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
          fromBms: true,
          cachedAt: Date.now()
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
    ingestBridgeVenues(event.data.venues, {
      replace: Boolean(event.data.replace),
      isList: event.data.isList !== false,
      batchCity: typeof event.data.batchCity === 'string' ? event.data.batchCity : '',
      batchDate: typeof event.data.batchDate === 'string' ? event.data.batchDate : ''
    });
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
            ...(typeof venue.address === 'string' ? { address: venue.address.slice(0, 300) } : {}),
            ...(event.data.rateLimited ? { rateLimited: true } : {})
          }
        : (event.data.rateLimited || (venue && typeof venue.address === 'string')
            ? {
                ...(venue && typeof venue.address === 'string' ? { address: venue.address.slice(0, 300) } : {}),
                ...(event.data.rateLimited ? { rateLimited: true } : {})
              }
            : null);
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
      if (link.closest('#bms-map-modal-overlay')) {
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
        if (match && !isElementDisabled(link)) {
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

// Builds shared Leaflet popup HTML for a theater marker
function buildMarkerPopupHtml(theaterName, lat, lon, city, displayName, isApproximate = false) {
  const numLat = Number(lat);
  const numLon = Number(lon);
  const hasCoords = Number.isFinite(numLat) && Number.isFinite(numLon);
  const normKey = String(theaterName || '').toLowerCase().trim();
  const distanceText = hasCoords && shouldShowUserLocationForCity(city) ? getFormattedDistance(numLat, numLon) : '';
  const mapsUrl = hasCoords
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${numLat},${numLon}`)}`
    : '#';
  const meta = venueMetadataMap.get(normKey);
  const safeShowtimesUrl = meta && meta.venueUrl ? sanitizeBmsUrl(meta.venueUrl) : '';
  const hasDomRow = Boolean(getTheaterNameElement(theaterName));

  return `
    <div class="bms-popup-content">
      <h4 class="bms-popup-title">${escapeHtml(theaterName)}</h4>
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

// Binds Showtimes jump handler inside an open Leaflet popup DOM element
function bindPopupActionHandlers(marker, theaterName) {
  const popup = marker.getPopup();
  const container = popup ? popup.getElement() : null;
  if (!container) return;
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
      console.log('[BMS Maps] Geolocation unavailable:', (error && error.message) || 'permission denied');
      let friendlyMsg = 'Location unavailable right now.';
      if (error && error.code === 1) {
        friendlyMsg = 'Location access is blocked.';
      } else if (error && error.code === 3) {
        friendlyMsg = 'Location request timed out.';
      }
      if (onErrorCallback) {
        onErrorCallback(friendlyMsg);
      }
    },
    { enableHighAccuracy: false, timeout: 5000, maximumAge: 60000 }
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
          </div>
          <ul id="bms-sidebar-list" class="bms-sidebar-list"></ul>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  // Bind sidebar search filter
  const searchInput = overlay.querySelector('#bms-sidebar-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      sidebarSearchQuery = e.target.value || '';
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
    savePersistentGeocodeCache(true);
    const progressBadge = document.getElementById('bms-header-progress');
    if (progressBadge) {
      progressBadge.style.display = 'inline-block';
      progressBadge.textContent = 'Reloading theaters...';
    }
    clearCurrentMapAndSidebar();
    handleFabClick();
  });

  // Bind Locate Me button (Only prompts GPS on explicit click; reloads local theaters if city differs)
  const locateBtn = overlay.querySelector('#bms-locate-btn');
  locateBtn.addEventListener('click', () => {
    console.log('[BMS Maps] Locate Me clicked. Requesting coordinates...');
    const showStatusNotice = (msgText, durationMs = 4000, titleText = '') => {
      const progressBadge = document.getElementById('bms-header-progress');
      const countBadge = document.getElementById('bms-theater-count');
      if (statusNoticeTimer) {
        clearTimeout(statusNoticeTimer);
        statusNoticeTimer = null;
      }
      statusNoticeExpiresAt = durationMs > 0 ? Date.now() + durationMs : Date.now() + 30000;
      if (progressBadge) {
        if (countBadge) countBadge.style.display = 'none';
        progressBadge.style.display = 'inline-block';
        progressBadge.textContent = msgText;
        progressBadge.title = titleText || '';
        if (durationMs > 0) {
          statusNoticeTimer = setTimeout(() => {
            statusNoticeTimer = null;
            statusNoticeExpiresAt = 0;
            if (progressBadge.textContent === msgText) {
              progressBadge.style.display = 'none';
              progressBadge.title = '';
              if (countBadge && currentResults.length > 0) {
                countBadge.style.display = 'inline-block';
              }
            }
          }, durationMs);
        }
      }
    };

    const reloadActiveTheatersFromLocation = () => {
      clearCurrentMapAndSidebar();
      handleFabClick();
      if (map && userCoords) {
        map.setView([userCoords.lat, userCoords.lon], 13);
      }
    };

    fetchUserLocation(
      async () => {
        locateMeExplicit = true;
        // Do not persist userCoords into chrome.storage.local across browser sessions
        if (isExtensionContextValid()) {
          try {
            if (chrome.storage && chrome.storage.local) {
              chrome.storage.local.remove('userCoords');
            }
          } catch (e) {}
        }

        const pageCity = currentCity || scrapeCity();
        let gpsCity = '';
        if (isExtensionContextValid()) {
          try {
            if (chrome.runtime && chrome.runtime.sendMessage) {
              const rev = await new Promise((resolve) => {
                chrome.runtime.sendMessage(
                  { action: 'reverseGeocodeCity', lat: userCoords.lat, lon: userCoords.lon },
                  (resp) => {
                    try { void chrome.runtime.lastError; } catch (e) {}
                    resolve(resp);
                  }
                );
              });
              gpsCity = rev && typeof rev.city === 'string' ? rev.city.trim() : '';
            }
          } catch (e) {}
        }

        // If reverse geocode returned a local suburb/tehsil or failed, map GPS coords to nearest major BMS city
        if (!gpsCity || !getCityCenterCoords(gpsCity)) {
          const nearestCity = resolveNearestKnownCity(userCoords.lat, userCoords.lon, 55);
          if (nearestCity) {
            gpsCity = nearestCity;
          }
        }

        // If user clicked Locate Me while viewing a different city on BMS, attempt switching to their GPS city
        if (gpsCity && pageCity && normalizeCityName(gpsCity) !== normalizeCityName(pageCity)) {
          const targetSlug = cityNameToBmsSlug(gpsCity);
          const candidateUrls = [];
          const pushCandidatePath = (p) => {
            if (!p || !p.startsWith('/') || p.startsWith('//')) return;
            const fullUrl = `${window.location.origin}${p}${window.location.search}${window.location.hash}`;
            if (!candidateUrls.includes(fullUrl)) candidateUrls.push(fullUrl);
          };

          const modernCityMatch = window.location.pathname.match(/^\/movies\/([^/]+)(\/.*)$/i);
          if (targetSlug && modernCityMatch) {
            const withDate = `/movies/${targetSlug}${modernCityMatch[2]}`;
            pushCandidatePath(withDate);
            pushCandidatePath(withDate.replace(/\/\d{8}\/?$/, ''));
          } else if (targetSlug && /^\/buytickets\//i.test(window.location.pathname)) {
            const pageCitySlug = cityNameToBmsSlug(pageCity);
            if (pageCitySlug) {
              const escapedSlug = pageCitySlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const replaced = window.location.pathname.replace(new RegExp(`-${escapedSlug}(?=/|$)`, 'i'), `-${targetSlug}`);
              if (replaced !== window.location.pathname) {
                pushCandidatePath(replaced);
                pushCandidatePath(replaced.replace(/\/\d{8}\/?$/, ''));
              }
            }
          }

          if (candidateUrls.length > 0) {
            showStatusNotice(`Switching to ${gpsCity}...`, 0);
            let navUrl = '';
            let wafBlocked = false;
            for (const candUrl of candidateUrls) {
              try {
                const probe = await fetch(candUrl, { credentials: 'same-origin' });
                if (probe && (probe.status === 403 || probe.status === 429)) {
                  wafBlocked = true;
                  continue;
                }
                const resolvedUrl = probe && probe.url ? probe.url : candUrl;
                const resolvedParsed = new URL(resolvedUrl);
                if (resolvedParsed.origin !== window.location.origin) {
                  continue;
                }
                const resolvedPath = resolvedParsed.pathname.toLowerCase();
                const resolvedCityMatch = resolvedPath.match(/^\/movies\/([^/]+)\//i);
                const resolvedCity = resolvedCityMatch ? resolvedCityMatch[1] : '';
                if (
                  probe &&
                  probe.ok &&
                  resolvedPath.includes('/buytickets') &&
                  (!resolvedCity || !doesVenueSlugConflictWithCity(resolvedCity, gpsCity))
                ) {
                  navUrl = resolvedUrl;
                  break;
                }
              } catch (e) {
                wafBlocked = true;
              }
            }

            if (navUrl || wafBlocked) {
              try {
                window.sessionStorage.setItem('bmsMapsLocateSwitch', JSON.stringify({
                  lat: userCoords.lat,
                  lon: userCoords.lon,
                  ts: Date.now()
                }));
              } catch (e) {}
              window.location.href = navUrl || candidateUrls[candidateUrls.length - 1];
              return;
            }
          }

          // Movie unavailable in GPS city or BMS stayed on current city: reload active page & surface nearby status
          reloadActiveTheatersFromLocation();
          showStatusNotice(`Location: ${gpsCity} (viewing ${pageCity})`, 5000);
          return;
        }

        // Same city (or reverse lookup skipped): reload active theater list/count and sort nearest-first
        reloadActiveTheatersFromLocation();
      },
      (errMsg) => {
        clearUserLocation();
        refreshLocationViews();
        const hintTitle = errMsg === 'Location access is blocked.'
          ? 'Allow Location access from your browser address bar settings, then click Locate Me again.'
          : '';
        showStatusNotice(errMsg, 5000, hintTitle);
      }
    );
  });

  return overlay;
}

// Clears all map markers, filters, pending showcase timers, active port, and resets the sidebar state
function clearCurrentMapAndSidebar() {
  activeGeocodeRunId++;
  activeModalOpenId++;
  sidebarSearchQuery = '';
  if (statusNoticeTimer) {
    clearTimeout(statusNoticeTimer);
    statusNoticeTimer = null;
  }
  statusNoticeExpiresAt = 0;
  const searchEl = document.getElementById('bms-sidebar-search');
  if (searchEl) searchEl.value = '';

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
  const defaultCenter = getCityCenterCoords(city) || [12.9716, 77.5946];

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

// Plots user's GPS marker pin on map (only when location is permitted & relevant to current city or Locate Me clicked)
function plotUserLocation() {
  if (!map) return;

  if (userLocationMarker) {
    try {
      map.removeLayer(userLocationMarker);
    } catch (e) {}
    userLocationMarker = null;
  }

  if (!shouldShowUserLocationForCity(currentCity)) return;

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

  if (shouldShowUserLocationForCity(city)) {
    plotUserLocation();
  } else if (map && userLocationMarker) {
    try {
      map.removeLayer(userLocationMarker);
    } catch (e) {}
    userLocationMarker = null;
  }

  if (shouldFitBounds) {
    fitMapBounds();
  }
}

// Returns results matching active sidebar search filter
function getFilteredResults(results = currentResults) {
  const q = (sidebarSearchQuery || '').trim().toLowerCase();
  return (results || []).filter(r => {
    if (!r || !r.name) return false;
    if (q) {
      const nameMatch = r.name.toLowerCase().includes(q);
      const addrMatch = (r.displayName || '').toLowerCase().includes(q);
      if (!nameMatch && !addrMatch) return false;
    }
    return true;
  });
}

// Re-renders sidebar list and active map pins to match current search filter
function applySidebarFilter() {
  const city = currentCity || scrapeCity();
  renderSidebar(currentResults, city);
  if (map) {
    renderMap(getFilteredResults(currentResults), city, false);
  }
}

// Plot a single theater marker pin dynamically in real-time
function plotSingleMarker(r, city) {
  if (!map || !r || !r.success || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) return;
  if (sidebarSearchQuery && getFilteredResults([r]).length === 0) return;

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
    bindPopupActionHandlers(marker, r.name);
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

  const hasActiveFilter = Boolean((sidebarSearchQuery || '').trim());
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

  const showDistances = shouldShowUserLocationForCity(city);

  // Sort filtered results based on GPS availability: distance sorting (if active for city) vs alphabetical sorting
  const sortedResults = [...filteredResults].sort((a, b) => {
    if (showDistances) {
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
    const distanceText = r.success && showDistances ? getFormattedDistance(r.lat, r.lon) : '';

    li.innerHTML = `
      <div class="bms-item-status ${statusClass}"></div>
      <div class="bms-item-details">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;">
          <h5 class="bms-item-name" style="margin: 0;">${escapeHtml(r.name)}</h5>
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

    sidebarList.appendChild(li);
  });
}

// Automatically resolves theater locations: Cache/JSON -> BMS Showcase API -> Background Geocoder (Photon/Nominatim/Area)
async function triggerGeocoding(theaters, city) {
  const runId = ++activeGeocodeRunId;
  const progressBadge = document.getElementById('bms-header-progress');
  const countBadge = document.getElementById('bms-theater-count');

  if (countBadge && Date.now() >= statusNoticeExpiresAt) countBadge.style.display = 'none'; // Hide count while loading

  if (progressBadge && Date.now() >= statusNoticeExpiresAt) {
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

  // Extract venue codes from DOM anchors
  scrapeVenueCodesFromDom(theaters);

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
  const now = Date.now();
  theaters.forEach(name => {
    const normName = name.toLowerCase().trim();
    const cacheKey = `${normName}|${city.toLowerCase().trim()}`;
    let cached = geocodeCache.get(cacheKey);
    if (cached && (!isCoordValidForCity(cached.lat, cached.lon, city, 75) || (Number.isFinite(cached.cachedAt) && (now - cached.cachedAt > CACHE_TTL_MS)))) {
      geocodeCache.delete(cacheKey);
      cached = null;
    }
    const meta = venueMetadataMap.get(normName);

    if (meta && typeof meta.lat === 'number' && typeof meta.lon === 'number' && isCoordValidForCity(meta.lat, meta.lon, city, 75)) {
      const directResult = {
        name,
        lat: meta.lat,
        lon: meta.lon,
        displayName: meta.address || (cached && cached.displayName) || `${city}, India`,
        success: true,
        approximate: false,
        fromBms: true,
        cachedAt: Date.now()
      };
      geocodeCache.set(cacheKey, directResult);
      savePersistentGeocodeCache();
      results.push(directResult);
      plotSingleMarker(directResult, city);
    } else if (cached && cached.success && (!cached.approximate || !(meta && meta.venueCode && Date.now() >= showcaseBlockedUntil))) {
      results.push(cached);
      plotSingleMarker(cached, city);
    } else if (meta && meta.venueCode && Date.now() >= showcaseBlockedUntil) {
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
    if (Date.now() >= statusNoticeExpiresAt) {
      if (progressBadge) progressBadge.style.display = 'none';
      if (countBadge) {
        countBadge.style.display = 'inline-block';
        countBadge.textContent = `${currentResults.length} Theaters`;
      }
    }
    renderSidebar(currentResults, city);
    fitMapBounds();
  };

  if (showcaseQueue.length === 0 && geocodeQueue.length === 0) {
    console.log('[BMS Maps] All theater locations loaded from cache.');
    finishGeocoding();
    return;
  }

  // 2. Automatically query BookMyShow's same-origin Cinema Showcase endpoint (politely throttled + 403/429 circuit breaker)
  if (showcaseQueue.length > 0) {
    console.log(`[BMS Maps] Fetching exact BMS Showcase coordinates for ${showcaseQueue.length} venues...`);
    for (let i = 0; i < showcaseQueue.length; i++) {
      if (runId !== activeGeocodeRunId) return;
      const { name, venueCode } = showcaseQueue[i];
      if (progressBadge && Date.now() >= statusNoticeExpiresAt) {
        const shortName = name.split(',')[0].trim();
        progressBadge.textContent = `Loading (${currentResults.length + 1}/${theaters.length}): ${shortName}`;
      }

      const showcaseVenue = await fetchBmsShowcaseVenue(venueCode);
      if (runId !== activeGeocodeRunId) return;

      if (showcaseVenue && showcaseVenue.rateLimited) {
        console.log('[BMS Maps] BookMyShow showcase rate limit encountered; switching remaining venues to client-side geocoder.');
        showcaseBlockedUntil = Date.now() + 120000;
        for (let j = i; j < showcaseQueue.length; j++) {
          const remName = showcaseQueue[j].name;
          const remMeta = venueMetadataMap.get(remName.toLowerCase().trim());
          if (remMeta && remMeta.address) addressHints[remName] = remMeta.address;
          geocodeQueue.push(remName);
        }
        break;
      }

      if (showcaseVenue && typeof showcaseVenue.lat === 'number' && typeof showcaseVenue.lon === 'number' && isCoordValidForCity(showcaseVenue.lat, showcaseVenue.lon, city, 75)) {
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
          fromBms: true,
          cachedAt: Date.now()
        };
        const cacheKey = `${normName}|${city.toLowerCase().trim()}`;
        geocodeCache.set(cacheKey, exactRes);
        savePersistentGeocodeCache();
        upsertResult(exactRes);
        plotSingleMarker(exactRes, city);
        if ((i + 1) % 4 === 0 || i === showcaseQueue.length - 1) {
          fitMapBounds();
          renderSidebar(currentResults, city);
        }
      } else {
        if (showcaseVenue && showcaseVenue.address) {
          addressHints[name] = showcaseVenue.address;
        }
        geocodeQueue.push(name);
      }

      if (i < showcaseQueue.length - 1) {
        const politeDelay = 320 + Math.floor(Math.random() * 160);
        await new Promise(resolve => setTimeout(resolve, politeDelay));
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
  if (!isExtensionContextValid()) {
    if (progressBadge) {
      progressBadge.style.display = 'inline-block';
      progressBadge.textContent = 'Extension updated — refresh page.';
    }
    renderSidebar(currentResults, city);
    return;
  }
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
        if (progressBadge && Date.now() >= statusNoticeExpiresAt) {
          const shortName = msg.theater ? msg.theater.split(',')[0].trim() : '';
          const totalDone = Math.min(theaters.length, baseDoneCount + msg.current);
          progressBadge.textContent = msg.status === 'fetching' && shortName
            ? `Loading (${totalDone}/${theaters.length}): ${shortName}`
            : `Loading (${totalDone}/${theaters.length}) Theatres...`;
        }

        if (msg.status === 'done' && msg.result) {
          const safeRes = (msg.result.success && !isCoordValidForCity(msg.result.lat, msg.result.lon, city, 75))
            ? { name: msg.theater, success: false }
            : { ...msg.result, ...(msg.result.success ? { cachedAt: Date.now() } : {}) };
          const cacheKey = `${msg.theater.toLowerCase().trim()}|${city.toLowerCase().trim()}`;
          geocodeCache.set(cacheKey, safeRes);
          if (safeRes.success && !safeRes.approximate) {
            savePersistentGeocodeCache();
          }

          upsertResult(safeRes);

          if (safeRes.success) {
            plotSingleMarker(safeRes, city);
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

    if (progressBadge && Date.now() >= statusNoticeExpiresAt) {
      const shortName = theater.split(',')[0].trim();
      progressBadge.textContent = `Loading (${Math.min(totalExpected, currentResults.length + 1)}/${totalExpected}): ${shortName}`;
    }

    const meta = venueMetadataMap.get(theater.toLowerCase().trim());

    const result = await new Promise((resolve) => {
      if (!isExtensionContextValid() || !chrome.runtime || !chrome.runtime.sendMessage) {
        resolve(null);
        return;
      }
      try {
        chrome.runtime.sendMessage({
          action: 'geocodeSingleTheater',
          theater: theater,
          city: city,
          addressHint: (meta && meta.address) || ''
        }, (resp) => {
          try { void chrome.runtime.lastError; } catch (e) {}
          resolve(resp);
        });
      } catch (e) {
        resolve(null);
      }
    });

    if (runId !== activeGeocodeRunId) return;

    const rawRes = result || { name: theater, success: false };
    const res = (rawRes.success && !isCoordValidForCity(rawRes.lat, rawRes.lon, city, 75))
      ? { name: theater, success: false }
      : { ...rawRes, ...(rawRes.success ? { cachedAt: Date.now() } : {}) };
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
  if (Date.now() >= statusNoticeExpiresAt) {
    if (progressBadge) progressBadge.style.display = 'none';
    if (countBadge) {
      countBadge.style.display = 'inline-block';
      countBadge.textContent = `${currentResults.length} Theaters`;
    }
  }
  console.log('[BMS Maps] Fallback geocoding completed.');
}

// Handles FAB button click
async function handleFabClick() {
  const openId = ++activeModalOpenId;
  const overlay = injectModal();
  overlay.classList.add('active');

  const cityBadge = overlay.querySelector('#bms-city-badge');
  const theaterCountBadge = overlay.querySelector('#bms-theater-count');

  const city = scrapeCity();
  const prevCityNorm = normalizeCityName(lastScrapedCity || currentCity);
  const nextCityNorm = normalizeCityName(city);
  if (prevCityNorm && nextCityNorm && prevCityNorm !== nextCityNorm) {
    venueMetadataMap.clear();
    clearCurrentMapAndSidebar();
    activeModalOpenId = openId;
    try {
      window.postMessage({ source: 'bms-maps-content', type: 'clear_venues' }, window.location.origin);
    } catch (e) {}
  }

  cityBadge.textContent = city;
  currentCity = city;
  lastScrapedCity = nextCityNorm;

  // Initialize map immediately centered on city defaults while syncing latest bridge venues
  initMap(city);

  // Ask MAIN-world bridge to replay captured XHR/hydration venues before reading the list
  try {
    window.postMessage({ source: 'bms-maps-content', type: 'rescan' }, window.location.origin);
  } catch (e) {}
  if (venueMetadataMap.size === 0) {
    await new Promise(resolve => setTimeout(resolve, 60));
    if (openId !== activeModalOpenId || !overlay.classList.contains('active')) return;
  }

  const theaters = scrapeTheaters(city);
  theaterCountBadge.textContent = `${theaters.length} Theaters`;

  // Ensure user location state respects current browser geolocation permission
  syncGeolocationPermission({ silentFetchIfGranted: !userCoords });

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

  if (shouldShowUserLocationForCity(city)) {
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

function checkUrlAndInit() {
  if (!isExtensionContextValid()) {
    if (spaWatcherInterval) {
      clearInterval(spaWatcherInterval);
      spaWatcherInterval = null;
    }
    return;
  }
  const isBookingPage = window.location.pathname.includes('/buytickets');
  
  if (isBookingPage) {
    if (!isInitialized) {
      console.log('[BMS Maps] Booking page detected. Initializing extension UI...');
      isInitialized = true;
      if (!lastScrapedCity) {
        lastScrapedCity = normalizeCityName(scrapeCity());
      }
      injectFab();
      
      // Load persisted geocode cache and check geolocation permission
      loadExtensionData();

      // If opened via cross-city Locate Me navigation, restore transient coordinates and open map
      try {
        const switchRaw = window.sessionStorage.getItem('bmsMapsLocateSwitch');
        if (switchRaw) {
          window.sessionStorage.removeItem('bmsMapsLocateSwitch');
          const parsed = JSON.parse(switchRaw);
          if (parsed && Number.isFinite(parsed.lat) && Number.isFinite(parsed.lon) && (Date.now() - parsed.ts < 30000)) {
            userCoords = { lat: parsed.lat, lon: parsed.lon };
            locateMeExplicit = true;
            setTimeout(() => {
              if (window.location.pathname.includes('/buytickets')) {
                handleFabClick();
              }
            }, 300);
          }
        }
      } catch (e) {}
    }

    // Ensure floating Map button remains present across SPA re-renders
    injectFab();

    // Detect SPA client-side date/movie/city navigation changes (throttle city check when pathname unchanged)
    const nowTick = Date.now();
    const pathChanged = window.location.pathname !== lastPathname;
    if (!pathChanged && (nowTick - lastIntervalCityCheckAt < 3000)) {
      return;
    }
    lastIntervalCityCheckAt = nowTick;
    const currentCityNorm = normalizeCityName(scrapeCity());
    if (pathChanged || (currentCityNorm && lastScrapedCity && currentCityNorm !== lastScrapedCity)) {
      console.log(`[BMS Maps] Route/city changed: ${lastPathname} (${lastScrapedCity}) -> ${window.location.pathname} (${currentCityNorm})`);
      const prevPath = lastPathname;
      const prevCityNorm = lastScrapedCity;
      lastPathname = window.location.pathname;
      lastScrapedCity = currentCityNorm;

      // Prune stale venue metadata on date/city change while keeping entries that already match the new route
      const prevPathCity = normalizeCityName((prevPath.match(/\/(?:movies|cinemas)\/([^/]+)\//i) || [])[1] || '');
      const pathDateMatch = window.location.pathname.match(/\/(\d{8})(?:\?|#|$|\/)/);
      const newPathDate = pathDateMatch ? pathDateMatch[1] : '';
      const effectivePrevCity = prevPathCity || prevCityNorm;
      const cityChanged = Boolean(effectivePrevCity && currentCityNorm && effectivePrevCity !== currentCityNorm);
      for (const [k, meta] of venueMetadataMap.entries()) {
        const metaCity = meta && (meta.citySlug || meta.batchCity);
        const matchesCity = Boolean(metaCity && currentCityNorm && !doesVenueSlugConflictWithCity(metaCity, currentCityNorm));
        const matchesDate = Boolean(newPathDate && meta && meta.batchDate && meta.batchDate === newPathDate);
        const isFreshMatch = Boolean(meta && meta.fromBridge && matchesCity && (matchesDate || (cityChanged && (!meta.batchDate || !newPathDate))));
        if (!isFreshMatch) {
          venueMetadataMap.delete(k);
        }
      }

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
          const activeOverlay = document.getElementById('bms-map-modal-overlay');
          if (activeOverlay && activeOverlay.classList.contains('active')) {
            console.log('[BMS Maps] Reloading theaters list after date transition delay...');
            handleFabClick();
          }
        }, 1000);
      } else {
        // Clear stale cached markers/results from previous path while modal is closed
        clearCurrentMapAndSidebar();
      }
    }
  } else if (isInitialized || document.getElementById('bms-map-fab-btn')) {
    // Clean up FAB and active geocoding once when navigating away
    clearCurrentMapAndSidebar();
    const fab = document.getElementById('bms-map-fab-btn');
    if (fab) {
      console.log('[BMS Maps] Navigated away from booking page. Cleaning up UI...');
      fab.remove();
    }
    isInitialized = false;
  }
}

// Start watching on load
if (document.readyState === 'complete' || document.readyState === 'interactive') {
  checkUrlAndInit();
} else {
  document.addEventListener('DOMContentLoaded', checkUrlAndInit);
}

// Interval monitors SPA routing updates
spaWatcherInterval = setInterval(checkUrlAndInit, 1000);
