"""
app.py
------
Smart Library Seating Allocation - Flask backend.

Serves:
  * JSON API consumed by the ESP32 (scan-in/out, group mode)
  * JSON API consumed by the web dashboard (seat map, analytics, admin)
  * The dashboard's static HTML/CSS/JS files themselves (single process,
    no CORS headaches - the ESP32 only ever needs to reach this one port)

Run:
    pip install -r requirements.txt
    python app.py
Then point the ESP32's SERVER_URL at  http://<this-machine-ip>:5000
and open                              http://<this-machine-ip>:5000/  in a browser.
"""

import uuid
from datetime import datetime, timedelta
from functools import wraps

from flask import Flask, jsonify, request, session
from werkzeug.security import check_password_hash, generate_password_hash

from database import get_db, init_db, log_event

OVERSTAY_MINUTES = 120          # seats turn orange after this many minutes
NIGHT_SWEEP_HOUR = 0            # midnight auto scan-out
NIGHT_SWEEP_MINUTE = 0
PENDING_SCAN_TTL_SECONDS = 60    # an unrecognized tap is "claimable" for this long

app = Flask(__name__, static_folder="../dashboard", static_url_path="")
app.secret_key = "change-this-secret-key-in-production"  # used to sign the admin session cookie

# ------------------------------------------------------------------
# In-memory "tap to register" buffer
# ------------------------------------------------------------------
# Whenever the ESP32 posts a card UID that isn't in the students table,
# we remember it here for a short window. The admin panel can then poll
# GET /api/admin/pending-scan while "Scan a new card" is active and pick
# it up automatically - no manual UID typing, no firmware changes needed.
_last_unknown_scan = {"uid": None, "ts": None}


# ------------------------------------------------------------------
# Helpers
# ------------------------------------------------------------------
def now_iso():
    """UTC timestamp string, consistently used for every stored time."""
    return datetime.utcnow().isoformat() + "Z"


def parse_iso(ts):
    return datetime.fromisoformat(ts.replace("Z", ""))


def login_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not session.get("admin_id"):
            return jsonify({"error": "Not authenticated"}), 401
        return fn(*args, **kwargs)
    return wrapper


def seat_row_to_dict(row, now=None):
    now = now or datetime.utcnow()
    d = dict(row)
    if d["status"] == "occupied" and d.get("scan_in_time"):
        elapsed = (now - parse_iso(d["scan_in_time"])).total_seconds() / 60.0
        d["elapsed_minutes"] = round(elapsed, 1)
        d["color"] = "orange" if elapsed >= OVERSTAY_MINUTES else "red"
    else:
        d["elapsed_minutes"] = None
        d["color"] = "green"
    return d


def allocate_single_seat(conn, department_id):
    """First empty seat (by row, col) inside a department's block."""
    row = conn.execute(
        """SELECT * FROM seats
           WHERE department_id = ? AND status = 'empty'
           ORDER BY row_num, col_num LIMIT 1""",
        (department_id,),
    ).fetchone()
    return row


def find_adjacent_run(conn, n, department_id):
    """Look for n consecutive empty seats in the same row within a department."""
    rows = conn.execute(
        """SELECT * FROM seats WHERE department_id = ? AND status = 'empty'
           ORDER BY row_num, col_num""",
        (department_id,),
    ).fetchall()

    by_row = {}
    for r in rows:
        by_row.setdefault(r["row_num"], []).append(r)

    for row_num, seat_list in by_row.items():
        seat_list.sort(key=lambda r: r["col_num"])
        run = [seat_list[0]]
        for seat in seat_list[1:]:
            if seat["col_num"] == run[-1]["col_num"] + 1:
                run.append(seat)
            else:
                run = [seat]
            if len(run) >= n:
                return run[:n]
    return None


def allocate_group_seats(conn, n, preferred_department_id):
    """
    Try to find n adjacent seats, preferring the first scanned student's
    department, then any other department, then falling back to any
    n empty seats system-wide (best effort, logged as non-adjacent).
    """
    run = find_adjacent_run(conn, n, preferred_department_id)
    if run:
        return run, True

    other_depts = conn.execute(
        "SELECT department_id FROM departments WHERE department_id != ?",
        (preferred_department_id,),
    ).fetchall()
    for d in other_depts:
        run = find_adjacent_run(conn, n, d["department_id"])
        if run:
            return run, True

    # Fallback: any n empty seats, not necessarily adjacent
    fallback = conn.execute(
        "SELECT * FROM seats WHERE status = 'empty' ORDER BY department_id, row_num, col_num LIMIT ?",
        (n,),
    ).fetchall()
    if len(fallback) == n:
        return fallback, False
    return None, False


# ------------------------------------------------------------------
# ESP32-facing endpoints
# ------------------------------------------------------------------
@app.route("/api/scan", methods=["POST"])
def scan():
    """
    Body: {"uid": "A1B2C3D4"}
    Toggles scan-in / scan-out for a single NFC card.
    Response is what the LCD should display.
    """
    data = request.get_json(silent=True) or {}
    uid = (data.get("uid") or "").strip().upper()
    if not uid:
        return jsonify({"error": "Missing uid"}), 400

    conn = get_db()
    student = conn.execute("SELECT * FROM students WHERE nfc_uid = ?", (uid,)).fetchone()
    if not student:
        conn.close()
        _last_unknown_scan["uid"] = uid
        _last_unknown_scan["ts"] = now_iso()
        return jsonify({"action": "error", "message": "Card not registered"}), 404

    active_session = conn.execute(
        """SELECT s.*, seats.seat_label FROM sessions s
           JOIN seats ON seats.seat_id = s.seat_id
           WHERE s.student_id = ? AND s.scan_out_time IS NULL""",
        (student["student_id"],),
    ).fetchone()

    if active_session:
        # ---- SCAN OUT ----
        out_time = now_iso()
        duration = round((parse_iso(out_time) - parse_iso(active_session["scan_in_time"])).total_seconds() / 60.0)
        conn.execute(
            "UPDATE sessions SET scan_out_time = ?, duration_minutes = ? WHERE session_id = ?",
            (out_time, duration, active_session["session_id"]),
        )
        conn.execute(
            """UPDATE seats SET status = 'empty', current_student_id = NULL,
               current_session_id = NULL, group_id = NULL WHERE seat_id = ?""",
            (active_session["seat_id"],),
        )
        log_event(conn, "scan_out", f"{student['full_name']} left seat {active_session['seat_label']} after {duration} min")
        conn.commit()
        conn.close()
        return jsonify({
            "action": "scan_out",
            "name": student["full_name"],
            "seat": active_session["seat_label"],
            "duration_minutes": duration,
        })

    # ---- SCAN IN ----
    seat = allocate_single_seat(conn, student["department_id"])
    if not seat:
        conn.close()
        return jsonify({"action": "full", "message": "No seats available in your department"}), 409

    in_time = now_iso()
    cur = conn.execute(
        "INSERT INTO sessions (student_id, seat_id, scan_in_time) VALUES (?, ?, ?)",
        (student["student_id"], seat["seat_id"], in_time),
    )
    session_id = cur.lastrowid
    conn.execute(
        "UPDATE seats SET status='occupied', current_student_id=?, current_session_id=? WHERE seat_id=?",
        (student["student_id"], session_id, seat["seat_id"]),
    )
    log_event(conn, "scan_in", f"{student['full_name']} seated at {seat['seat_label']}")
    conn.commit()
    conn.close()
    return jsonify({
        "action": "scan_in",
        "name": student["full_name"],
        "seat": seat["seat_label"],
    })


@app.route("/api/group/submit", methods=["POST"])
def group_submit():
    """
    Body: {"uids": ["A1B2C3D4", "11223344", ...]}
    Allocates adjacent seats for a group scanned in via the hardware button.
    """
    data = request.get_json(silent=True) or {}
    uids = [u.strip().upper() for u in data.get("uids", []) if u.strip()]
    if not uids:
        return jsonify({"error": "No uids supplied"}), 400

    conn = get_db()
    students, errors = [], []
    for uid in uids:
        student = conn.execute("SELECT * FROM students WHERE nfc_uid = ?", (uid,)).fetchone()
        if not student:
            errors.append({"uid": uid, "reason": "not registered"})
            continue
        already_in = conn.execute(
            "SELECT 1 FROM sessions WHERE student_id = ? AND scan_out_time IS NULL",
            (student["student_id"],),
        ).fetchone()
        if already_in:
            errors.append({"uid": uid, "reason": f"{student['full_name']} already seated"})
            continue
        students.append(student)

    if not students:
        conn.close()
        return jsonify({"action": "group_failed", "errors": errors}), 409

    seats, was_adjacent = allocate_group_seats(conn, len(students), students[0]["department_id"])
    if not seats:
        conn.close()
        return jsonify({
            "action": "group_failed",
            "message": "Not enough free seats for the whole group",
            "errors": errors,
        }), 409

    group_id = str(uuid.uuid4())
    in_time = now_iso()
    assignments = []
    for student, seat in zip(students, seats):
        cur = conn.execute(
            "INSERT INTO sessions (student_id, seat_id, group_id, scan_in_time) VALUES (?,?,?,?)",
            (student["student_id"], seat["seat_id"], group_id, in_time),
        )
        conn.execute(
            """UPDATE seats SET status='occupied', current_student_id=?, current_session_id=?,
               group_id=? WHERE seat_id=?""",
            (student["student_id"], cur.lastrowid, group_id, seat["seat_id"]),
        )
        assignments.append({"name": student["full_name"], "seat": seat["seat_label"]})

    log_event(
        conn, "group_scan_in",
        f"Group of {len(students)} seated ({'adjacent' if was_adjacent else 'non-adjacent fallback'}): "
        + ", ".join(f"{a['name']}->{a['seat']}" for a in assignments),
    )
    conn.commit()
    conn.close()
    return jsonify({
        "action": "group_scan_in",
        "group_id": group_id,
        "assignments": assignments,
        "adjacent": was_adjacent,
        "errors": errors,
    })


# ------------------------------------------------------------------
# Dashboard-facing endpoints (public - just seat availability)
# ------------------------------------------------------------------
@app.route("/api/seats", methods=["GET"])
def get_seats():
    conn = get_db()
    rows = conn.execute(
        """SELECT seats.*, departments.department_name, departments.seat_prefix,
                  students.full_name AS student_name, students.register_number,
                  sessions.scan_in_time
           FROM seats
           JOIN departments ON departments.department_id = seats.department_id
           LEFT JOIN students ON students.student_id = seats.current_student_id
           LEFT JOIN sessions ON sessions.session_id = seats.current_session_id
           ORDER BY departments.seat_prefix, seats.row_num, seats.col_num"""
    ).fetchall()
    conn.close()

    now = datetime.utcnow()
    seats = [seat_row_to_dict(r, now) for r in rows]
    summary = {
        "total": len(seats),
        "empty": sum(1 for s in seats if s["status"] == "empty"),
        "occupied": sum(1 for s in seats if s["status"] == "occupied"),
        "overstay": sum(1 for s in seats if s["color"] == "orange"),
    }
    return jsonify({"seats": seats, "summary": summary, "server_time": now_iso()})


# ------------------------------------------------------------------
# Admin auth
# ------------------------------------------------------------------
@app.route("/api/admin/login", methods=["POST"])
def admin_login():
    data = request.get_json(silent=True) or {}
    username = data.get("username", "")
    password = data.get("password", "")

    conn = get_db()
    admin = conn.execute("SELECT * FROM admin_users WHERE username = ?", (username,)).fetchone()
    conn.close()

    if not admin or not check_password_hash(admin["password_hash"], password):
        return jsonify({"error": "Invalid credentials"}), 401

    session["admin_id"] = admin["admin_id"]
    session["username"] = admin["username"]
    return jsonify({"message": "Logged in", "username": admin["username"]})


@app.route("/api/admin/logout", methods=["POST"])
def admin_logout():
    session.clear()
    return jsonify({"message": "Logged out"})


@app.route("/api/admin/me", methods=["GET"])
def admin_me():
    if not session.get("admin_id"):
        return jsonify({"authenticated": False})
    return jsonify({"authenticated": True, "username": session.get("username")})


# ------------------------------------------------------------------
# Admin: students / NFC tag management
# ------------------------------------------------------------------
@app.route("/api/admin/departments", methods=["GET"])
@login_required
def list_departments():
    conn = get_db()
    rows = conn.execute("SELECT * FROM departments ORDER BY department_name").fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/admin/pending-scan", methods=["GET"])
@login_required
def pending_scan():
    """
    Polled by the admin panel while "Scan a new card" is active.
    Returns the most recent *unregistered* card tap (if any, and if it's
    still fresh) so the UID field can be filled in automatically instead
    of typed by hand. Pass ?since=<ISO timestamp> to only get taps that
    happened after a given moment (e.g. after the admin opened the panel).
    """
    uid = _last_unknown_scan["uid"]
    ts = _last_unknown_scan["ts"]
    if not uid or not ts:
        return jsonify({"uid": None})

    age_seconds = (datetime.utcnow() - parse_iso(ts)).total_seconds()
    if age_seconds > PENDING_SCAN_TTL_SECONDS:
        return jsonify({"uid": None})

    since = request.args.get("since")
    if since:
        try:
            if parse_iso(ts) <= parse_iso(since):
                return jsonify({"uid": None})
        except ValueError:
            pass

    return jsonify({"uid": uid, "ts": ts})


@app.route("/api/admin/pending-scan", methods=["DELETE"])
@login_required
def clear_pending_scan():
    """Called once the admin panel has consumed a detected tap, so the
    same card can't be picked up twice by a second admin tab."""
    _last_unknown_scan["uid"] = None
    _last_unknown_scan["ts"] = None
    return jsonify({"message": "Cleared"})


@app.route("/api/admin/students", methods=["GET"])
@login_required
def list_students():
    conn = get_db()
    rows = conn.execute(
        """SELECT students.*, departments.department_name FROM students
           JOIN departments ON departments.department_id = students.department_id
           ORDER BY students.created_at DESC"""
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/admin/students", methods=["POST"])
@login_required
def add_student():
    data = request.get_json(silent=True) or {}
    required = ["nfc_uid", "full_name", "register_number", "department_id", "gender"]
    missing = [f for f in required if not data.get(f)]
    if missing:
        return jsonify({"error": f"Missing fields: {', '.join(missing)}"}), 400

    conn = get_db()
    try:
        conn.execute(
            """INSERT INTO students (nfc_uid, full_name, register_number, department_id, gender)
               VALUES (?,?,?,?,?)""",
            (
                data["nfc_uid"].strip().upper(),
                data["full_name"].strip(),
                data["register_number"].strip(),
                data["department_id"],
                data["gender"],
            ),
        )
        log_event(conn, "student_added", f"{data['full_name']} ({data['register_number']}) linked to tag {data['nfc_uid']}")
        conn.commit()
    except Exception as e:
        conn.close()
        return jsonify({"error": f"Could not add student (duplicate UID or register number?): {e}"}), 409
    conn.close()
    return jsonify({"message": "Student added"}), 201


@app.route("/api/admin/students/<int:student_id>", methods=["DELETE"])
@login_required
def delete_student(student_id):
    """
    Remove a student and their NFC tag.

    Guarded so this can never leave a "ghost" seat behind (a seat still
    marked occupied by a student_id that no longer exists) and never
    crashes with a raw foreign-key error if the student has visit history:
      - if they're currently checked in, refuse and say so - the seat must
        be freed first (force-checkout, or have them tap out).
      - otherwise, their past session rows are removed along with them so
        the delete can't be blocked by the sessions.student_id FK.
    """
    conn = get_db()
    student = conn.execute("SELECT * FROM students WHERE student_id = ?", (student_id,)).fetchone()
    if not student:
        conn.close()
        return jsonify({"error": "Student not found"}), 404

    active_session = conn.execute(
        "SELECT 1 FROM sessions WHERE student_id = ? AND scan_out_time IS NULL", (student_id,)
    ).fetchone()
    if active_session:
        conn.close()
        return jsonify({
            "error": f"{student['full_name']} is currently checked in. Check them out before removing them."
        }), 409

    try:
        conn.execute("DELETE FROM sessions WHERE student_id = ?", (student_id,))
        conn.execute("DELETE FROM students WHERE student_id = ?", (student_id,))
        log_event(conn, "student_removed", f"{student['full_name']} ({student['register_number']}) removed")
        conn.commit()
    except Exception as e:
        conn.rollback()
        conn.close()
        return jsonify({"error": f"Could not remove student: {e}"}), 500
    conn.close()
    return jsonify({"message": "Student removed"})


@app.route("/api/admin/students/<int:student_id>", methods=["PUT"])
@login_required
def update_student(student_id):
    """Edit an existing student's details (name, register no., dept, gender, NFC tag)."""
    data = request.get_json(silent=True) or {}
    required = ["nfc_uid", "full_name", "register_number", "department_id", "gender"]
    missing = [f for f in required if not data.get(f)]
    if missing:
        return jsonify({"error": f"Missing fields: {', '.join(missing)}"}), 400

    conn = get_db()
    existing = conn.execute("SELECT * FROM students WHERE student_id = ?", (student_id,)).fetchone()
    if not existing:
        conn.close()
        return jsonify({"error": "Student not found"}), 404
    try:
        conn.execute(
            """UPDATE students SET nfc_uid=?, full_name=?, register_number=?,
               department_id=?, gender=? WHERE student_id=?""",
            (
                data["nfc_uid"].strip().upper(),
                data["full_name"].strip(),
                data["register_number"].strip(),
                data["department_id"],
                data["gender"],
                student_id,
            ),
        )
        log_event(conn, "student_updated", f"{data['full_name']} ({data['register_number']}) details updated")
        conn.commit()
    except Exception as e:
        conn.close()
        return jsonify({"error": f"Could not update student (duplicate UID or register number?): {e}"}), 409
    conn.close()
    return jsonify({"message": "Student updated"})


# ------------------------------------------------------------------
# Admin: active sessions monitor
# ------------------------------------------------------------------
@app.route("/api/admin/sessions/active", methods=["GET"])
@login_required
def active_sessions():
    conn = get_db()
    rows = conn.execute(
        """SELECT sessions.session_id, sessions.scan_in_time, sessions.group_id,
                  students.full_name, students.register_number, students.gender,
                  departments.department_name, seats.seat_label
           FROM sessions
           JOIN students ON students.student_id = sessions.student_id
           JOIN seats ON seats.seat_id = sessions.seat_id
           JOIN departments ON departments.department_id = students.department_id
           WHERE sessions.scan_out_time IS NULL
           ORDER BY sessions.scan_in_time"""
    ).fetchall()
    conn.close()

    now = datetime.utcnow()
    out = []
    for r in rows:
        d = dict(r)
        elapsed = (now - parse_iso(d["scan_in_time"])).total_seconds() / 60.0
        d["elapsed_minutes"] = round(elapsed, 1)
        d["overstay"] = elapsed >= OVERSTAY_MINUTES
        out.append(d)
    return jsonify(out)


@app.route("/api/admin/sessions/<int:session_id>/checkout", methods=["POST"])
@login_required
def force_checkout(session_id):
    """Admin override: manually scan a student out (e.g. they forgot to tap out)."""
    conn = get_db()
    active_session = conn.execute(
        """SELECT s.*, seats.seat_label, students.full_name FROM sessions s
           JOIN seats ON seats.seat_id = s.seat_id
           JOIN students ON students.student_id = s.student_id
           WHERE s.session_id = ? AND s.scan_out_time IS NULL""",
        (session_id,),
    ).fetchone()
    if not active_session:
        conn.close()
        return jsonify({"error": "No active session with that id"}), 404

    out_time = now_iso()
    duration = round((parse_iso(out_time) - parse_iso(active_session["scan_in_time"])).total_seconds() / 60.0)
    conn.execute(
        "UPDATE sessions SET scan_out_time = ?, duration_minutes = ?, was_auto_closed = 1 WHERE session_id = ?",
        (out_time, duration, session_id),
    )
    conn.execute(
        """UPDATE seats SET status = 'empty', current_student_id = NULL,
           current_session_id = NULL, group_id = NULL WHERE seat_id = ?""",
        (active_session["seat_id"],),
    )
    log_event(
        conn, "admin_checkout",
        f"Admin manually checked out {active_session['full_name']} from seat {active_session['seat_label']} "
        f"after {duration} min (by @{session.get('username')})",
    )
    conn.commit()
    conn.close()
    return jsonify({"message": "Checked out", "name": active_session["full_name"], "seat": active_session["seat_label"]})


# ------------------------------------------------------------------
# Admin: recent activity feed
# ------------------------------------------------------------------
@app.route("/api/admin/logs", methods=["GET"])
@login_required
def recent_logs():
    limit = request.args.get("limit", default=25, type=int)
    limit = max(1, min(limit, 100))
    conn = get_db()
    rows = conn.execute(
        "SELECT log_id, event_type, description, created_at FROM system_logs ORDER BY log_id DESC LIMIT ?",
        (limit,),
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


# ------------------------------------------------------------------
# Analytics
# ------------------------------------------------------------------
@app.route("/api/analytics/peak-hours", methods=["GET"])
@login_required
def peak_hours():
    conn = get_db()
    rows = conn.execute("SELECT scan_in_time FROM sessions").fetchall()
    conn.close()
    buckets = [0] * 24
    for r in rows:
        hour = parse_iso(r["scan_in_time"]).hour
        buckets[hour] += 1
    return jsonify({"labels": [f"{h:02d}:00" for h in range(24)], "counts": buckets})


@app.route("/api/analytics/department-attendance", methods=["GET"])
@login_required
def department_attendance():
    conn = get_db()
    rows = conn.execute(
        """SELECT departments.department_name, COUNT(sessions.session_id) AS visits
           FROM sessions
           JOIN students ON students.student_id = sessions.student_id
           JOIN departments ON departments.department_id = students.department_id
           GROUP BY departments.department_name"""
    ).fetchall()
    conn.close()
    return jsonify({"labels": [r["department_name"] for r in rows], "counts": [r["visits"] for r in rows]})


@app.route("/api/analytics/today-summary", methods=["GET"])
@login_required
def today_summary():
    """Quick-glance stat strip: today's check-ins, currently active, avg
    session length today (completed sessions only), and live occupancy %."""
    conn = get_db()
    today_prefix = datetime.utcnow().strftime("%Y-%m-%d")

    checkins_today = conn.execute(
        "SELECT COUNT(*) c FROM sessions WHERE scan_in_time LIKE ?", (f"{today_prefix}%",)
    ).fetchone()["c"]

    active_now = conn.execute(
        "SELECT COUNT(*) c FROM sessions WHERE scan_out_time IS NULL"
    ).fetchone()["c"]

    avg_duration = conn.execute(
        """SELECT AVG(duration_minutes) a FROM sessions
           WHERE scan_out_time IS NOT NULL AND scan_in_time LIKE ?""",
        (f"{today_prefix}%",),
    ).fetchone()["a"]

    seat_counts = conn.execute(
        "SELECT status, COUNT(*) c FROM seats GROUP BY status"
    ).fetchall()
    conn.close()

    total_seats = sum(r["c"] for r in seat_counts)
    occupied_seats = sum(r["c"] for r in seat_counts if r["status"] == "occupied")
    occupancy_rate = round((occupied_seats / total_seats) * 100, 1) if total_seats else 0

    return jsonify({
        "checkins_today": checkins_today,
        "active_now": active_now,
        "avg_duration_minutes": round(avg_duration, 1) if avg_duration else 0,
        "occupancy_rate": occupancy_rate,
    })


# ------------------------------------------------------------------
# Auto-reset / Night Sweep
# ------------------------------------------------------------------
def run_night_sweep():
    conn = get_db()
    active = conn.execute("SELECT * FROM sessions WHERE scan_out_time IS NULL").fetchall()
    out_time = now_iso()
    for s in active:
        duration = round((parse_iso(out_time) - parse_iso(s["scan_in_time"])).total_seconds() / 60.0)
        conn.execute(
            "UPDATE sessions SET scan_out_time=?, duration_minutes=?, was_auto_closed=1 WHERE session_id=?",
            (out_time, duration, s["session_id"]),
        )
    conn.execute("UPDATE seats SET status='empty', current_student_id=NULL, current_session_id=NULL, group_id=NULL")
    log_event(conn, "night_sweep", f"Auto-closed {len(active)} active session(s) and cleared all seats")
    conn.commit()
    conn.close()
    print(f"[night sweep] cleared {len(active)} session(s) at {out_time}")


def start_scheduler():
    from apscheduler.schedulers.background import BackgroundScheduler
    scheduler = BackgroundScheduler(daemon=True)
    scheduler.add_job(run_night_sweep, "cron", hour=NIGHT_SWEEP_HOUR, minute=NIGHT_SWEEP_MINUTE)
    scheduler.start()
    return scheduler


# ------------------------------------------------------------------
# Static dashboard files (index.html, admin.html, css/, js/)
# ------------------------------------------------------------------
@app.route("/")
def dashboard_home():
    return app.send_static_file("index.html")


@app.route("/admin.html")
def dashboard_admin():
    return app.send_static_file("admin.html")


if __name__ == "__main__":
    init_db()
    start_scheduler()
    app.run(host="0.0.0.0", port=5000, debug=True, use_reloader=False)
