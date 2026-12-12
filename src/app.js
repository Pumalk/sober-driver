import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import {
  HttpError,
  normalizeEmail,
  orderDto,
  userDto,
  validateAvailability,
  validateDriverId,
  validateDriverInput,
  validateDriverStatus,
  validateLoginInput,
  validateNextDriverStatus,
  validateOrderId,
  validateOrderInput,
  validateQuote,
  validateRating
} from "./domain.js";
import { createOpaqueToken, hashPassword, hashToken, readCookie, verifyPassword } from "./security.js";

const publicDirectory = fileURLToPath(new URL("../public/", import.meta.url));
const sessionCookieName = "sober_session";
const orderSelect = `
  SELECT o.*, u.name AS driver_name
  FROM orders o
  LEFT JOIN users u ON u.id = o.driver_id
`;

function sendError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

function clearSessionCookie(res, secure) {
  res.clearCookie(sessionCookieName, { httpOnly: true, secure, sameSite: "strict", path: "/" });
}

function bearerToken(req) {
  const authorization = req.get("authorization");
  if (!authorization) return null;
  const match = /^Bearer ([A-Za-z0-9_-]{40,})$/.exec(authorization);
  return match ? match[1] : null;
}

function isDuplicateKey(error) {
  return error?.code === "23505";
}

async function inTransaction(pool, callback) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function addOrderEvent(client, orderId, actorUserId, eventType, fromStatus, toStatus, details = {}) {
  await client.query(
    `INSERT INTO order_events
      (order_id, actor_user_id, event_type, from_status, to_status, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [orderId, actorUserId, eventType, fromStatus, toStatus, JSON.stringify(details)]
  );
}

export function createApp({ pool, config }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", "data:"],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"]
      }
    }
  }));
  app.use(express.json({ limit: "32kb", strict: true }));
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.get("origin");
      if (origin) {
        try {
          if (new URL(origin).host !== req.get("host")) {
            return sendError(res, 403, "origin_not_allowed", "Запрос с этого сайта не разрешён.");
          }
        } catch {
          return sendError(res, 403, "origin_not_allowed", "Запрос с этого сайта не разрешён.");
        }
      }
    }
    next();
  });

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: { code: "rate_limited", message: "Слишком много попыток. Попробуйте позже." } }
  });
  const orderLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: { code: "rate_limited", message: "Слишком много заявок. Попробуйте позже." } }
  });

  async function requireUser(req, res, next) {
    const token = readCookie(req, sessionCookieName);
    if (!token) return sendError(res, 401, "authentication_required", "Войдите в систему, чтобы продолжить.");

    const tokenHash = hashToken(token);
    const result = await pool.query(
      `SELECT u.id, u.name, u.email, u.phone, u.role, u.status, u.is_online, u.created_at
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW() AND u.status = 'active'`,
      [tokenHash]
    );
    if (!result.rows[0]) {
      clearSessionCookie(res, config.secureCookie);
      return sendError(res, 401, "session_expired", "Сессия истекла. Войдите снова.");
    }
    req.user = userDto(result.rows[0]);
    req.sessionTokenHash = tokenHash;
    next();
  }

  function requireRole(role) {
    return (req, res, next) => {
      if (req.user?.role !== role) {
        return sendError(res, 403, "forbidden", "Недостаточно прав для этого действия.");
      }
      next();
    };
  }

  async function requireActiveDriver(req, res, next) {
    if (req.user?.role !== "driver") {
      return sendError(res, 403, "forbidden", "Этот раздел доступен водителю.");
    }
    if (req.user.status !== "active") {
      return sendError(res, 403, "driver_not_active", "Профиль водителя ещё не активирован.");
    }
    next();
  }

  app.get("/api/health/live", (req, res) => res.json({ status: "ok" }));
  app.get("/api/health/ready", async (req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  });

  app.post("/api/auth/login", loginLimiter, async (req, res) => {
    const credentials = validateLoginInput(req.body);
    const result = await pool.query(
      `SELECT id, name, email, phone, password_hash, role, status, is_online, created_at
       FROM users WHERE email = $1`,
      [credentials.email]
    );
    const user = result.rows[0];
    const passwordMatches = user
      ? await verifyPassword(credentials.password, user.password_hash)
      : (await hashPassword(credentials.password), false);

    if (!user || !passwordMatches) {
      return sendError(res, 401, "invalid_credentials", "Неверная почта или пароль.");
    }
    if (user.status !== "active") {
      return sendError(res, 403, "account_not_active", "Аккаунт ещё не активирован. Обратитесь к администратору.");
    }

    const sessionToken = createOpaqueToken();
    const expiresAt = new Date(Date.now() + config.sessionTtlHours * 60 * 60 * 1000);
    await pool.query(
      "INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
      [hashToken(sessionToken), user.id, expiresAt]
    );
    await pool.query("UPDATE users SET last_login_at = NOW() WHERE id = $1", [user.id]);
    res.cookie(sessionCookieName, sessionToken, {
      httpOnly: true,
      secure: config.secureCookie,
      sameSite: "strict",
      path: "/",
      expires: expiresAt
    });
    res.json({ user: userDto(user) });
  });

  app.post("/api/auth/logout", requireUser, async (req, res) => {
    await pool.query("DELETE FROM user_sessions WHERE token_hash = $1", [req.sessionTokenHash]);
    clearSessionCookie(res, config.secureCookie);
    res.status(204).end();
  });

  app.get("/api/auth/session", requireUser, (req, res) => res.json({ user: req.user }));

  app.post("/api/orders", orderLimiter, async (req, res) => {
    const order = validateOrderInput(req.body);
    const id = randomUUID();
    const accessToken = createOpaqueToken();
    const result = await pool.query(
      `INSERT INTO orders (
         id, client_access_hash, client_name, client_phone, personal_data_consent_at,
         from_address, to_address, car_model, car_color, car_number,
         transmission, client_condition, pickup_time, comment
       ) VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [
        id, hashToken(accessToken), order.clientName, order.clientPhone,
        order.fromAddress, order.toAddress, order.carModel, order.carColor, order.carNumber,
        order.transmission, order.condition, order.pickupTime, order.comment
      ]
    );
    await pool.query(
      `INSERT INTO order_events (order_id, event_type, to_status, details)
       VALUES ($1, 'created', 'pending', $2)`,
      [id, JSON.stringify({ channel: "web" })]
    );
    res.status(201).json({ order: orderDto(result.rows[0]), accessToken });
  });

  app.get("/api/orders/:id", async (req, res) => {
    const id = validateOrderId(req.params.id);
    const token = bearerToken(req);
    if (!token) return sendError(res, 404, "not_found", "Заявка не найдена.");
    const result = await pool.query(
      `${orderSelect} WHERE o.id = $1 AND o.client_access_hash = $2`,
      [id, hashToken(token)]
    );
    if (!result.rows[0]) return sendError(res, 404, "not_found", "Заявка не найдена.");
    res.json({ order: orderDto(result.rows[0]) });
  });

  app.post("/api/orders/:id/cancel", async (req, res) => {
    const id = validateOrderId(req.params.id);
    const token = bearerToken(req);
    if (!token) return sendError(res, 404, "not_found", "Заявка не найдена.");
    const result = await pool.query(
      `UPDATE orders
       SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND client_access_hash = $2 AND status = 'pending'
       RETURNING *`,
      [id, hashToken(token)]
    );
    if (!result.rows[0]) return sendError(res, 409, "cannot_cancel", "Заявку уже принял водитель или она завершена.");
    await pool.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status)
       VALUES ($1, 'cancelled_by_client', 'pending', 'cancelled')`,
      [id]
    );
    res.json({ order: orderDto(result.rows[0]) });
  });

  app.post("/api/orders/:id/rating", async (req, res) => {
    const id = validateOrderId(req.params.id);
    const token = bearerToken(req);
    const rating = validateRating(req.body);
    if (!token) return sendError(res, 404, "not_found", "Заявка не найдена.");
    const result = await pool.query(
      `UPDATE orders SET rating = $3, updated_at = NOW()
       WHERE id = $1 AND client_access_hash = $2 AND status = 'completed' AND rating IS NULL
       RETURNING *`,
      [id, hashToken(token), rating]
    );
    if (!result.rows[0]) return sendError(res, 409, "cannot_rate", "Оценить можно только завершённую поездку один раз.");
    res.json({ order: orderDto(result.rows[0]) });
  });

  app.get("/api/driver/orders", requireUser, requireActiveDriver, async (req, res) => {
    const result = await pool.query(
      `${orderSelect}
       WHERE (o.status = 'pending' AND $1 = TRUE)
         OR (o.driver_id = $2 AND o.status NOT IN ('completed', 'cancelled'))
       ORDER BY o.created_at ASC
       LIMIT 100`,
      [req.user.isOnline, req.user.id]
    );
    res.json({ orders: result.rows.map(orderDto) });
  });

  app.patch("/api/driver/availability", requireUser, requireActiveDriver, async (req, res) => {
    const online = validateAvailability(req.body);
    const result = await pool.query(
      "UPDATE users SET is_online = $1 WHERE id = $2 RETURNING id, name, email, phone, role, status, is_online, created_at",
      [online, req.user.id]
    );
    res.json({ user: userDto(result.rows[0]) });
  });

  app.post("/api/driver/orders/:id/accept", requireUser, requireActiveDriver, async (req, res) => {
    if (!req.user.isOnline) {
      return sendError(res, 409, "driver_offline", "Включите режим «На линии», чтобы принять заявку.");
    }
    const id = validateOrderId(req.params.id);
    const order = await inTransaction(pool, async (client) => {
      const updated = await client.query(
        `UPDATE orders
         SET driver_id = $1, status = 'accepted', updated_at = NOW()
         WHERE id = $2 AND status = 'pending' AND driver_id IS NULL
         RETURNING *`,
        [req.user.id, id]
      );
      if (!updated.rows[0]) {
        throw new HttpError(409, "order_unavailable", "Заявку уже принял другой водитель или она недоступна.");
      }
      await addOrderEvent(client, id, req.user.id, "status_changed", "pending", "accepted");
      const withDriver = await client.query(
        `${orderSelect} WHERE o.id = $1`,
        [id]
      );
      return orderDto(withDriver.rows[0]);
    });
    res.json({ order });
  });

  app.patch("/api/driver/orders/:id/status", requireUser, requireActiveDriver, async (req, res) => {
    const id = validateOrderId(req.params.id);
    const nextStatus = req.body?.status;
    const order = await inTransaction(pool, async (client) => {
      const current = await client.query(
        "SELECT id, status FROM orders WHERE id = $1 AND driver_id = $2 FOR UPDATE",
        [id, req.user.id]
      );
      if (!current.rows[0]) throw new HttpError(404, "not_found", "Заявка не найдена.");
      validateNextDriverStatus(current.rows[0].status, nextStatus);
      const updated = await client.query(
        `UPDATE orders
         SET status = $1, updated_at = NOW(),
             completed_at = CASE WHEN $1 = 'completed' THEN NOW() ELSE completed_at END
         WHERE id = $2
         RETURNING *`,
        [nextStatus, id]
      );
      await addOrderEvent(client, id, req.user.id, "status_changed", current.rows[0].status, nextStatus);
      const withDriver = await client.query(`${orderSelect} WHERE o.id = $1`, [id]);
      return orderDto(withDriver.rows[0] || updated.rows[0]);
    });
    res.json({ order });
  });

  app.get("/api/admin/summary", requireUser, requireRole("admin"), async (req, res) => {
    const result = await pool.query("SELECT status, COUNT(*) AS count FROM orders GROUP BY status");
    const counts = Object.fromEntries(result.rows.map((row) => [row.status, Number(row.count)]));
    res.json({
      total: Object.values(counts).reduce((sum, count) => sum + count, 0),
      active: Object.entries(counts).reduce((sum, [status, count]) => sum + (["completed", "cancelled"].includes(status) ? 0 : count), 0),
      completed: counts.completed || 0,
      statuses: counts
    });
  });

  app.get("/api/admin/orders", requireUser, requireRole("admin"), async (req, res) => {
    const result = await pool.query(`${orderSelect} ORDER BY o.created_at DESC LIMIT 200`);
    res.json({ orders: result.rows.map(orderDto) });
  });

  app.patch("/api/admin/orders/:id/quote", requireUser, requireRole("admin"), async (req, res) => {
    const id = validateOrderId(req.params.id);
    const amount = validateQuote(req.body);
    const result = await pool.query(
      `UPDATE orders SET quoted_price_rub = $2, updated_at = NOW()
       WHERE id = $1 AND status NOT IN ('completed', 'cancelled')
       RETURNING *`,
      [id, amount]
    );
    if (!result.rows[0]) return sendError(res, 404, "not_found", "Активная заявка не найдена.");
    await pool.query(
      `INSERT INTO order_events (order_id, actor_user_id, event_type, details)
       VALUES ($1, $2, 'price_quoted', $3)`,
      [id, req.user.id, JSON.stringify({ amountRub: amount })]
    );
    const withDriver = await pool.query(`${orderSelect} WHERE o.id = $1`, [id]);
    res.json({ order: orderDto(withDriver.rows[0]) });
  });

  app.patch("/api/admin/orders/:id/assign", requireUser, requireRole("admin"), async (req, res) => {
    const id = validateOrderId(req.params.id);
    const driverId = validateDriverId(req.body);
    const order = await inTransaction(pool, async (client) => {
      const current = await client.query(
        "SELECT id, status, driver_id FROM orders WHERE id = $1 FOR UPDATE",
        [id]
      );
      if (!current.rows[0] || !["pending", "accepted"].includes(current.rows[0].status)) {
        throw new HttpError(409, "order_unavailable", "Назначить водителя можно только на активную заявку без начала поездки.");
      }
      const driver = await client.query(
        "SELECT id FROM users WHERE id = $1 AND role = 'driver' AND status = 'active' AND is_online = TRUE",
        [driverId]
      );
      if (!driver.rows[0]) throw new HttpError(400, "driver_unavailable", "Водитель не активен или не на линии.");
      const oldStatus = current.rows[0].status;
      const newStatus = oldStatus === "pending" ? "accepted" : oldStatus;
      await client.query(
        "UPDATE orders SET driver_id = $1, status = $2, updated_at = NOW() WHERE id = $3",
        [driverId, newStatus, id]
      );
      await addOrderEvent(client, id, req.user.id, "driver_assigned", oldStatus, newStatus, { driverId });
      const result = await client.query(`${orderSelect} WHERE o.id = $1`, [id]);
      return orderDto(result.rows[0]);
    });
    res.json({ order });
  });

  app.get("/api/admin/drivers", requireUser, requireRole("admin"), async (req, res) => {
    const result = await pool.query(
      `SELECT id, name, email, phone, role, status, is_online, created_at
       FROM users WHERE role = 'driver' ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ drivers: result.rows.map(userDto) });
  });

  app.post("/api/admin/drivers", requireUser, requireRole("admin"), async (req, res) => {
    const driver = validateDriverInput(req.body);
    const id = randomUUID();
    const passwordHash = await hashPassword(driver.password);
    try {
      const result = await pool.query(
        `INSERT INTO users (id, name, email, phone, password_hash, role, status)
         VALUES ($1, $2, $3, $4, $5, 'driver', 'pending')
         RETURNING id, name, email, phone, role, status, is_online, created_at`,
        [id, driver.name, driver.email, driver.phone, passwordHash]
      );
      res.status(201).json({ driver: userDto(result.rows[0]) });
    } catch (error) {
      if (isDuplicateKey(error)) {
        return sendError(res, 409, "email_in_use", "Пользователь с такой почтой уже зарегистрирован.");
      }
      throw error;
    }
  });

  app.patch("/api/admin/drivers/:id/status", requireUser, requireRole("admin"), async (req, res) => {
    const id = validateOrderId(req.params.id);
    const status = validateDriverStatus(req.body);
    const result = await pool.query(
      `UPDATE users SET status = $1, is_online = CASE WHEN $1 = 'active' THEN is_online ELSE FALSE END
       WHERE id = $2 AND role = 'driver'
       RETURNING id, name, email, phone, role, status, is_online, created_at`,
      [status, id]
    );
    if (!result.rows[0]) return sendError(res, 404, "not_found", "Водитель не найден.");
    res.json({ driver: userDto(result.rows[0]) });
  });

  app.use("/api", (req, res) => sendError(res, 404, "not_found", "Метод API не найден."));
  app.use(express.static(publicDirectory, {
    dotfiles: "deny",
    etag: true,
    maxAge: config.production ? "1h" : 0,
    setHeaders(res, filePath) {
      if (filePath.endsWith("service-worker.js") || filePath.endsWith("index.html")) {
        res.setHeader("Cache-Control", "no-cache");
      }
    }
  }));
  app.use((req, res) => sendError(res, 404, "not_found", "Страница не найдена."));

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof HttpError) return sendError(res, error.status, error.code, error.message);
    if (error?.type === "entity.too.large") return sendError(res, 413, "payload_too_large", "Размер запроса слишком большой.");
    if (error instanceof SyntaxError && "body" in error) return sendError(res, 400, "invalid_json", "Тело запроса должно быть корректным JSON.");
    if (isDuplicateKey(error)) return sendError(res, 409, "conflict", "Такая запись уже существует.");
    console.error(JSON.stringify({ event: "request_error", code: error?.code || "internal_error" }));
    return sendError(res, 500, "internal_error", "Внутренняя ошибка сервера.");
  });

  return app;
}

export { normalizeEmail };
