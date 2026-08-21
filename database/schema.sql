-- ============================================================
-- Smart Library Seating Allocation System
-- Database Schema (MySQL 8+ / MariaDB compatible)
-- A near-identical schema is auto-created in SQLite by
-- backend/database.py for zero-config local development.
-- ============================================================

CREATE DATABASE IF NOT EXISTS smart_library;
USE smart_library;

-- ------------------------------------------------------------
-- Departments: defines the seat "block" each department owns
-- e.g. CSE -> prefix 'A', ECE -> prefix 'B'
-- ------------------------------------------------------------
CREATE TABLE departments (
    department_id   INT AUTO_INCREMENT PRIMARY KEY,
    department_name VARCHAR(100) NOT NULL UNIQUE,
    seat_prefix     VARCHAR(5)   NOT NULL UNIQUE,
    total_seats     INT          NOT NULL DEFAULT 10
);

-- ------------------------------------------------------------
-- Students: one row per NFC card holder
-- ------------------------------------------------------------
CREATE TABLE students (
    student_id      INT AUTO_INCREMENT PRIMARY KEY,
    nfc_uid         VARCHAR(50)  NOT NULL UNIQUE,
    full_name       VARCHAR(150) NOT NULL,
    register_number VARCHAR(50)  NOT NULL UNIQUE,
    department_id   INT          NOT NULL,
    gender          ENUM('Male','Female','Other') NOT NULL,
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (department_id) REFERENCES departments(department_id)
);

-- ------------------------------------------------------------
-- Seats: the physical/virtual seat map
-- row_num / col_num drive the visual grid on the dashboard
-- ------------------------------------------------------------
CREATE TABLE seats (
    seat_id             INT AUTO_INCREMENT PRIMARY KEY,
    seat_label          VARCHAR(10) NOT NULL UNIQUE,   -- A1, A2, B1 ...
    department_id       INT NOT NULL,
    row_num             INT NOT NULL,
    col_num             INT NOT NULL,
    status              ENUM('empty','occupied') NOT NULL DEFAULT 'empty',
    current_student_id  INT DEFAULT NULL,
    current_session_id  INT DEFAULT NULL,
    group_id            VARCHAR(36) DEFAULT NULL,
    FOREIGN KEY (department_id) REFERENCES departments(department_id),
    FOREIGN KEY (current_student_id) REFERENCES students(student_id)
);

-- ------------------------------------------------------------
-- Sessions: every scan-in/scan-out pair. Historical + active.
-- ------------------------------------------------------------
CREATE TABLE sessions (
    session_id       INT AUTO_INCREMENT PRIMARY KEY,
    student_id       INT NOT NULL,
    seat_id          INT NOT NULL,
    group_id         VARCHAR(36) DEFAULT NULL,
    scan_in_time     DATETIME NOT NULL,
    scan_out_time    DATETIME DEFAULT NULL,
    duration_minutes INT DEFAULT NULL,
    was_auto_closed  BOOLEAN DEFAULT FALSE,       -- true if closed by the midnight sweep
    FOREIGN KEY (student_id) REFERENCES students(student_id),
    FOREIGN KEY (seat_id) REFERENCES seats(seat_id)
);

-- ------------------------------------------------------------
-- Admin users for the dashboard admin panel
-- ------------------------------------------------------------
CREATE TABLE admin_users (
    admin_id      INT AUTO_INCREMENT PRIMARY KEY,
    username      VARCHAR(50) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL
);

-- ------------------------------------------------------------
-- System event log (auto-reset sweeps, group allocations, errors)
-- ------------------------------------------------------------
CREATE TABLE system_logs (
    log_id      INT AUTO_INCREMENT PRIMARY KEY,
    event_type  VARCHAR(50),
    description TEXT,
    created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Helpful indexes for the polling endpoints
CREATE INDEX idx_seats_status ON seats(status);
CREATE INDEX idx_sessions_active ON sessions(scan_out_time);
CREATE INDEX idx_students_uid ON students(nfc_uid);

-- ============================================================
-- SEED DATA (demo: 2 departments, 10 seats each)
-- ============================================================
INSERT INTO departments (department_name, seat_prefix, total_seats) VALUES
    ('Computer Science', 'A', 10),
    ('Electronics & Communication', 'B', 10);

-- Generate seats A1-A10 (2 rows x 5 cols) and B1-B10
INSERT INTO seats (seat_label, department_id, row_num, col_num) VALUES
    ('A1', 1, 1, 1), ('A2', 1, 1, 2), ('A3', 1, 1, 3), ('A4', 1, 1, 4), ('A5', 1, 1, 5),
    ('A6', 1, 2, 1), ('A7', 1, 2, 2), ('A8', 1, 2, 3), ('A9', 1, 2, 4), ('A10', 1, 2, 5),
    ('B1', 2, 1, 1), ('B2', 2, 1, 2), ('B3', 2, 1, 3), ('B4', 2, 1, 4), ('B5', 2, 1, 5),
    ('B6', 2, 2, 1), ('B7', 2, 2, 2), ('B8', 2, 2, 3), ('B9', 2, 2, 4), ('B10', 2, 2, 5);

-- Sample students (replace nfc_uid with real tag UIDs read from your MFRC522)
INSERT INTO students (nfc_uid, full_name, register_number, department_id, gender) VALUES
    ('A1B2C3D4', 'Ananya Rao',    'CSE2023001', 1, 'Female'),
    ('E5F6A7B8', 'Karthik Iyer',  'CSE2023002', 1, 'Male'),
    ('11223344', 'Divya Menon',   'ECE2023001', 2, 'Female'),
    ('55667788', 'Rahul Nair',    'ECE2023002', 2, 'Male');

-- Default admin login -> username: admin / password: admin123
-- (password_hash below is a placeholder; backend/database.py generates
--  a real werkzeug hash automatically on first run instead)
INSERT INTO admin_users (username, password_hash) VALUES
    ('admin', 'REPLACED_AT_RUNTIME_BY_BACKEND');
