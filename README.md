# BookMyShow Theater Maps Locator

A browser extension (Manifest V3) that adds a live **Theater Map** overlay to BookMyShow movie booking (`/buytickets`) pages so you can see listed cinemas geographically across your city at a glance.

[Install (Load Unpacked)](#installation-load-unpacked) · [Key Features](#key-features--what-to-expect) · [Architecture](#architecture)

> **Disclaimer:** This is an unofficial personal/portfolio browser extension built for convenience. It is not affiliated with, endorsed by, or connected to BookMyShow.

---

## Why I Built This

BookMyShow lets you sort theaters by straight-line distance, which doesn't tell you **which direction** two cinemas lie in. If you're planning a trip toward one mall or part of town, a flat list makes it hard to spot backup theaters in the same corridor.

**BookMyShow Theater Maps Locator** turns any movie showtimes page into an interactive geographic view—automatically resolving theater locations across your city.

---

## Key Features & What to Expect

- **Interactive Map Overlay (`View on Map`)**  
  Adds a floating **View on Map** button on `*://*.bookmyshow.com/*` booking (`/buytickets`) pages, opening a split map and venue list powered by **Leaflet 1.9.4**.
- **Automatic Theater Location Lookup**  
  Resolves cinema coordinates automatically using BookMyShow venue data first, followed by keyless **Photon (`photon.komoot.io`) → OpenStreetMap Nominatim (`nominatim.openstreetmap.org`) → Approximate Area** lookups within city bounds (`75 km`). Exact matches appear as red pins, area fallbacks appear as amber **`Approx area`** pins, and unresolvable entries are labeled **`Location unavailable`** in the sidebar.
- **Live Search & Straight-Line Distance**  
  Filter theaters live (`Search mall or area...`), and click **Locate Me** for straight-line (`km`) distance estimates from your location (auto-switching BookMyShow to your local city if you're browsing a different city).
- **Popup Actions & Available Date Switching**  
  Each map pin includes **Google Maps** directions and **Showtimes ↓** (closes the map and scrolls directly to that cinema's row on BookMyShow, or links to its venue page). The modal date selector mirrors available dates from BookMyShow and refreshes pins when changed.
- **Light/Dark Theme, Resilient Tiles & Local Cache**  
  Switch between Light and Dark themes, fall back smoothly from OpenStreetMap tiles (`tile.openstreetmap.org`) to Esri World Street Map (`server.arcgisonline.com`), and cache resolved pins locally in `chrome.storage.local`.

| Light Theme | Dark Theme |
| :---: | :---: |
| ![Theater Map Light Theme showing Bengaluru cinemas](docs/preview-light.jpg) | ![Theater Map Dark Theme showing Bengaluru cinemas](docs/preview-dark.jpg) |

---

## Architecture

| File | Role |
| :--- | :--- |
| [`manifest.json`](manifest.json) | Manifest V3 setup (`storage` permission, explicit geocoder host permissions, dual-world scripts, `16`/`48`/`128` icons). |
| [`page_bridge.js`](page_bridge.js) | `document_start` script in `MAIN` world; passively captures hydration/network venue metadata and performs validated same-origin venue showcase fetches. |
| [`content.js`](content.js) | `document_idle` content script; manages DOM scraping, persistent pin cache, Leaflet map modal, sidebar search, and showtime navigation. |
| [`content.css`](content.css) | Scoped styles (`bms-*`) for light/dark modal themes, sidebar filters, custom markers, and pin popups. |
| [`background.js`](background.js) | Manifest V3 Service Worker handling keyless Photon/Nominatim geocoding, rate-limit backoff, and city-bounds validation. |
| [`leaflet.js`](leaflet.js) / [`leaflet.css`](leaflet.css) | Bundled Leaflet `1.9.4` library for CSP-safe local extension execution. |
| [`icons/`](icons) | Custom `16x16`, `48x48`, and `128x128` PNG extension icons. |

---

## Privacy & Security Design

- **100% Client-Side:** Runs purely in your browser; exact cinema pin coordinates cache locally (`chrome.storage.local`) while session GPS location remains strictly in memory when Location access is enabled.
- **Cross-World & Message Isolation:** Validates `event.origin` on `window.postMessage` bridge messages, validates `sender.id` in the service worker, and strictly restricts `venueCode` parameters (`^[A-Za-z0-9_-]{2,12}$`).
- **Privacy-Preserving Geocoding:** Sends `referrerPolicy: 'no-referrer'` and `credentials: 'omit'` on external geocoder requests so BookMyShow page cookies and referrers stay private in the browser.
- **DOM & URL Sanitization:** Escapes rendered venue metadata before HTML/attribute insertion and validates external links (`sanitizeBmsUrl`) to safe origins.

---

## Installation (Load Unpacked)

Works on **Google Chrome**, **Dia**, **Arc**, **Brave**, and **Microsoft Edge**:

1. Download or clone this repository to your computer:
   ```bash
   git clone https://github.com/nikitagupta06/bms-theater-maps-locator.git
   ```
   *(Or click **Code → Download ZIP** on GitHub and unzip the folder.)*
2. Open your browser and go to **`chrome://extensions`**.
3. Turn ON **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the cloned/unzipped **`bms-theater-maps-locator`** folder (the folder containing `manifest.json`).
5. Visit a movie showtimes page on `in.bookmyshow.com` (with `/buytickets` in the URL) and click the floating **View on Map** button at the bottom-right corner.

---

## Copyright & Third-Party Notices

### Extension Source Code — All Rights Reserved

Copyright © 2026 **Nikita Gupta** ([@nikitagupta06](https://github.com/nikitagupta06)). All rights reserved.

You are welcome to browse the source code and load this extension locally for personal evaluation or portfolio review. Copying, modifying, redistributing, sublicensing, or commercial use without explicit permission from the author is not permitted.

### Third-Party Components

- **Leaflet 1.9.4** ([`leaflet.js`](leaflet.js), [`leaflet.css`](leaflet.css))  
  Copyright © 2010–2023 Vladimir Agafonkin, © 2010–2011 CloudMade.  
  Licensed under the **BSD 2-Clause "Simplified" License**:

  > Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:
  >
  > 1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
  > 2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
  >
  > THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

- **Map Tiles & Geocoding Data:**  
  Map tiles provided via [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors and [Esri](https://www.esri.com/) World Street Map fallback; geocoding powered by [Photon](https://photon.komoot.io/) and [Nominatim](https://nominatim.openstreetmap.org/) (subject to their respective usage policies).
