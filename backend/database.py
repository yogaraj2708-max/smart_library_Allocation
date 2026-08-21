"""
database.py
-----------
SQLite data layer for the Smart Library backend.

Uses SQLite so the whole system runs with zero external setup
(no MySQL server needed) while mirroring database/schema.sql.
Swap `get_db()` for a MySQL connector (e.g. PyMySQL) in production
if you want to point at the schema.sql file directly - the table
shapes and column names are identical.
"""

import sqlite3
from datetime import datetime
from pathlib import Path
from werkzeug.security import generate_password_hash

DB_PATH = Path(__file__).parent / "library.db"


def get_db():
    # NOTE: no detect_types/PARSE_DECLTYPES here - all datetimes are stored
    # as our own ISO-8601 strings (see app.py::now_iso/parse_iso) and parsed
    # manually. Letting sqlite3 auto-parse "TIMESTAMP" columns conflicts with
    # that format and raises ValueError on read.
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


SCHEMA = """
CREATE TABLE IF NOT EXISTS departments (
    department_id   INTEGER PRIMARY KEY AUTOINCREMENT,
    department_name TEXT NOT NULL UNIQUE,
    seat_prefix     TEXT NOT NULL UNIQUE,
    total_seats     INTEGER NOT NULL DEFAULT 10
);

CREATE TABLE IF NOT EXISTS students (
    student_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    nfc_uid         TEXT NOT NULL UNIQUE,
    full_name       TEXT NOT NULL,
    register_number TEXT NOT NULL UNIQUE,
    department_id   INTEGER NOT NULL,
    gender          TEXT CHECK(gender IN ('Male','Female','Other')) NOT NULL,
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (department_id) REFERENCES departments(department_id)
);

CREATE TABLE IF NOT EXISTS seats (
    seat_id             INTEGER PRIMARY KEY AUTOINCREMENT,
    seat_label          TEXT NOT NULL UNIQUE,
    department_id       INTEGER NOT NULL,
    row_num             INTEGER NOT NULL,
    col_num              INTEGER NOT NULL,
    status               TEXT CHECK(status IN ('empty','occupied')) NOT NULL DEFAULT 'empty',
    current_student_id  INTEGER DEFAULT NULL,
    current_session_id  INTEGER DEFAULT NULL,
    group_id             TEXT DEFAULT NULL,
    FOREIGN KEY (department_id) REFERENCES departments(department_id),
    FOREIGN KEY (current_student_id) REFERENCES students(student_id)
);

CREATE TABLE IF NOT EXISTS sessions (
    session_id       INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id       INTEGER NOT NULL,
    seat_id          INTEGER NOT NULL,
    group_id         TEXT DEFAULT NULL,
    scan_in_time     TIMESTAMP NOT NULL,
    scan_out_time    TIMESTAMP DEFAULT NULL,
    duration_minutes INTEGER DEFAULT NULL,
    was_auto_closed  INTEGER DEFAULT 0,
    FOREIGN KEY (student_id) REFERENCES students(student_id),
    FOREIGN KEY (seat_id) REFERENCES seats(seat_id)
);

CREATE TABLE IF NOT EXISTS admin_users (
    admin_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_logs (
    log_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type  TEXT,
    description TEXT,
    created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
"""


def log_event(conn, event_type, description):
    conn.execute(
        "INSERT INTO system_logs (event_type, description) VALUES (?, ?)",
        (event_type, description),
    )


def init_db():
    """Create tables (if missing) and seed demo data on first run."""
    is_first_run = not DB_PATH.exists()
    conn = get_db()
    conn.executescript(SCHEMA)

    # Seed only if empty, so re-running the app never wipes real data
    dept_count = conn.execute("SELECT COUNT(*) c FROM departments").fetchone()["c"]
    if dept_count == 0:
        conn.executemany(
            "INSERT INTO departments (department_name, seat_prefix, total_seats) VALUES (?,?,?)",
            [
                ("Computer Science", "A", 10),
                ("Electronics & Communication", "B", 10),
            ],
        )
        conn.commit()

        depts = {r["seat_prefix"]: r["department_id"] for r in conn.execute("SELECT * FROM departments")}
        seats = []
        for prefix, dept_id in depts.items():
            for i in range(1, 11):
                row = 1 if i <= 5 else 2
                col = i if i <= 5 else i - 5
                seats.append((f"{prefix}{i}", dept_id, row, col))
        conn.executemany(
            "INSERT INTO seats (seat_label, department_id, row_num, col_num) VALUES (?,?,?,?)",
            seats,
        )

        # NOTE: intentionally no demo students are seeded here.
        # Earlier versions inserted 4 fake students (Ananya Rao, Karthik Iyer,
        # Divya Menon, Rahul Nair) on first run, which showed up in the admin
        # panel and looked like "people who were never registered". Only the
        # department/seat layout is seeded now - register real students via
        # the admin panel (tap a card, fill in their details).

    admin_count = conn.execute("SELECT COUNT(*) c FROM admin_users").fetchone()["c"]
    if admin_count == 0:
        conn.execute(
            "INSERT INTO admin_users (username, password_hash) VALUES (?, ?)",
            ("admin", generate_password_hash("admin123")),
        )

    if is_first_run:
        log_event(conn, "system_init", "Database created and seeded with demo data")

    conn.commit()
    conn.close()
