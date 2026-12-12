export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const transitions = {
  accepted: ["taxi_ordered"],
  taxi_ordered: ["driver_en_route"],
  driver_en_route: ["driver_arrived"],
  driver_arrived: ["car_received"],
  car_received: ["in_progress"],
  in_progress: ["arrived"],
  arrived: ["completed"]
};

const pickupTimes = new Set(["Сейчас", "Через 1 час", "Через 2 часа", "Через 3 часа"]);
const transmissions = new Set(["Автомат", "Механика"]);
const conditions = new Set(["Слегка выпил", "Сильно пьян"]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function objectBody(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_body", "Переданы некорректные данные.");
  }
  return value;
}

function text(value, field, max, { optional = false, min = 1 } = {}) {
  if (optional && (value === undefined || value === null || value === "")) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_field", `Проверьте поле «${field}».`);
  }
  const result = value.trim();
  if (result.length < min || result.length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(result)) {
    throw new HttpError(400, "invalid_field", `Проверьте поле «${field}».`);
  }
  return result;
}

export function normalizeEmail(value) {
  const email = text(value, "email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "invalid_email", "Введите корректный адрес электронной почты.");
  }
  return email;
}

export function validatePassword(value, { min = 12 } = {}) {
  if (typeof value !== "string" || value.length < min || value.length > 200 || value.trim() !== value) {
    throw new HttpError(400, "invalid_password", `Пароль должен содержать от ${min} до 200 символов.`);
  }
  return value;
}

export function validateOrderInput(body) {
  const input = objectBody(body);
  if (input.personalDataConsent !== true) {
    throw new HttpError(400, "consent_required", "Для отправки заявки необходимо согласие на обработку персональных данных.");
  }
  const phone = text(input.clientPhone, "телефон", 32);
  const phoneDigits = phone.replace(/\D/g, "");
  if (phoneDigits.length < 10 || phoneDigits.length > 15) {
    throw new HttpError(400, "invalid_phone", "Введите корректный номер телефона.");
  }
  if (!transmissions.has(input.transmission)) {
    throw new HttpError(400, "invalid_transmission", "Выберите тип коробки передач.");
  }
  if (!conditions.has(input.condition)) {
    throw new HttpError(400, "invalid_condition", "Укажите состояние клиента.");
  }
  if (!pickupTimes.has(input.pickupTime)) {
    throw new HttpError(400, "invalid_pickup_time", "Выберите время подачи.");
  }

  return {
    clientName: text(input.clientName, "имя", 80),
    clientPhone: phone,
    personalDataConsent: true,
    fromAddress: text(input.from, "адрес подачи", 200),
    toAddress: text(input.to, "адрес назначения", 200),
    carModel: text(input.carModel, "автомобиль", 100),
    carColor: text(input.carColor, "цвет", 60),
    carNumber: text(input.carNumber, "госномер", 20, { optional: true }),
    transmission: input.transmission,
    condition: input.condition,
    pickupTime: input.pickupTime,
    comment: text(input.comment, "комментарий", 500, { optional: true })
  };
}

export function validateDriverInput(body) {
  const input = objectBody(body);
  const phone = text(input.phone, "телефон", 32);
  if (phone.replace(/\D/g, "").length < 10 || phone.replace(/\D/g, "").length > 15) {
    throw new HttpError(400, "invalid_phone", "Введите корректный номер телефона.");
  }
  return {
    name: text(input.name, "имя", 80),
    email: normalizeEmail(input.email),
    phone,
    password: validatePassword(input.password)
  };
}

export function validateLoginInput(body) {
  const input = objectBody(body);
  return {
    email: normalizeEmail(input.email),
    password: validatePassword(input.password, { min: 1 })
  };
}

export function validateOrderId(value) {
  if (typeof value !== "string" || !uuidPattern.test(value)) {
    throw new HttpError(404, "not_found", "Заявка не найдена.");
  }
  return value;
}

export function validateQuote(body) {
  const input = objectBody(body);
  const amount = input.amountRub;
  if (!Number.isInteger(amount) || amount < 100 || amount > 1000000) {
    throw new HttpError(400, "invalid_price", "Стоимость должна быть целым числом от 100 до 1 000 000 ₽.");
  }
  return amount;
}

export function validateRating(body) {
  const input = objectBody(body);
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    throw new HttpError(400, "invalid_rating", "Оценка должна быть от 1 до 5.");
  }
  return input.rating;
}

export function validateAvailability(body) {
  const input = objectBody(body);
  if (typeof input.online !== "boolean") {
    throw new HttpError(400, "invalid_availability", "Укажите состояние линии.");
  }
  return input.online;
}

export function validateDriverStatus(body) {
  const input = objectBody(body);
  if (!["pending", "active", "blocked"].includes(input.status)) {
    throw new HttpError(400, "invalid_status", "Выберите корректный статус водителя.");
  }
  return input.status;
}

export function validateDriverId(body) {
  const input = objectBody(body);
  return validateOrderId(input.driverId);
}

export function validateNextDriverStatus(current, next) {
  if (!transitions[current]?.includes(next)) {
    throw new HttpError(409, "invalid_transition", "Нельзя перевести заявку в этот статус.");
  }
  return next;
}

export function orderDto(row) {
  return {
    id: row.id,
    status: row.status,
    from: row.from_address,
    to: row.to_address,
    carModel: row.car_model,
    carColor: row.car_color,
    carNumber: row.car_number,
    transmission: row.transmission,
    condition: row.client_condition,
    clientName: row.client_name,
    clientPhone: row.client_phone,
    pickupTime: row.pickup_time,
    comment: row.comment,
    driverId: row.driver_id,
    driverName: row.driver_name || null,
    quotedPriceRub: row.quoted_price_rub === null ? null : Number(row.quoted_price_rub),
    finalPriceRub: row.final_price_rub === null ? null : Number(row.final_price_rub),
    rating: row.rating === null ? null : Number(row.rating),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at
  };
}

export function userDto(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    status: row.status,
    isOnline: Boolean(row.is_online),
    createdAt: row.created_at
  };
}
