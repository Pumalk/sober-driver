import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { newDb } from "pg-mem";
import { createApp } from "../src/app.js";
import { hashPassword } from "../src/security.js";

const database = newDb();
const { Pool } = database.adapters.createPg();
const pool = new Pool();
const adminEmail = "operator@example.com";
const adminPassword = "test-admin-password-123";
let server;
let baseUrl;
let adminCookie;

const orderInput = {
  clientName: "Тестовый клиент",
  clientPhone: "+7 900 000-00-00",
  personalDataConsent: true,
  from: "ул. Ленина, 1",
  to: "ул. Терешковой, 2",
  carModel: "Toyota Camry",
  carColor: "Синий",
  carNumber: "",
  transmission: "Автомат",
  condition: "Слегка выпил",
  pickupTime: "Сейчас",
  comment: ""
};

async function request(path, { method = "GET", body, cookie, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const contentType = response.headers.get("content-type") || "";
  const result = response.status === 204 ? null : contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  return { response, result };
}

before(async () => {
  await pool.query(await readFile(new URL("../migrations/001_initial.sql", import.meta.url), "utf8"));
  const passwordHash = await hashPassword(adminPassword);
  await pool.query(
    `INSERT INTO users (id, name, email, password_hash, role, status)
     VALUES ($1, 'Оператор', $2, $3, 'admin', 'active')`,
    [randomUUID(), adminEmail, passwordHash]
  );
  server = createApp({
    pool,
    config: { trustProxy: 0, secureCookie: false, production: false, sessionTtlHours: 12 }
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await pool.end();
});

test("serves the app with a restrictive same-origin content policy", async () => {
  const { response } = await request("/");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy"), /style-src 'self'/);
  assert.doesNotMatch(response.headers.get("content-security-policy"), /unsafe-inline/);
});

test("serves each legal information page", async () => {
  for (const [path, title] of [
    ["/privacy.html", "Политика конфиденциальности"],
    ["/consent.html", "Согласие на обработку персональных данных"],
    ["/terms.html", "Условия оказания услуг"]
  ]) {
    const { response, result } = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(result, new RegExp(title));
  }
});

test("requires explicit personal-data consent before creating an order", async () => {
  const { response, result } = await request("/api/orders", {
    method: "POST",
    body: { ...orderInput, personalDataConsent: false }
  });
  assert.equal(response.status, 400);
  assert.equal(result.error.code, "consent_required");
});

test("creates a private order and runs the operator-to-driver lifecycle", async () => {
  const created = await request("/api/orders", { method: "POST", body: orderInput });
  assert.equal(created.response.status, 201);
  assert.equal(created.result.order.status, "pending");
  const { id } = created.result.order;
  const accessToken = created.result.accessToken;

  const hiddenOrder = await request(`/api/orders/${id}`);
  assert.equal(hiddenOrder.response.status, 404);
  const visibleOrder = await request(`/api/orders/${id}`, { token: accessToken });
  assert.equal(visibleOrder.response.status, 200);
  assert.equal(visibleOrder.result.order.clientName, orderInput.clientName);

  const login = await request("/api/auth/login", {
    method: "POST",
    body: { email: adminEmail, password: adminPassword }
  });
  assert.equal(login.response.status, 200);
  adminCookie = login.response.headers.get("set-cookie").split(";")[0];

  const quote = await request(`/api/admin/orders/${id}/quote`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { amountRub: 1200 }
  });
  assert.equal(quote.response.status, 200);
  assert.equal(quote.result.order.quotedPriceRub, 1200);

  const createdDriver = await request("/api/admin/drivers", {
    method: "POST",
    cookie: adminCookie,
    body: {
      name: "Водитель",
      email: "driver@example.com",
      phone: "+7 900 111-22-33",
      password: "test-driver-password-123"
    }
  });
  assert.equal(createdDriver.response.status, 201);
  const driverId = createdDriver.result.driver.id;

  const activation = await request(`/api/admin/drivers/${driverId}/status`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { status: "active" }
  });
  assert.equal(activation.result.driver.status, "active");

  const driverLogin = await request("/api/auth/login", {
    method: "POST",
    body: { email: "driver@example.com", password: "test-driver-password-123" }
  });
  assert.equal(driverLogin.response.status, 200);
  const driverCookie = driverLogin.response.headers.get("set-cookie").split(";")[0];

  const availability = await request("/api/driver/availability", {
    method: "PATCH",
    cookie: driverCookie,
    body: { online: true }
  });
  assert.equal(availability.result.user.isOnline, true);

  const acceptance = await request(`/api/driver/orders/${id}/accept`, {
    method: "POST",
    cookie: driverCookie,
    body: {}
  });
  assert.equal(acceptance.response.status, 200);
  assert.equal(acceptance.result.order.status, "accepted");

  for (const status of [
    "taxi_ordered", "driver_en_route", "driver_arrived", "car_received",
    "in_progress", "arrived", "completed"
  ]) {
    const updated = await request(`/api/driver/orders/${id}/status`, {
      method: "PATCH",
      cookie: driverCookie,
      body: { status }
    });
    assert.equal(updated.response.status, 200, `expected transition to ${status}`);
    assert.equal(updated.result.order.status, status);
  }

  const completedOrder = await request(`/api/orders/${id}`, { token: accessToken });
  assert.equal(completedOrder.result.order.status, "completed");
  assert.equal(completedOrder.result.order.quotedPriceRub, 1200);
});

test("rejects privileged access without an authenticated operator session", async () => {
  const { response } = await request("/api/admin/orders");
  assert.equal(response.status, 401);
});
