# Smart Library Seating Allocation System

ESP32 + RFID/NFC + I2C LCD hardware, a Python/Flask backend, and a
glassmorphism web dashboard for real-time seat tracking.

```
smart-library-system/
├── database/
│   └── schema.sql              MySQL-flavored schema + seed data (reference)
├── backend/
│   ├── app.py                  Flask API (scan in/out, group mode, admin, analytics)
│   ├── database.py             SQLite data layer (auto-creates + seeds on first run)
│   └── requirements.txt
├── esp32/
│   └── smart_library_esp32.ino Arduino firmware for the ESP32
└── dashboard/
    ├── index.html              Public real-time seat map
    ├── admin.html              Admin login + panel
    ├── css/style.css
    └── js/{app.js, admin.js}
```

## 1. Run the backend

The backend uses SQLite out of the box (zero setup) and serves the
dashboard itself, so there's only one thing to run.

```bash
cd backend
pip install -r requirements.txt
python app.py
```

This starts the server at `http://0.0.0.0:5000`:
- Public dashboard: `http://<your-ip>:5000/`
- Admin panel: `http://<your-ip>:5000/admin.html` (default login: `admin` / `admin123` — change this before real use)

The SQLite file `backend/library.db` is created automatically and
seeded with 2 demo departments (20 seats) and 4 demo students. Delete
it any time to reset to a clean seeded state.

If you'd rather run against real MySQL, `database/schema.sql` has the
equivalent schema — point a MySQL connector at it and swap out
`database.py`'s `get_db()`.

## 2. Flash the ESP32

1. Install these libraries via the Arduino Library Manager: `MFRC522`, `LiquidCrystal_I2C`, `ArduinoJson`.
2. Open `esp32/smart_library_esp32.ino`.
3. Edit the top of the file:
   ```cpp
   const char* WIFI_SSID     = "YOUR_WIFI_SSID";
   const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
   const char* SERVER_BASE   = "http://192.168.1.100:5000";  // your backend machine's IP
   ```
4. Wire the MFRC522, LCD, and button per the pinout comment at the top of the file.
5. Upload. The LCD will show WiFi connection status, then "Ready to scan".

### How it behaves
- **Tap a new card** → allocated a seat in their department, LCD shows `Welcome [Name] / Seat: [X]`.
- **Tap the same card again** → scans out, seat freed, LCD shows time spent.
- **Press the button** → enters Group Mode ("Scan cards now"). Tap up to 10 cards to buffer them.
- **Press the button again** → submits the group; the backend finds adjacent seats and the LCD shows the assignments.

## 3. Use the dashboard

- **Public view** (`index.html`) — read-only seat map, color-coded, no login. Meant for a lobby screen/kiosk.
- **Admin view** (`admin.html`) — login required. Register students and link NFC tags, watch active sessions with live timers, view peak-hour and department analytics charts.

## Smart features implemented

- **Night sweep**: `APScheduler` runs a cron job at 00:00 daily that auto scan-outs anyone still checked in and frees every seat (`app.py::run_night_sweep`).
- **Live timers**: both the public seat grid and the admin session table tick every second client-side (interpolated from `scan_in_time`), with a full re-sync from the server every 5 seconds.
- **Overstay color**: any seat occupied 120+ minutes (`OVERSTAY_MINUTES` in `app.py`) flips from red to a pulsing orange, computed live — no extra cron job needed.
- **Analytics**: `/api/analytics/peak-hours` buckets all check-ins by hour of day; `/api/analytics/department-attendance` totals visits per department. Rendered with Chart.js on the admin page.

## UI & feature update (v2)

The dashboard got a visual and functional pass. Everything below is backward
compatible with the existing database, seed data, and ESP32 firmware — no
schema changes.

**Look & feel**
- Deeper, layered glassmorphism: multi-tier blur, a soft drifting ambient
  glow, and a fine grain overlay for a more physical "frosted glass" feel.
- Light / dark theme toggle (☀️/🌙 button, top right on both pages),
  remembered per-browser.
- A signature **occupancy dial** on the public dashboard — one glance tells
  you how full the reading room is right now.
- Toasts and themed confirm dialogs replace the old browser `alert()` /
  `confirm()` popups.

**Public dashboard (`index.html`)**
- Search box (seat, department, or occupant name) + department filter chips.
- The status legend is now clickable — tap a swatch to filter the grid down
  to just Empty / Occupied / Overstay seats.
- Tap any seat for a small popover with its status, department, and (if
  occupied) the elapsed time.
- A connection status dot shows "Live" vs "Reconnecting…" if the backend
  becomes unreachable.

**Admin panel (`admin.html`)**
- New "today at a glance" strip: check-ins today, currently active, average
  stay, live occupancy %. Backed by `GET /api/analytics/today-summary`.
- **Recent activity feed** — surfaces the `system_logs` table (previously
  written but never shown anywhere) as a live-updating list.
- **Force checkout** button on any active session, for when a student forgets
  to tap out. Backed by `POST /api/admin/sessions/<id>/checkout`.
- **Edit student** modal (name, register no., department, gender, NFC UID),
  next to the existing remove action. Backed by `PUT /api/admin/students/<id>`.
- Registered-students table is now searchable and sortable (click a column
  header), with a CSV export button. Active sessions also export to CSV.

**New API endpoints** (all `@login_required` except where noted)
| Method | Path | Purpose |
|---|---|---|
| GET  | `/api/analytics/today-summary` | Today's check-ins, active count, avg stay, occupancy % |
| GET  | `/api/admin/logs?limit=N` | Last N `system_logs` rows, newest first |
| POST | `/api/admin/sessions/<id>/checkout` | Manually scan a student out |
| PUT  | `/api/admin/students/<id>` | Edit an existing student's details |

## v3: real backend wiring, tap-to-register, redesign, bug fixes

The v2 dashboard looked finished but was never actually wired up: both
`app.js` and `admin.js` ran on a fake, randomly-generated dataset
(`SL.buildDataset()`), including a `simulateTick()` that randomly seated
made-up students every 15 seconds. That's why unregistered names could
show up on the seat map - none of it was talking to `app.py` at all.
Admin "login" accepted any password, and "Add student" only pushed to a
local JS array (nothing was ever saved). This pass fixes that and gives
the UI a black-and-white, no-glassmorphism redesign.

**Backend is now the source of truth**
- `index.html`/`app.js` polls `GET /api/seats` every 5s, with per-second
  local interpolation of elapsed time between polls.
- `admin.html`/`admin.js` calls the real `/api/admin/*` endpoints for
  login, students, sessions, logs and analytics. `GET /api/admin/me` is
  checked on load, so refreshing the page doesn't sign you out.
- `database.py` no longer seeds 4 fake demo students on first run
  (departments/seats structure is still seeded, since seats need to
  exist before anything can be registered).

**Tap-to-register (no firmware changes needed)**
- The ESP32 already POSTs every tapped UID to `/api/scan`, registered or
  not. `app.py` now also remembers the most recent *unregistered* tap for
  60 seconds (`_last_unknown_scan`, in-memory).
- New: `GET /api/admin/pending-scan?since=<ISO time>` (returns the
  detected UID, if any) and `DELETE /api/admin/pending-scan` (consumes
  it). The admin panel polls this while "Scan a new card" is active, so
  tapping a new card fills in the tag ID automatically - the admin only
  types the person's name, register number, department and gender.
  A "Enter tag ID manually instead" link is still there as a fallback.
- Cosmetic firmware tweak: the LCD now shows "New card! / See admin
  panel" instead of "Card not registered" for an unrecognized tap.

**Bug fixes**
- `DELETE /api/admin/students/<id>` could throw a raw, unhandled SQLite
  foreign-key error (crashing the request with a non-JSON 500) if the
  student had any session history, and could silently leave a seat
  "occupied" by a student that no longer existed if they were deleted
  mid-session. It now blocks deletion while a student is actively
  checked in, and cleans up their session history in the same
  transaction otherwise.
- Added a proper confirm dialog and toast notifications (`SL.confirm`,
  `SL.toast` in `common.js`), replacing native `alert()`/`confirm()`.
- Added the "Edit student" modal on the admin page - the backend
  endpoint (`PUT /api/admin/students/<id>`) already existed but nothing
  in the UI called it.

**Redesign**
- Monochrome: black/white/gray for all UI chrome, with a single accent
  (a deep "stamp-ink" red) reserved for overstay seats, destructive
  actions and errors - nothing else uses color.
  Removed the blurred glass panels, drifting background blobs and grain
  overlay.
  Typeface pairing: Space Grotesk (headings) + Inter (UI) + JetBrains
  Mono (seat codes, tag IDs, timestamps).

## Notes & things to adapt for production

- Change `app.secret_key` in `app.py` and the default admin password before deploying.
- The 2-department / 20-seat layout is just the seed demo — add departments and seats to match your real floor plan (extend `database.py`'s seed block or insert directly into `seats`/`departments`).
- Group mode currently prefers seating everyone in the department block of the *first* card scanned; if that block doesn't have enough adjacent seats it tries other departments, then falls back to any N free seats (flagged as non-adjacent in the API response).
