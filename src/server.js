import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import { createApp } from "./app.js";
import { normalizeEmail, validatePassword } from "./domain.js";
import { hashPassword } from "./security.js";

dotenv.config();

const rootDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationPath = path.join(rootDirectory, "migrations", "001_initial.sql");

function readBoolean(value, name, fallback) {
  if (value === undefined || value === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be "true" or "false".`);
}

function readConfiguration(env) {
  const production = env.NODE_ENV === "production";
  const port = Number(env.PORT || 3000);
  const sessionTtlHours = Number(env.SESSION_TTL_HOURS || 12);
  const trustProxy = Number(env.TRUST_PROXY || (production ? 1 : 0));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port.");
  if (!Number.isInteger(sessionTtlHours) || sessionTtlHours < 1 || sessionTtlHours > 168) {
    throw new Error("SESSION_TTL_HOURS must be between 1 and 168.");
  }
  if (!Number.isInteger(trustProxy) || trustProxy < 0 || trustProxy > 5) {
    throw new Error("TRUST_PROXY must be an integer from 0 to 5.");
  }

  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  const adminEmail = normalizeEmail(env.ADMIN_EMAIL);
  const adminPassword = validatePassword(env.ADMIN_PASSWORD, { min: production ? 16 : 12 });
  if (production && /replace-with|change-this|local-admin/i.test(adminPassword)) {
    throw new Error("Set a unique ADMIN_PASSWORD before running in production.");
  }

  return {
    port,
    production,
    databaseUrl,
    databaseSsl: readBoolean(env.DATABASE_SSL, "DATABASE_SSL", production),
    adminEmail,
    adminPassword,
    sessionTtlHours,
    secureCookie: production,
    trustProxy
  };
}

async function initializeDatabase(pool, config) {
  const migration = await readFile(migrationPath, "utf8");
  await pool.query(migration);
  await pool.query("DELETE FROM user_sessions WHERE expires_at <= NOW()");

  const existingAdmin = await pool.query(
    "SELECT id, role FROM users WHERE email = $1",
    [config.adminEmail]
  );
  if (existingAdmin.rows[0]) {
    if (existingAdmin.rows[0].role !== "admin") {
      throw new Error("ADMIN_EMAIL is already used by a non-admin account.");
    }
    return;
  }

  const passwordHash = await hashPassword(config.adminPassword);
  await pool.query(
    `INSERT INTO users (id, name, email, password_hash, role, status)
     VALUES ($1, 'Администратор', $2, $3, 'admin', 'active')`,
    [randomUUID(), config.adminEmail, passwordHash]
  );
}

async function start() {
  const config = readConfiguration(process.env);
  const { Pool } = pg;
  const pool = new Pool({
    connectionString: config.databaseUrl,
    ssl: config.databaseSsl ? { rejectUnauthorized: true } : false,
    max: Number(process.env.DB_POOL_SIZE || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });

  try {
    await initializeDatabase(pool, config);
    const app = createApp({ pool, config });
    const server = app.listen(config.port, "0.0.0.0", () => {
      console.log(JSON.stringify({ event: "server_started", port: config.port, environment: process.env.NODE_ENV || "development" }));
    });

    let shuttingDown = false;
    const shutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(JSON.stringify({ event: "server_stopping", signal }));
      server.close(async () => {
        await pool.end();
        process.exit(0);
      });
      setTimeout(() => process.exit(1), 10000).unref();
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  } catch (error) {
    await pool.end();
    throw error;
  }
}

start().catch((error) => {
  console.error(JSON.stringify({ event: "startup_failed", message: error.message }));
  process.exitCode = 1;
});
