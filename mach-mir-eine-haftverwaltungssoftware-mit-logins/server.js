const path = require("path");
const dns = require("dns");
const express = require("express");
const cookieSession = require("cookie-session");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;
const ROLE_OPTIONS = ["Vollzugsbeamter", "SGJ", "Direktor", "U-Haft", "DEZ.Leitung", "DEZ.Stv.Leitung", "Admin"];
const DATABASE_URL = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || process.env.SUPABASE_DB_URL;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const ALLOWED_ATTACHMENT_MIME = new Set(["application/pdf", "image/png"]);
const MAX_TIMER_MINUTES = 7 * 24 * 60;

dns.setDefaultResultOrder("ipv4first");

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL ? { rejectUnauthorized: false } : false,
  family: 4
});

let initPromise = null;
let cleanupInFlight = null;
const PASSWORD_CHANGE_ALLOWED_PATHS = new Set(["/api/me", "/api/logout", "/api/password/change"]);

function configError() {
  return !DATABASE_URL
    ? "DATABASE_URL (oder NEON_DATABASE_URL) fehlt. Bitte in Netlify/Umgebung setzen."
    : null;
}

async function query(text, params = []) {
  return pool.query(text, params);
}

async function initDb() {
  if (configError()) return;

  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role_label TEXT NOT NULL CHECK (role_label IN ('Vollzugsbeamter','SGJ','Direktor','U-Haft','DEZ.Leitung','DEZ.Stv.Leitung','Admin')),
      dienstnummer TEXT NOT NULL,
      security_clearance INTEGER NOT NULL CHECK (security_clearance BETWEEN 1 AND 4),
      force_password_change BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_label_check;
  `);

  await syncUsersToCurrentSchema();

  await query(`
    ALTER TABLE users
    ADD CONSTRAINT users_role_label_check
    CHECK (role_label IN ('Vollzugsbeamter','SGJ','Direktor','U-Haft','DEZ.Leitung','DEZ.Stv.Leitung','Admin'));
  `);

  await query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS force_password_change BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS cases (
      id BIGSERIAL PRIMARY KEY,
      aktenzeichen TEXT NOT NULL UNIQUE,
      person_name TEXT NOT NULL,
      status TEXT NOT NULL,
      security_level INTEGER NOT NULL CHECK (security_level BETWEEN 1 AND 4),
      detention_source TEXT NOT NULL CHECK (detention_source IN ('U-Haft','Landespolizei','SG')),
      cell_number INTEGER NULL CHECK (cell_number BETWEEN 1 AND 10),
      inmate_info TEXT NOT NULL DEFAULT '',
      case_notes TEXT NOT NULL DEFAULT '',
      detention_timer_total_seconds INTEGER NOT NULL DEFAULT 0 CHECK (detention_timer_total_seconds >= 0),
      detention_timer_remaining_seconds INTEGER NOT NULL DEFAULT 0 CHECK (detention_timer_remaining_seconds >= 0),
      detention_timer_running BOOLEAN NOT NULL DEFAULT FALSE,
      detention_timer_last_started_at TIMESTAMPTZ NULL,
      created_by BIGINT NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS cell_number INTEGER NULL;
  `);
  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS detention_timer_total_seconds INTEGER NOT NULL DEFAULT 0;
  `);
  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS inmate_info TEXT NOT NULL DEFAULT '';
  `);
  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS case_notes TEXT NOT NULL DEFAULT '';
  `);
  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS detention_timer_remaining_seconds INTEGER NOT NULL DEFAULT 0;
  `);
  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS detention_timer_running BOOLEAN NOT NULL DEFAULT FALSE;
  `);
  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS detention_timer_last_started_at TIMESTAMPTZ NULL;
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS log_entries (
      id BIGSERIAL PRIMARY KEY,
      case_id BIGINT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      channel TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('info','warnung','kritisch')),
      message TEXT NOT NULL,
      created_by BIGINT NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS transports (
      id BIGSERIAL PRIMARY KEY,
      case_id BIGINT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      from_location TEXT NOT NULL,
      to_location TEXT NOT NULL,
      transport_type TEXT NOT NULL CHECK (transport_type IN ('U-Haft','Landespolizei','SG')),
      status TEXT NOT NULL CHECK (status IN ('geplant','unterwegs','abgeschlossen')),
      scheduled_at TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_by BIGINT NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS early_releases (
      id BIGSERIAL PRIMARY KEY,
      case_id BIGINT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      decision_date TEXT NOT NULL,
      reason TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      actor_dienstnummer TEXT NOT NULL,
      created_by BIGINT NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS case_attachments (
      id BIGSERIAL PRIMARY KEY,
      case_id BIGINT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL CHECK (mime_type IN ('application/pdf','image/png')),
      file_data BYTEA NOT NULL,
      file_size INTEGER NOT NULL CHECK (file_size > 0 AND file_size <= 10485760),
      created_by BIGINT NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

}

async function syncUsersToCurrentSchema() {
  await query(`
    UPDATE users
    SET role_label = 'DEZ.Leitung'
    WHERE role_label IN ('DEZ Leitung', 'DEZ-Leitung', 'Dez.Leitung');
  `);

  await query(`
    UPDATE users
    SET role_label = 'DEZ.Stv.Leitung'
    WHERE role_label IN ('DEZ Stv Leitung', 'DEZ-Stv-Leitung', 'DEZ.Stv Leitung', 'Dez.Stv.Leitung');
  `);

  await query(`
    UPDATE users
    SET role_label = 'U-Haft'
    WHERE role_label IN ('U Haft', 'UHaft', 'UHAFT');
  `);

  await query(`
    UPDATE users
    SET role_label = 'Vollzugsbeamter'
    WHERE role_label NOT IN ('Vollzugsbeamter','SGJ','Direktor','U-Haft','DEZ.Leitung','DEZ.Stv.Leitung','Admin');
  `);

  await query(`
    UPDATE users
    SET username = 'DEZ.Leitung'
    WHERE username = 'dez-leitung'
      AND NOT EXISTS (SELECT 1 FROM users u2 WHERE u2.username = 'DEZ.Leitung');
  `);

  await query(`
    UPDATE users
    SET username = 'DEZ.Stv.Leitung'
    WHERE username = 'dez-stv-leitung'
      AND NOT EXISTS (SELECT 1 FROM users u2 WHERE u2.username = 'DEZ.Stv.Leitung');
  `);
}

function ensureInit() {
  if (!initPromise) initPromise = initDb();
  return initPromise;
}

function normalizeTransportOrigin(value) {
  if (!value) return value;
  const raw = String(value).trim();
  const low = raw.toLowerCase();
  if (low === "sg") return "SG";
  if (low.includes("just")) return "SG";
  return raw;
}

function formatTransportOrigin(value) {
  if (value === "SG") return "Justivollzugsanstallt Köln";
  return value;
}

function calcRemainingSeconds(row) {
  const baseRemaining = Number(row.detention_timer_remaining_seconds || 0);
  if (!row.detention_timer_running || !row.detention_timer_last_started_at) return Math.max(0, baseRemaining);
  const elapsed = Math.floor((Date.now() - new Date(row.detention_timer_last_started_at).getTime()) / 1000);
  return Math.max(0, baseRemaining - Math.max(0, elapsed));
}

function timerStateFromRow(row) {
  const total = Number(row.detention_timer_total_seconds || 0);
  const remaining = calcRemainingSeconds(row);
  let status = "nicht-gesetzt";
  if (total > 0 && remaining <= 0) status = "abgelaufen";
  else if (total > 0 && row.detention_timer_running) status = "laeuft";
  else if (total > 0) status = "pausiert";

  return {
    timer_total_seconds: total,
    timer_remaining_seconds: remaining,
    timer_running: !!row.detention_timer_running,
    timer_status: status
  };
}

async function cleanupExpiredCases() {
  if (cleanupInFlight) return cleanupInFlight;
  cleanupInFlight = (async () => {
    const expired = await query(
      `
      SELECT id
      FROM cases
      WHERE detention_timer_total_seconds > 0
        AND (
          detention_timer_remaining_seconds <= 0
          OR (
            detention_timer_running = TRUE
            AND detention_timer_last_started_at IS NOT NULL
            AND detention_timer_remaining_seconds
                - GREATEST(FLOOR(EXTRACT(EPOCH FROM (NOW() - detention_timer_last_started_at)))::INT, 0) <= 0
          )
        )
    `
    );
    const ids = expired.rows.map((r) => Number(r.id));
    if (ids.length === 0) return;
    await query("DELETE FROM cases WHERE id = ANY($1::BIGINT[])", [ids]);
  })()
    .catch((err) => {
      console.error("Timer-Cleanup fehlgeschlagen:", err.message);
    })
    .finally(() => {
      cleanupInFlight = null;
    });
  return cleanupInFlight;
}

function isAdmin(user) {
  return user && user.role === "Admin";
}

function canAccessSecurity(user, level) {
  if (isAdmin(user)) return true;
  return Number(level) <= Number(user.securityClearance || 1);
}

async function generateAktenzeichen() {
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const base = `AK-${yy}${mm}${dd}`;

  for (let i = 0; i < 200; i += 1) {
    const suffix = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    const candidate = `${base}-${suffix}`;
    const exists = await query("SELECT 1 FROM cases WHERE aktenzeichen = $1", [candidate]);
    if (exists.rowCount === 0) return candidate;
  }
  throw new Error("Aktenzeichen konnte nicht erzeugt werden.");
}

async function loadCase(caseId) {
  const result = await query("SELECT id, aktenzeichen, security_level FROM cases WHERE id = $1", [caseId]);
  return result.rows[0] || null;
}

async function ensureCaseAccess(user, caseId) {
  const c = await loadCase(caseId);
  if (!c) return { ok: false, status: 404, error: "Akte nicht gefunden." };
  if (!canAccessSecurity(user, c.security_level)) {
    return { ok: false, status: 403, error: "Keine Berechtigung fuer diese Sicherheitsstufe." };
  }
  return { ok: true, caseRow: c };
}

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function mapSessionUser(userRow) {
  return {
    id: userRow.id,
    username: userRow.username,
    fullName: userRow.full_name,
    role: userRow.role_label,
    dienstnummer: userRow.dienstnummer,
    securityClearance: Number(userRow.security_clearance),
    forcePasswordChange: !!userRow.force_password_change
  };
}

function generateOneTimePassword() {
  return crypto.randomBytes(7).toString("base64url");
}

app.use(express.json({ limit: "16mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));
app.use(
  cookieSession({
    name: "haft_session",
    keys: [process.env.SESSION_SECRET || "haftverwaltung-session-secret"],
    maxAge: 1000 * 60 * 60 * 8,
    httpOnly: true,
    sameSite: "lax"
  })
);
app.use(express.static(path.join(__dirname, "public")));

const auth = wrap(async (req, res, next) => {
  await ensureInit();
  if (configError()) return res.status(500).json({ error: configError() });
  await cleanupExpiredCases();
  if (!req.session.user) return res.status(401).json({ error: "Nicht angemeldet." });
  if (req.session.user.forcePasswordChange && !PASSWORD_CHANGE_ALLOWED_PATHS.has(req.path)) {
    return res.status(403).json({ error: "Bitte zuerst das Einmal-Passwort in ein neues Passwort aendern." });
  }
  next();
});

const requireAdmin = (req, res, next) => {
  if (!isAdmin(req.session.user)) return res.status(403).json({ error: "Nur Admin darf diese Aktion ausfuehren." });
  next();
};

app.post(
  "/api/login",
  wrap(async (req, res) => {
    await ensureInit();
    if (configError()) return res.status(500).json({ error: configError() });

    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");
    if (!username || !password) return res.status(400).json({ error: "Username und Passwort sind erforderlich." });

    const userRes = await query(
      `
      SELECT id, username, password_hash, full_name, role_label, dienstnummer, security_clearance, force_password_change
      FROM users WHERE username = $1
    `,
      [username]
    );
    const user = userRes.rows[0];
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: "Ungueltige Zugangsdaten." });
    }

    req.session.user = mapSessionUser(user);
    res.json({ user: req.session.user });
  })
);

app.post(
  "/api/password/change",
  auth,
  wrap(async (req, res) => {
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: "Aktuelles und neues Passwort sind erforderlich." });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: "Neues Passwort muss mindestens 6 Zeichen haben." });
    }

    const userId = Number(req.session.user.id);
    const dbUser = await query(
      `
      SELECT id, username, password_hash, full_name, role_label, dienstnummer, security_clearance, force_password_change
      FROM users
      WHERE id = $1
    `,
      [userId]
    );
    const user = dbUser.rows[0];
    if (!user || !bcrypt.compareSync(currentPassword, user.password_hash)) {
      return res.status(401).json({ error: "Aktuelles Passwort ist falsch." });
    }
    if (bcrypt.compareSync(newPassword, user.password_hash)) {
      return res.status(400).json({ error: "Neues Passwort darf nicht identisch sein." });
    }

    await query(
      `
      UPDATE users
      SET password_hash = $2, force_password_change = FALSE
      WHERE id = $1
    `,
      [userId, bcrypt.hashSync(newPassword, 10)]
    );

    user.force_password_change = false;
    req.session.user = mapSessionUser(user);
    res.json({ ok: true, user: req.session.user });
  })
);

app.post("/api/logout", auth, (req, res) => {
  req.session = null;
  res.json({ ok: true });
});

app.get("/api/me", wrap(async (req, res) => {
  await ensureInit();
  if (configError()) return res.status(500).json({ error: configError() });
  res.json({ user: req.session.user || null });
}));

app.get(
  "/api/dashboard",
  auth,
  wrap(async (req, res) => {
    const maxLevel = Number(req.session.user.securityClearance || 1);
    const statsRes = await query(
      `
      SELECT
        (SELECT COUNT(*) FROM cases WHERE security_level <= $1) AS cases_total,
        (SELECT COUNT(*) FROM transports t JOIN cases c ON c.id = t.case_id WHERE c.security_level <= $1 AND t.status != 'abgeschlossen') AS transports_open,
        (SELECT COUNT(*) FROM log_entries l JOIN cases c ON c.id = l.case_id WHERE c.security_level <= $1) AS logs_total,
        (SELECT COUNT(*) FROM early_releases e JOIN cases c ON c.id = e.case_id WHERE c.security_level <= $1) AS releases_total
    `,
      [maxLevel]
    );

    const logsRes = await query(
      `
      SELECT l.id, l.channel, l.level, l.message, l.created_at, c.aktenzeichen
      FROM log_entries l
      JOIN cases c ON c.id = l.case_id
      WHERE c.security_level <= $1
      ORDER BY l.id DESC
      LIMIT 8
    `,
      [maxLevel]
    );

    const casesRes = await query(
      `
      SELECT c.id, c.aktenzeichen, c.person_name, c.status, c.created_at
      FROM cases c
      WHERE c.security_level <= $1
      ORDER BY c.id DESC
      LIMIT 8
    `,
      [maxLevel]
    );

    const transportsRes = await query(
      `
      SELECT t.id, t.scheduled_at, t.status, t.created_at, c.aktenzeichen
      FROM transports t
      JOIN cases c ON c.id = t.case_id
      WHERE c.security_level <= $1
      ORDER BY t.id DESC
      LIMIT 8
    `,
      [maxLevel]
    );

    const releasesRes = await query(
      `
      SELECT e.id, e.decision_date, e.actor_name, e.actor_role, e.created_at, c.aktenzeichen
      FROM early_releases e
      JOIN cases c ON c.id = e.case_id
      WHERE c.security_level <= $1
      ORDER BY e.id DESC
      LIMIT 8
    `,
      [maxLevel]
    );

    res.json({
      stats: statsRes.rows[0],
      latestLogs: logsRes.rows,
      latestCases: casesRes.rows,
      latestTransports: transportsRes.rows,
      latestReleases: releasesRes.rows
    });
  })
);

app.get(
  "/api/cases",
  auth,
  wrap(async (req, res) => {
    const maxLevel = Number(req.session.user.securityClearance || 1);
    const rows = await query(
      `
      SELECT c.*, u.full_name AS created_by_name
      FROM cases c
      JOIN users u ON u.id = c.created_by
      WHERE c.security_level <= $1
      ORDER BY c.id DESC
    `,
      [maxLevel]
    );
    rows.rows.forEach((r) => {
      r.detention_source = formatTransportOrigin(r.detention_source);
      Object.assign(r, timerStateFromRow(r));
    });
    res.json(rows.rows);
  })
);

app.post(
  "/api/cases",
  auth,
  wrap(async (req, res) => {
    const user = req.session.user;
    const personName = String(req.body.personName || "").trim();
    const status = String(req.body.status || "").trim();
    const securityLevel = Number(req.body.securityLevel);
    const detentionSource = normalizeTransportOrigin(req.body.detentionSource);
    const cellNumberRaw = req.body.cellNumber;
    const cellNumber = cellNumberRaw === undefined || cellNumberRaw === null || String(cellNumberRaw).trim() === ""
      ? null
      : Number(cellNumberRaw);
    const inmateInfo = String(req.body.inmateInfo || "").trim();
    const caseNotes = String(req.body.caseNotes || "").trim();

    const missing = [];
    if (!personName) missing.push("Name Person");
    if (!status) missing.push("Status");
    if (![1, 2, 3, 4].includes(securityLevel)) missing.push("Sicherheitsstufe");
    if (!detentionSource) missing.push("Herkunft");
    if (detentionSource === "U-Haft" && ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10].includes(cellNumber)) {
      missing.push("Zelle (1-10)");
    }
    if (missing.length > 0) return res.status(400).json({ error: `Bitte ausfuellen: ${missing.join(", ")}` });
    if (!canAccessSecurity(user, securityLevel)) {
      return res.status(403).json({ error: "Keine Berechtigung fuer diese Sicherheitsstufe." });
    }

    const aktenzeichen = await generateAktenzeichen();
    try {
      const result = await query(
        `
        INSERT INTO cases (aktenzeichen, person_name, status, security_level, detention_source, cell_number, inmate_info, case_notes, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING id
      `,
        [
          aktenzeichen,
          personName,
          status,
          securityLevel,
          detentionSource,
          detentionSource === "U-Haft" ? cellNumber : null,
          inmateInfo,
          caseNotes,
          user.id
        ]
      );
      res.json({ id: result.rows[0].id, aktenzeichen });
    } catch (err) {
      if (String(err.message || "").includes("unique")) {
        return res.status(400).json({ error: "Akte konnte nicht gespeichert werden (Aktenzeichen bereits vorhanden)." });
      }
      if (String(err.message || "").includes("check")) {
        return res.status(400).json({ error: "Akte konnte nicht gespeichert werden (ungueltige Quelle oder Sicherheitsstufe)." });
      }
      res.status(400).json({ error: "Akte konnte nicht gespeichert werden." });
    }
  })
);

app.put(
  "/api/cases/:id",
  auth,
  wrap(async (req, res) => {
    const caseId = Number(req.params.id);
    if (!caseId) return res.status(400).json({ error: "Ungueltige Akten-ID." });
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const personName = String(req.body.personName || "").trim();
    const status = String(req.body.status || "").trim();
    const securityLevel = Number(req.body.securityLevel);
    const detentionSource = normalizeTransportOrigin(req.body.detentionSource);
    const cellNumberRaw = req.body.cellNumber;
    const cellNumber = cellNumberRaw === undefined || cellNumberRaw === null || String(cellNumberRaw).trim() === ""
      ? null
      : Number(cellNumberRaw);
    const inmateInfo = String(req.body.inmateInfo || "").trim();
    const caseNotes = String(req.body.caseNotes || "").trim();

    const missing = [];
    if (!personName) missing.push("Name Person");
    if (!status) missing.push("Status");
    if (![1, 2, 3, 4].includes(securityLevel)) missing.push("Sicherheitsstufe");
    if (!detentionSource) missing.push("Herkunft");
    if (detentionSource === "U-Haft" && ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10].includes(cellNumber)) {
      missing.push("Zelle (1-10)");
    }
    if (missing.length > 0) return res.status(400).json({ error: `Bitte ausfuellen: ${missing.join(", ")}` });
    if (!canAccessSecurity(req.session.user, securityLevel)) {
      return res.status(403).json({ error: "Keine Berechtigung fuer diese Sicherheitsstufe." });
    }

    await query(
      `
      UPDATE cases
      SET person_name = $2,
          status = $3,
          security_level = $4,
          detention_source = $5,
          cell_number = $6,
          inmate_info = $7,
          case_notes = $8
      WHERE id = $1
    `,
      [
        caseId,
        personName,
        status,
        securityLevel,
        detentionSource,
        detentionSource === "U-Haft" ? cellNumber : null,
        inmateInfo,
        caseNotes
      ]
    );
    res.json({ ok: true });
  })
);

app.delete(
  "/api/cases/:id",
  auth,
  wrap(async (req, res) => {
    const caseId = Number(req.params.id);
    if (!caseId) return res.status(400).json({ error: "Ungueltige Akten-ID." });
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM log_entries WHERE case_id = $1", [caseId]);
      await client.query("DELETE FROM transports WHERE case_id = $1", [caseId]);
      await client.query("DELETE FROM early_releases WHERE case_id = $1", [caseId]);
      await client.query("DELETE FROM case_attachments WHERE case_id = $1", [caseId]);
      await client.query("DELETE FROM cases WHERE id = $1", [caseId]);
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (_err) {
      await client.query("ROLLBACK");
      res.status(400).json({ error: "Akte konnte nicht geloescht werden." });
    } finally {
      client.release();
    }
  })
);

app.post(
  "/api/cases/from-pdf",
  auth,
  wrap(async (req, res) => {
    const user = req.session.user;
    const personName = String(req.body.personName || "").trim();
    const status = String(req.body.status || "").trim();
    const securityLevel = Number(req.body.securityLevel);
    const detentionSource = normalizeTransportOrigin(req.body.detentionSource);
    const cellNumberRaw = req.body.cellNumber;
    const cellNumber = cellNumberRaw === undefined || cellNumberRaw === null || String(cellNumberRaw).trim() === ""
      ? null
      : Number(cellNumberRaw);
    const inmateInfo = String(req.body.inmateInfo || "").trim();
    const caseNotes = String(req.body.caseNotes || "").trim();
    const filename = String(req.body.filename || "").trim();
    const mimeType = String(req.body.mimeType || "").trim().toLowerCase();
    const contentBase64 = String(req.body.contentBase64 || "").trim();

    const missing = [];
    if (!personName) missing.push("Name Person");
    if (!status) missing.push("Status");
    if (![1, 2, 3, 4].includes(securityLevel)) missing.push("Sicherheitsstufe");
    if (!detentionSource) missing.push("Herkunft");
    if (detentionSource === "U-Haft" && ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10].includes(cellNumber)) {
      missing.push("Zelle (1-10)");
    }
    if (!filename) missing.push("Dateiname");
    if (!mimeType) missing.push("Dateityp");
    if (!contentBase64) missing.push("Datei");
    if (missing.length > 0) return res.status(400).json({ error: `Bitte ausfuellen: ${missing.join(", ")}` });
    if (!canAccessSecurity(user, securityLevel)) {
      return res.status(403).json({ error: "Keine Berechtigung fuer diese Sicherheitsstufe." });
    }
    if (mimeType !== "application/pdf") {
      return res.status(400).json({ error: "Nur PDF ist fuer diese Funktion erlaubt." });
    }

    const cleanedBase64 = contentBase64.replace(/^data:[^;]+;base64,/, "");
    let fileBuffer = null;
    try {
      fileBuffer = Buffer.from(cleanedBase64, "base64");
    } catch (_err) {
      return res.status(400).json({ error: "PDF konnte nicht gelesen werden." });
    }
    if (!fileBuffer || fileBuffer.length === 0) {
      return res.status(400).json({ error: "Leere Datei ist nicht erlaubt." });
    }
    if (fileBuffer.length > MAX_ATTACHMENT_BYTES) {
      return res.status(400).json({ error: "Datei ist zu gross. Maximal 10 MB." });
    }

    const safeFilename = filename.replace(/[^\w.\- ]/g, "_").slice(0, 180) || "akte.pdf";
    const aktenzeichen = await generateAktenzeichen();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const createdCase = await client.query(
        `
        INSERT INTO cases (aktenzeichen, person_name, status, security_level, detention_source, cell_number, inmate_info, case_notes, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING id, aktenzeichen
      `,
        [
          aktenzeichen,
          personName,
          status,
          securityLevel,
          detentionSource,
          detentionSource === "U-Haft" ? cellNumber : null,
          inmateInfo,
          caseNotes,
          user.id
        ]
      );
      const caseId = createdCase.rows[0].id;
      await client.query(
        `
        INSERT INTO case_attachments (case_id, filename, mime_type, file_data, file_size, created_by)
        VALUES ($1, $2, 'application/pdf', $3, $4, $5)
      `,
        [caseId, safeFilename, fileBuffer, fileBuffer.length, user.id]
      );
      await client.query("COMMIT");
      res.json({ id: caseId, aktenzeichen: createdCase.rows[0].aktenzeichen, ok: true });
    } catch (_err) {
      await client.query("ROLLBACK");
      res.status(400).json({ error: "Akte aus PDF konnte nicht erstellt werden." });
    } finally {
      client.release();
    }
  })
);

app.get(
  "/api/inmates/current",
  auth,
  wrap(async (req, res) => {
    const maxLevel = Number(req.session.user.securityClearance || 1);
    const rows = await query(
      `
      SELECT id, aktenzeichen, person_name, status, security_level, detention_source, cell_number,
             inmate_info, case_notes, created_at,
             detention_timer_total_seconds, detention_timer_remaining_seconds,
             detention_timer_running, detention_timer_last_started_at
      FROM cases
      WHERE security_level <= $1
      ORDER BY id DESC
    `,
      [maxLevel]
    );
    rows.rows.forEach((r) => {
      r.detention_source = formatTransportOrigin(r.detention_source);
      Object.assign(r, timerStateFromRow(r));
    });
    res.json(rows.rows);
  })
);

app.get(
  "/api/cases/:id/full",
  auth,
  wrap(async (req, res) => {
    const access = await ensureCaseAccess(req.session.user, req.params.id);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const caseData = await query("SELECT * FROM cases WHERE id = $1", [req.params.id]);
    const logs = await query("SELECT * FROM log_entries WHERE case_id = $1 ORDER BY id DESC", [req.params.id]);
    const transports = await query("SELECT * FROM transports WHERE case_id = $1 ORDER BY id DESC", [req.params.id]);
    const releases = await query("SELECT * FROM early_releases WHERE case_id = $1 ORDER BY id DESC", [req.params.id]);
    const attachments = await query(
      `
      SELECT id, case_id, filename, mime_type, file_size, created_by, created_at
      FROM case_attachments
      WHERE case_id = $1
      ORDER BY id DESC
    `,
      [req.params.id]
    );

    transports.rows.forEach((r) => {
      r.transport_type = formatTransportOrigin(r.transport_type);
    });
    caseData.rows.forEach((r) => {
      r.detention_source = formatTransportOrigin(r.detention_source);
      Object.assign(r, timerStateFromRow(r));
    });

    res.json({
      case: caseData.rows[0] || null,
      logs: logs.rows,
      transports: transports.rows,
      releases: releases.rows,
      attachments: attachments.rows
    });
  })
);

app.get(
  "/api/timers",
  auth,
  wrap(async (req, res) => {
    const maxLevel = Number(req.session.user.securityClearance || 1);
    const rows = await query(
      `
      SELECT id, aktenzeichen, person_name, security_level,
             detention_timer_total_seconds, detention_timer_remaining_seconds,
             detention_timer_running, detention_timer_last_started_at
      FROM cases
      WHERE security_level <= $1
      ORDER BY id DESC
    `,
      [maxLevel]
    );
    const out = rows.rows.map((r) => ({ ...r, ...timerStateFromRow(r) }));
    res.json(out);
  })
);

app.post(
  "/api/cases/:id/timer/start",
  auth,
  wrap(async (req, res) => {
    const caseId = Number(req.params.id);
    if (!caseId) return res.status(400).json({ error: "Ungueltige Akten-ID." });
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const rows = await query(
      `
      SELECT detention_timer_total_seconds, detention_timer_remaining_seconds,
             detention_timer_running, detention_timer_last_started_at
      FROM cases
      WHERE id = $1
    `,
      [caseId]
    );
    const row = rows.rows[0];
    if (!row || Number(row.detention_timer_total_seconds || 0) <= 0) {
      return res.status(400).json({ error: "Bitte zuerst den Timer mit Minuten neu starten." });
    }
    const remaining = calcRemainingSeconds(row);
    if (remaining <= 0) {
      return res.status(400).json({ error: "Timer ist abgelaufen. Bitte neu starten." });
    }

    await query(
      `
      UPDATE cases
      SET detention_timer_remaining_seconds = $2,
          detention_timer_running = TRUE,
          detention_timer_last_started_at = NOW()
      WHERE id = $1
    `,
      [caseId, remaining]
    );

    res.json({
      ok: true,
      timer: {
        timer_total_seconds: Number(row.detention_timer_total_seconds),
        timer_remaining_seconds: remaining,
        timer_running: true,
        timer_status: "laeuft"
      }
    });
  })
);

app.post(
  "/api/cases/:id/timer/pause",
  auth,
  wrap(async (req, res) => {
    const caseId = Number(req.params.id);
    if (!caseId) return res.status(400).json({ error: "Ungueltige Akten-ID." });
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const rows = await query(
      `
      SELECT detention_timer_total_seconds, detention_timer_remaining_seconds,
             detention_timer_running, detention_timer_last_started_at
      FROM cases
      WHERE id = $1
    `,
      [caseId]
    );
    const row = rows.rows[0];
    if (!row || Number(row.detention_timer_total_seconds || 0) <= 0) {
      return res.status(400).json({ error: "Fuer diese Akte ist kein Timer gesetzt." });
    }
    const remaining = calcRemainingSeconds(row);

    await query(
      `
      UPDATE cases
      SET detention_timer_remaining_seconds = $2,
          detention_timer_running = FALSE,
          detention_timer_last_started_at = NULL
      WHERE id = $1
    `,
      [caseId, remaining]
    );

    res.json({
      ok: true,
      timer: {
        timer_total_seconds: Number(row.detention_timer_total_seconds),
        timer_remaining_seconds: remaining,
        timer_running: false,
        timer_status: remaining <= 0 ? "abgelaufen" : "pausiert"
      }
    });
  })
);

app.post(
  "/api/cases/:id/timer/reset",
  auth,
  wrap(async (req, res) => {
    const caseId = Number(req.params.id);
    if (!caseId) return res.status(400).json({ error: "Ungueltige Akten-ID." });
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const minutes = Number(req.body.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_TIMER_MINUTES) {
      return res.status(400).json({ error: `Minuten muessen als Ganzzahl zwischen 1 und ${MAX_TIMER_MINUTES} liegen.` });
    }

    const totalSeconds = minutes * 60;
    await query(
      `
      UPDATE cases
      SET detention_timer_total_seconds = $2,
          detention_timer_remaining_seconds = $2,
          detention_timer_running = TRUE,
          detention_timer_last_started_at = NOW()
      WHERE id = $1
    `,
      [caseId, totalSeconds]
    );

    res.json({
      ok: true,
      timer: {
        timer_total_seconds: totalSeconds,
        timer_remaining_seconds: totalSeconds,
        timer_running: true,
        timer_status: "laeuft"
      }
    });
  })
);

app.get(
  "/api/cases/:id/attachments",
  auth,
  wrap(async (req, res) => {
    const caseId = Number(req.params.id);
    if (!caseId) return res.status(400).json({ error: "Ungueltige Akten-ID." });
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const rows = await query(
      `
      SELECT id, case_id, filename, mime_type, file_size, created_by, created_at
      FROM case_attachments
      WHERE case_id = $1
      ORDER BY id DESC
    `,
      [caseId]
    );
    res.json(rows.rows);
  })
);

app.post(
  "/api/cases/:id/attachments",
  auth,
  wrap(async (req, res) => {
    const caseId = Number(req.params.id);
    if (!caseId) return res.status(400).json({ error: "Ungueltige Akten-ID." });
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const filename = String(req.body.filename || "").trim();
    const mimeType = String(req.body.mimeType || "").trim().toLowerCase();
    const contentBase64 = String(req.body.contentBase64 || "").trim();
    if (!filename || !mimeType || !contentBase64) {
      return res.status(400).json({ error: "Dateiname, Typ und Dateiinhalt sind erforderlich." });
    }
    if (!ALLOWED_ATTACHMENT_MIME.has(mimeType)) {
      return res.status(400).json({ error: "Nur PDF oder PNG sind erlaubt." });
    }

    const cleanedBase64 = contentBase64.replace(/^data:[^;]+;base64,/, "");
    let fileBuffer = null;
    try {
      fileBuffer = Buffer.from(cleanedBase64, "base64");
    } catch (_err) {
      return res.status(400).json({ error: "Datei konnte nicht gelesen werden." });
    }
    if (!fileBuffer || fileBuffer.length === 0) {
      return res.status(400).json({ error: "Leere Datei ist nicht erlaubt." });
    }
    if (fileBuffer.length > MAX_ATTACHMENT_BYTES) {
      return res.status(400).json({ error: "Datei ist zu gross. Maximal 10 MB." });
    }

    const safeFilename = filename.replace(/[^\w.\- ]/g, "_").slice(0, 180) || "dokument";

    const created = await query(
      `
      INSERT INTO case_attachments (case_id, filename, mime_type, file_data, file_size, created_by)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id, case_id, filename, mime_type, file_size, created_at
    `,
      [caseId, safeFilename, mimeType, fileBuffer, fileBuffer.length, req.session.user.id]
    );
    res.json({ ok: true, attachment: created.rows[0] });
  })
);

async function loadAttachmentWithAccess(user, attachmentId) {
  const rows = await query(
    `
    SELECT id, case_id, filename, mime_type, file_data, file_size
    FROM case_attachments
    WHERE id = $1
  `,
    [attachmentId]
  );
  const attachment = rows.rows[0];
  if (!attachment) return { ok: false, status: 404, error: "Datei nicht gefunden." };
  const access = await ensureCaseAccess(user, attachment.case_id);
  if (!access.ok) return { ok: false, status: access.status, error: access.error };
  return { ok: true, attachment };
}

app.get(
  "/api/attachments/:id/view",
  auth,
  wrap(async (req, res) => {
    const attachmentId = Number(req.params.id);
    if (!attachmentId) return res.status(400).json({ error: "Ungueltige Datei-ID." });

    const loaded = await loadAttachmentWithAccess(req.session.user, attachmentId);
    if (!loaded.ok) return res.status(loaded.status).json({ error: loaded.error });
    const a = loaded.attachment;
    res.setHeader("Content-Type", a.mime_type);
    res.setHeader("Content-Length", String(a.file_size));
    res.setHeader("Content-Disposition", `inline; filename="${a.filename}"`);
    res.send(a.file_data);
  })
);

app.get(
  "/api/attachments/:id/download",
  auth,
  wrap(async (req, res) => {
    const attachmentId = Number(req.params.id);
    if (!attachmentId) return res.status(400).json({ error: "Ungueltige Datei-ID." });

    const loaded = await loadAttachmentWithAccess(req.session.user, attachmentId);
    if (!loaded.ok) return res.status(loaded.status).json({ error: loaded.error });
    const a = loaded.attachment;
    res.setHeader("Content-Type", a.mime_type);
    res.setHeader("Content-Length", String(a.file_size));
    res.setHeader("Content-Disposition", `attachment; filename="${a.filename}"`);
    res.send(a.file_data);
  })
);

app.get(
  "/api/logs",
  auth,
  wrap(async (req, res) => {
    const maxLevel = Number(req.session.user.securityClearance || 1);
    const rows = await query(
      `
      SELECT l.*, c.aktenzeichen
      FROM log_entries l
      JOIN cases c ON c.id = l.case_id
      WHERE c.security_level <= $1
      ORDER BY l.id DESC
    `,
      [maxLevel]
    );
    res.json(rows.rows);
  })
);

app.post(
  "/api/logs",
  auth,
  wrap(async (req, res) => {
    const { caseId, channel, level, message } = req.body;
    if (!caseId || !channel || !level || !message) {
      return res.status(400).json({ error: "Alle Felder sind erforderlich." });
    }
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    await query(
      `
      INSERT INTO log_entries (case_id, channel, level, message, created_by)
      VALUES ($1, $2, $3, $4, $5)
    `,
      [caseId, channel, level, message, req.session.user.id]
    );
    res.json({ ok: true });
  })
);

app.get(
  "/api/transports",
  auth,
  wrap(async (req, res) => {
    const maxLevel = Number(req.session.user.securityClearance || 1);
    const rows = await query(
      `
      SELECT t.*, c.aktenzeichen
      FROM transports t
      JOIN cases c ON c.id = t.case_id
      WHERE c.security_level <= $1
      ORDER BY t.id DESC
    `,
      [maxLevel]
    );
    rows.rows.forEach((r) => {
      r.transport_type = formatTransportOrigin(r.transport_type);
    });
    res.json(rows.rows);
  })
);

app.get(
  "/api/transports/current",
  auth,
  wrap(async (req, res) => {
    const maxLevel = Number(req.session.user.securityClearance || 1);
    const rows = await query(
      `
      SELECT t.*, c.aktenzeichen
      FROM transports t
      JOIN cases c ON c.id = t.case_id
      WHERE c.security_level <= $1
        AND t.status != 'abgeschlossen'
      ORDER BY t.id DESC
    `,
      [maxLevel]
    );
    rows.rows.forEach((r) => {
      r.transport_type = formatTransportOrigin(r.transport_type);
    });
    res.json(rows.rows);
  })
);

app.post(
  "/api/transports",
  auth,
  wrap(async (req, res) => {
    const { caseId, fromLocation, toLocation, status, scheduledAt, notes } = req.body;
    const transportType = normalizeTransportOrigin(req.body.transportType);
    if (!caseId || !fromLocation || !toLocation || !transportType || !status || !scheduledAt) {
      return res.status(400).json({ error: "Alle Pflichtfelder sind erforderlich." });
    }
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    await query(
      `
      INSERT INTO transports (case_id, from_location, to_location, transport_type, status, scheduled_at, notes, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `,
      [caseId, fromLocation, toLocation, transportType, status, scheduledAt, notes || "", req.session.user.id]
    );
    res.json({ ok: true });
  })
);

app.put(
  "/api/transports/:id",
  auth,
  wrap(async (req, res) => {
    const transportId = Number(req.params.id);
    if (!transportId) return res.status(400).json({ error: "Ungueltige Transport-ID." });

    const existing = await query("SELECT id, case_id FROM transports WHERE id = $1", [transportId]);
    const current = existing.rows[0];
    if (!current) return res.status(404).json({ error: "Transport nicht gefunden." });
    const accessOld = await ensureCaseAccess(req.session.user, current.case_id);
    if (!accessOld.ok) return res.status(accessOld.status).json({ error: accessOld.error });

    const { caseId, fromLocation, toLocation, status, scheduledAt, notes } = req.body;
    const transportType = normalizeTransportOrigin(req.body.transportType);
    if (!caseId || !fromLocation || !toLocation || !transportType || !status || !scheduledAt) {
      return res.status(400).json({ error: "Alle Pflichtfelder sind erforderlich." });
    }
    const accessNew = await ensureCaseAccess(req.session.user, caseId);
    if (!accessNew.ok) return res.status(accessNew.status).json({ error: accessNew.error });

    await query(
      `
      UPDATE transports
      SET case_id = $2,
          from_location = $3,
          to_location = $4,
          transport_type = $5,
          status = $6,
          scheduled_at = $7,
          notes = $8
      WHERE id = $1
    `,
      [transportId, caseId, fromLocation, toLocation, transportType, status, scheduledAt, notes || ""]
    );
    res.json({ ok: true });
  })
);

app.delete(
  "/api/transports/:id",
  auth,
  wrap(async (req, res) => {
    const transportId = Number(req.params.id);
    if (!transportId) return res.status(400).json({ error: "Ungueltige Transport-ID." });

    const existing = await query("SELECT id, case_id FROM transports WHERE id = $1", [transportId]);
    const current = existing.rows[0];
    if (!current) return res.status(404).json({ error: "Transport nicht gefunden." });
    const access = await ensureCaseAccess(req.session.user, current.case_id);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    await query("DELETE FROM transports WHERE id = $1", [transportId]);
    res.json({ ok: true });
  })
);

app.get(
  "/api/releases",
  auth,
  wrap(async (req, res) => {
    const maxLevel = Number(req.session.user.securityClearance || 1);
    const rows = await query(
      `
      SELECT e.*, c.aktenzeichen
      FROM early_releases e
      JOIN cases c ON c.id = e.case_id
      WHERE c.security_level <= $1
      ORDER BY e.id DESC
    `,
      [maxLevel]
    );
    res.json(rows.rows);
  })
);

app.post(
  "/api/releases",
  auth,
  wrap(async (req, res) => {
    const { caseId, decisionDate, reason, actorName, actorRole, actorDienstnummer } = req.body;
    if (!caseId || !decisionDate || !reason || !actorName || !actorRole || !actorDienstnummer) {
      return res.status(400).json({ error: "Alle Felder sind erforderlich." });
    }
    const access = await ensureCaseAccess(req.session.user, caseId);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    await query(
      `
      INSERT INTO early_releases (case_id, decision_date, reason, actor_name, actor_role, actor_dienstnummer, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `,
      [caseId, decisionDate, reason, actorName, actorRole, actorDienstnummer, req.session.user.id]
    );
    res.json({ ok: true });
  })
);

app.get(
  "/api/users",
  auth,
  requireAdmin,
  wrap(async (_req, res) => {
    const users = await query(
      `
      SELECT id, username, full_name, dienstnummer, role_label, security_clearance, force_password_change, created_at
      FROM users
      ORDER BY id DESC
    `
    );
    res.json({ roles: ROLE_OPTIONS, users: users.rows });
  })
);

app.get(
  "/api/admin/overview",
  auth,
  requireAdmin,
  wrap(async (_req, res) => {
    const stats = await query(
      `
      SELECT
        COUNT(*)::INT AS users_total,
        COUNT(*) FILTER (WHERE force_password_change = TRUE)::INT AS users_force_password_change,
        COUNT(*) FILTER (WHERE role_label = 'Admin')::INT AS admins_total
      FROM users
    `
    );
    const byRole = await query(
      `
      SELECT role_label, COUNT(*)::INT AS count
      FROM users
      GROUP BY role_label
      ORDER BY role_label ASC
    `
    );
    res.json({
      stats: stats.rows[0],
      usersByRole: byRole.rows
    });
  })
);

app.post(
  "/api/users",
  auth,
  requireAdmin,
  wrap(async (req, res) => {
    const { username, password, fullName, role, dienstnummer, securityClearance } = req.body;
    if (!username || !password || !fullName || !role || !dienstnummer || !securityClearance) {
      return res.status(400).json({ error: "Alle Felder fuer den User sind erforderlich." });
    }
    if (!ROLE_OPTIONS.includes(role)) return res.status(400).json({ error: "Ungueltige Rolle." });

    const clearance = Number(securityClearance);
    if (Number.isNaN(clearance) || clearance < 1 || clearance > 4) {
      return res.status(400).json({ error: "Sicherheitsstufe muss zwischen 1 und 4 liegen." });
    }

    try {
      await query(
        `
        INSERT INTO users (username, password_hash, full_name, role_label, dienstnummer, security_clearance, force_password_change)
        VALUES ($1, $2, $3, $4, $5, $6, FALSE)
      `,
        [username, bcrypt.hashSync(password, 10), fullName, role, dienstnummer, clearance]
      );
      res.json({ ok: true });
    } catch (_err) {
      res.status(400).json({ error: "User konnte nicht erstellt werden (Username evtl. vergeben)." });
    }
  })
);

app.post(
  "/api/users/one-time",
  auth,
  requireAdmin,
  wrap(async (req, res) => {
    const { username, fullName, role, dienstnummer, securityClearance } = req.body;
    if (!username || !fullName || !role || !dienstnummer || !securityClearance) {
      return res.status(400).json({ error: "Alle Felder fuer den Einmal-Zugang sind erforderlich." });
    }
    if (!ROLE_OPTIONS.includes(role)) return res.status(400).json({ error: "Ungueltige Rolle." });

    const clearance = Number(securityClearance);
    if (Number.isNaN(clearance) || clearance < 1 || clearance > 4) {
      return res.status(400).json({ error: "Sicherheitsstufe muss zwischen 1 und 4 liegen." });
    }

    const oneTimePassword = generateOneTimePassword();
    try {
      await query(
        `
        INSERT INTO users (username, password_hash, full_name, role_label, dienstnummer, security_clearance, force_password_change)
        VALUES ($1, $2, $3, $4, $5, $6, TRUE)
      `,
        [username, bcrypt.hashSync(oneTimePassword, 10), fullName, role, dienstnummer, clearance]
      );
      res.json({ ok: true, credentials: { username, oneTimePassword } });
    } catch (_err) {
      res.status(400).json({ error: "Einmal-Zugang konnte nicht erstellt werden (Username evtl. vergeben)." });
    }
  })
);

app.put(
  "/api/users/:id",
  auth,
  requireAdmin,
  wrap(async (req, res) => {
    const userId = Number(req.params.id);
    if (!userId) return res.status(400).json({ error: "Ungueltige User-ID." });

    const { username, fullName, role, dienstnummer, securityClearance } = req.body;
    if (!username || !fullName || !role || !dienstnummer || !securityClearance) {
      return res.status(400).json({ error: "Alle Felder fuer den User sind erforderlich." });
    }
    if (!ROLE_OPTIONS.includes(role)) return res.status(400).json({ error: "Ungueltige Rolle." });

    const clearance = Number(securityClearance);
    if (Number.isNaN(clearance) || clearance < 1 || clearance > 4) {
      return res.status(400).json({ error: "Sicherheitsstufe muss zwischen 1 und 4 liegen." });
    }

    try {
      const updated = await query(
        `
        UPDATE users
        SET username = $2,
            full_name = $3,
            role_label = $4,
            dienstnummer = $5,
            security_clearance = $6
        WHERE id = $1
        RETURNING id, username, full_name, role_label, dienstnummer, security_clearance, force_password_change
      `,
        [userId, username, fullName, role, dienstnummer, clearance]
      );
      if (updated.rowCount === 0) return res.status(404).json({ error: "User nicht gefunden." });

      if (Number(req.session.user.id) === userId) {
        req.session.user = mapSessionUser(updated.rows[0]);
      }
      res.json({ ok: true, user: updated.rows[0] });
    } catch (_err) {
      res.status(400).json({ error: "User konnte nicht bearbeitet werden (Username evtl. vergeben)." });
    }
  })
);

app.delete(
  "/api/users/:id",
  auth,
  requireAdmin,
  wrap(async (req, res) => {
    const userId = Number(req.params.id);
    if (!userId) return res.status(400).json({ error: "Ungueltige User-ID." });
    if (Number(req.session.user.id) === userId) {
      return res.status(400).json({ error: "Du kannst deinen eigenen Account nicht loeschen." });
    }

    try {
      const deleted = await query("DELETE FROM users WHERE id = $1 RETURNING id", [userId]);
      if (deleted.rowCount === 0) return res.status(404).json({ error: "User nicht gefunden." });
      res.json({ ok: true });
    } catch (_err) {
      res.status(400).json({ error: "User kann nicht geloescht werden (evtl. noch in Daten verknuepft)." });
    }
  })
);

app.post(
  "/api/users/:id/reset-one-time-password",
  auth,
  requireAdmin,
  wrap(async (req, res) => {
    const userId = Number(req.params.id);
    if (!userId) return res.status(400).json({ error: "Ungueltige User-ID." });

    const existing = await query("SELECT id, username FROM users WHERE id = $1", [userId]);
    if (existing.rowCount === 0) return res.status(404).json({ error: "User nicht gefunden." });

    const oneTimePassword = generateOneTimePassword();
    await query(
      `
      UPDATE users
      SET password_hash = $2,
          force_password_change = TRUE
      WHERE id = $1
    `,
      [userId, bcrypt.hashSync(oneTimePassword, 10)]
    );

    if (Number(req.session.user.id) === userId) {
      req.session.user.forcePasswordChange = true;
    }

    res.json({
      ok: true,
      credentials: {
        username: existing.rows[0].username,
        oneTimePassword
      }
    });
  })
);

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message || "Interner Serverfehler" });
});

module.exports = app;

if (require.main === module) {
  ensureInit()
    .then(() => {
      app.listen(PORT, () => {
        if (configError()) {
          console.log("Server gestartet, aber ohne DATABASE_URL ist die API nicht nutzbar.");
        } else {
          console.log(`Haftverwaltungssoftware laeuft auf http://localhost:${PORT}`);
        }
      });
    })
    .catch((err) => {
      console.error("DB-Initialisierung fehlgeschlagen:", err.message);
      process.exit(1);
    });
}
