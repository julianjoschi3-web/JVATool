const dns = require("dns");
const { Pool } = require("pg");

async function main() {
  dns.setDefaultResultOrder("ipv4first");
  const url = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || process.env.SUPABASE_DB_URL;
  if (!url) {
    console.error("DATABASE_URL ist nicht gesetzt.");
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: url,
    ssl: { rejectUnauthorized: false },
    family: 4
  });

  try {
    const result = await pool.query("select now() as server_time, current_database() as db_name");
    const row = result.rows[0];
    console.log(`DB-Verbindung OK: ${row.db_name} | Zeit: ${row.server_time}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("DB-Verbindung fehlgeschlagen:");
  console.error("message:", err.message || "<leer>");
  console.error("code:", err.code || "<leer>");
  console.error("detail:", err.detail || "<leer>");
  console.error("name:", err.name || "<leer>");
  process.exit(1);
});
