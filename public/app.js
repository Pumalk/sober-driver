(() => {
  "use strict";

  const CURRENT_ORDER_KEY = "sober-driver-current-order";
  const app = document.getElementById("app");
  const nav = document.getElementById("main-nav");
  const menuButton = document.getElementById("menu-button");
  const toast = document.getElementById("toast");
  const statusLabels = {
    pending: "Ищем водителя",
    accepted: "Водитель принял заявку",
    taxi_ordered: "Такси заказано",
    driver_en_route: "Водитель едет к вам",
    driver_arrived: "Водитель на месте",
    car_received: "Автомобиль принят",
    in_progress: "В пути",
    arrived: "Водитель прибыл",
    completed: "Поездка завершена",
    cancelled: "Заявка отменена"
  };
  const driverActions = {
    accepted: ["taxi_ordered", "Такси заказано"],
    taxi_ordered: ["driver_en_route", "Сел в такси"],
    driver_en_route: ["driver_arrived", "Прибыл к клиенту"],
    driver_arrived: ["car_received", "Принял автомобиль"],
    car_received: ["in_progress", "Начать поездку"],
    in_progress: ["arrived", "Прибыл в пункт назначения"],
    arrived: ["completed", "Завершить поездку"]
  };

  class ApiError extends Error {
    constructor(message, status = 0) {
      super(message);
      this.status = status;
    }
  }

  let state = {
    currentOrderId: safeStorageGet(localStorage, CURRENT_ORDER_KEY),
    currentOrder: null,
    currentUser: null,
    driverOrders: [],
    adminOrders: [],
    drivers: [],
    summary: null
  };
  const requestedView = new URLSearchParams(window.location.search).get("view");
  let view = ["admin", "driver"].includes(requestedView) ? requestedView : "home";
  let step = 1;
  let draft = {};
  let toastTimer;

  function safeStorageGet(storage, key) {
    try {
      return storage.getItem(key);
    } catch (error) {
      console.error("Browser storage is unavailable:", error);
      return null;
    }
  }

  function safeStorageSet(storage, key, value) {
    try {
      storage.setItem(key, value);
    } catch (error) {
      console.error("Browser storage is unavailable:", error);
      showToast("Не удалось сохранить данные в браузере.");
    }
  }

  function safeStorageRemove(storage, key) {
    try {
      storage.removeItem(key);
    } catch (error) {
      console.error("Browser storage is unavailable:", error);
    }
  }

  async function api(path, { method = "GET", body, token } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    let response;
    try {
      response = await fetch(path, {
        method,
        headers,
        credentials: "same-origin",
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      throw new ApiError("Нет связи с сервером. Попробуйте ещё раз.");
    }

    if (response.status === 204) return null;
    let result;
    try {
      result = await response.json();
    } catch (error) {
      throw new ApiError("Сервер вернул некорректный ответ.", response.status);
    }
    if (!response.ok) {
      throw new ApiError(result?.error?.message || "Не удалось выполнить запрос.", response.status);
    }
    return result;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[char]);
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
  }

  function scrollToTop() {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: 0, behavior: reducedMotion ? "auto" : "smooth" });
  }

  function updateNavigation() {
    document.querySelectorAll(".nav-link").forEach((item) => {
      item.classList.toggle("active", item.dataset.view === view);
    });
  }

  function setView(nextView) {
    view = nextView;
    nav.classList.remove("open");
    menuButton.setAttribute("aria-expanded", "false");
    updateNavigation();
    render();
    scrollToTop();
    app.focus({ preventScroll: true });

    if (view === "tracking") refreshCurrentOrder();
    if (view === "driver" && state.currentUser?.role === "driver") refreshDriver();
    if (view === "admin" && state.currentUser?.role === "admin") refreshAdmin();
  }

  function renderStep() {
    render();
    scrollToTop();
    const heading = app.querySelector(".step-panel h2");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }

  function getCurrentOrder() {
    return state.currentOrder;
  }

  function replaceOrder(updated) {
    if (state.currentOrder?.id === updated.id) state.currentOrder = updated;
    state.driverOrders = state.driverOrders.map((order) => order.id === updated.id ? updated : order);
    state.adminOrders = state.adminOrders.map((order) => order.id === updated.id ? updated : order);
  }

  function formatDate(value) {
    if (!value) return "—";
    return new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
  }

  function statusClass(status) {
    if (status === "cancelled") return "danger";
    if (status === "pending") return "warning";
    return "";
  }

  function render() {
    updateNavigation();
    if (view === "booking") app.innerHTML = renderBooking();
    else if (view === "tracking") app.innerHTML = renderTracking();
    else if (view === "driver") app.innerHTML = renderDriver();
    else if (view === "admin") app.innerHTML = renderAdmin();
    else app.innerHTML = renderHome();
  }

  function renderHome() {
    const order = getCurrentOrder();
    const hasOpenOrder = order && !["completed", "cancelled"].includes(order.status);
    return `
      <section class="hero">
        <div class="hero-copy">
          <span class="eyebrow">Поездка на вашем автомобиле</span>
          <h1>За рулём — трезвый водитель.</h1>
          <p>Водитель приедет к вам на такси и отвезёт домой на вашем автомобиле. Вы едете пассажиром.</p>
          <button class="button large" type="button" data-action="start-booking">${hasOpenOrder ? "Открыть заявку" : "Составить заявку"} <span class="button-arrow" aria-hidden="true">→</span></button>
          <span class="hero-caption">Улан-Удэ <span aria-hidden="true">/</span> поездки по городу</span>
        </div>
        <div class="hero-visual" aria-hidden="true">
          <span class="visual-kicker">ДВА ЭТАПА · ОДНА ПОЕЗДКА</span>
          <svg class="route-illustration" viewBox="0 0 560 390" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path class="map-road" d="M-20 305C84 245 133 343 239 278S391 165 594 207" />
            <path class="map-road map-road-secondary" d="M73 -20C93 72 191 86 180 173S112 276 179 410M367 -10C316 74 394 119 350 196S334 292 405 412M-15 119C84 155 150 113 234 155S376 264 583 298" />
            <path class="map-route" d="M91 286C170 231 220 296 288 249S386 152 472 188" />
            <circle class="route-origin" cx="91" cy="286" r="13" />
            <circle class="route-destination" cx="472" cy="188" r="15" />
            <circle class="route-destination-core" cx="472" cy="188" r="5" />
            <g transform="translate(255 205) rotate(-25)">
              <g class="map-car">
                <path d="M-36 7-29-12c2-6 7-10 14-10h30c7 0 12 4 14 10l7 19v22h-72V7Z" />
                <path class="car-window" d="m-20-10 4-8h26l5 8v10h-35v-10Z" />
                <path class="car-wheel" d="M-25 29a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm50 0a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z" />
                <path class="car-light" d="M-35 7h8m54 0h8" />
              </g>
            </g>
            <text class="map-label" x="48" y="327">ВОДИТЕЛЬ ПРИЕЗЖАЕТ</text>
            <text class="map-label" x="393" y="222">ВАШ АВТОМОБИЛЬ</text>
          </svg>
          <div class="visual-note"><span class="visual-note-line"></span><span><strong>Сначала — к вам</strong><small>Водитель добирается на такси</small></span></div>
        </div>
      </section>
      <section class="process-section" id="how-it-works" aria-label="Как проходит поездка">
        <div class="section-heading"><span class="eyebrow">Как это устроено</span><p>От двери до пункта назначения — три понятных шага.</p></div>
        <div class="features">
          <article class="feature"><span class="feature-index">01</span><h3>Укажите маршрут</h3><p>Адрес подачи, пункт назначения и несколько деталей об автомобиле.</p></article>
          <article class="feature"><span class="feature-index">02</span><h3>Передайте автомобиль</h3><p>Водитель приедет к вам на такси. Вы сверите машину и передадите ключи.</p></article>
          <article class="feature"><span class="feature-index">03</span><h3>Едьте пассажиром</h3><p>Водитель отвезёт вас по маршруту на вашем автомобиле.</p></article>
        </div>
      </section>
      ${order ? `<section class="card home-order"><div class="order-head"><h3>${hasOpenOrder ? "Текущая заявка" : "Последняя заявка"}</h3><span class="status-pill ${statusClass(order.status)}">${escapeHtml(statusLabels[order.status])}</span></div><p class="muted">${escapeHtml(order.from)} → ${escapeHtml(order.to)}</p><button class="button secondary" type="button" data-action="track">Открыть заявку</button></section>` : ""}
      <div class="prototype-notice"><span class="prototype-indicator" aria-hidden="true"></span><span><strong>Стоимость подтверждает оператор</strong> — расчёт маршрута и онлайн-оплата пока не подключены.</span></div>
    `;
  }

  function renderBooking() {
    const labels = ["Маршрут", "Автомобиль", "Подтверждение"];
    const stepper = `<div class="stepper" aria-label="Шаг ${step} из 3">${labels.map((label, index) => `<div class="step ${index + 1 === step ? "current" : ""} ${index + 1 < step ? "done" : ""}"><span class="step-number">${index + 1 < step ? '<svg class="step-check" viewBox="0 0 20 20" aria-hidden="true"><path d="m4 10 4 4 8-8"/></svg>' : index + 1}</span><span>${label}</span></div>`).join("")}</div>`;
    const panel = step === 1 ? renderAddressStep() : step === 2 ? renderCarStep() : renderConfirmStep();
    return `
      <div class="page-heading"><div><span class="eyebrow">Новая заявка</span><h1>Поездка на вашем автомобиле</h1><p>Укажите маршрут, автомобиль и контакт для связи.</p></div></div>
      ${stepper}${panel}
    `;
  }

  function renderAddressStep() {
    return `<section class="step-panel"><h2>Куда вас отвезти?</h2><p>Укажите место, где вас забрать, и пункт назначения.</p>
      <form id="address-form" novalidate><div class="form-grid">
        <div class="field full"><label for="from">Откуда</label><input id="from" name="from" autocomplete="street-address" placeholder="Например, ул. Ленина, 10" required value="${escapeHtml(draft.from || "")}"></div>
        <div class="field full"><label for="to">Куда</label><input id="to" name="to" autocomplete="street-address" placeholder="Например, ул. Терешковой, 5" required value="${escapeHtml(draft.to || "")}"></div>
      </div>
      <div class="notice">Адреса не проверяются картой. Стоимость и маршрут подтвердит оператор.</div>
      <div class="form-actions"><span></span><button class="button large" type="submit">Далее →</button></div></form></section>`;
  }

  function renderCarStep() {
    return `<section class="step-panel"><h2>Расскажите о машине</h2><p>Точный цвет и коробка передач помогут водителю найти автомобиль и сесть за руль.</p>
      <form id="car-form" novalidate><div class="form-grid">
        <div class="field"><label for="car-model">Марка и модель</label><input id="car-model" name="carModel" placeholder="Например, Toyota Camry" required value="${escapeHtml(draft.carModel || "")}"></div>
        <div class="field"><label for="car-color">Цвет</label><input id="car-color" name="carColor" placeholder="Например, серебристый" required value="${escapeHtml(draft.carColor || "")}"></div>
        <div class="field"><label for="car-number">Госномер <span class="muted">(необязательно)</span></label><input id="car-number" name="carNumber" placeholder="А000АА 03" value="${escapeHtml(draft.carNumber || "")}"></div>
        <div class="field"><span class="field-label">Коробка передач</span><div class="choice-row">
          <label class="choice"><input type="radio" name="transmission" value="Автомат" ${draft.transmission === "Автомат" ? "checked" : ""} required><span>Автомат</span></label>
          <label class="choice"><input type="radio" name="transmission" value="Механика" ${draft.transmission === "Механика" ? "checked" : ""} required><span>Механика</span></label>
        </div></div>
        <div class="field"><span class="field-label">Как вы себя чувствуете?</span><div class="choice-row">
          <label class="choice"><input type="radio" name="condition" value="Слегка выпил" ${draft.condition === "Слегка выпил" ? "checked" : ""} required><span>Слегка выпил</span></label>
          <label class="choice"><input type="radio" name="condition" value="Сильно пьян" ${draft.condition === "Сильно пьян" ? "checked" : ""} required><span>Сильно пьян</span></label>
        </div></div>
      </div><div class="form-actions"><button class="button secondary" type="button" data-action="previous-step">← Назад</button><button class="button large" type="submit">Далее →</button></div></form></section>`;
  }

  function renderConfirmStep() {
    return `<section class="step-panel"><h2>Проверьте заявку</h2><p>Оставьте контактные данные. Оператор свяжется, чтобы подтвердить маршрут и стоимость.</p>
      <div class="route-preview"><div class="route-dots"><span></span><span></span></div><div class="route-labels"><span>Откуда: ${escapeHtml(draft.from)}</span><span>Куда: ${escapeHtml(draft.to)}</span></div></div>
      <div class="summary-grid">
        <div class="summary-item"><small>Автомобиль</small><strong>${escapeHtml(draft.carModel)}, ${escapeHtml(draft.carColor)}</strong></div>
        <div class="summary-item"><small>Коробка</small><strong>${escapeHtml(draft.transmission)}</strong></div>
        <div class="summary-item"><small>Госномер</small><strong>${escapeHtml(draft.carNumber || "Не указан")}</strong></div>
        <div class="summary-item"><small>Состояние</small><strong>${escapeHtml(draft.condition)}</strong></div>
      </div>
      <form id="confirm-form" novalidate><div class="form-grid form-grid-spaced">
        <div class="field"><label for="client-name">Ваше имя</label><input id="client-name" name="clientName" autocomplete="name" placeholder="Как к вам обращаться" required value="${escapeHtml(draft.clientName || "")}"></div>
        <div class="field"><label for="client-phone">Телефон</label><input id="client-phone" name="clientPhone" type="tel" autocomplete="tel" inputmode="tel" placeholder="+7 900 000-00-00" required value="${escapeHtml(draft.clientPhone || "")}"></div>
        <div class="field"><label for="pickup-time">Время подачи</label><select id="pickup-time" name="pickupTime"><option value="Сейчас" ${!draft.pickupTime || draft.pickupTime === "Сейчас" ? "selected" : ""}>Сейчас</option><option value="Через 1 час" ${draft.pickupTime === "Через 1 час" ? "selected" : ""}>Через 1 час</option><option value="Через 2 часа" ${draft.pickupTime === "Через 2 часа" ? "selected" : ""}>Через 2 часа</option><option value="Через 3 часа" ${draft.pickupTime === "Через 3 часа" ? "selected" : ""}>Через 3 часа</option></select></div>
        <div class="field"><label for="comment">Комментарий <span class="muted">(необязательно)</span></label><input id="comment" name="comment" placeholder="Подъезд, ориентир..." value="${escapeHtml(draft.comment || "")}"></div>
      </div>
      <label class="consent-row"><input type="checkbox" name="personalDataConsent" value="true" ${draft.personalDataConsent ? "checked" : ""} required><span>Согласен на обработку персональных данных по <a href="consent.html" target="_blank" rel="noopener">тексту согласия</a> и ознакомлен с <a href="privacy.html" target="_blank" rel="noopener">политикой конфиденциальности</a>.</span></label>
      <div class="price-box"><span><strong>Стоимость поездки</strong><br><span class="muted">Уточнит оператор после проверки маршрута</span></span><strong>По запросу</strong></div>
      <div class="notice">Заявка будет сохранена на сервере. Оператор свяжется с вами для подтверждения.</div>
      <div class="form-actions"><button class="button secondary" type="button" data-action="previous-step">← Назад</button><button class="button large" type="submit">Отправить заявку</button></div></form></section>`;
  }

  function renderTracking() {
    const order = getCurrentOrder();
    if (!order) return `<section class="empty-state card"><strong>Заявка не найдена</strong><p>Составьте заявку, чтобы увидеть этапы поездки.</p><button class="button" type="button" data-action="start-booking">Составить заявку</button></section>`;
    const stages = ["pending", "accepted", "taxi_ordered", "driver_en_route", "driver_arrived", "car_received", "in_progress", "arrived", "completed"];
    const currentIndex = stages.indexOf(order.status);
    const price = order.finalPriceRub || order.quotedPriceRub;
    return `<div class="page-heading"><div><span class="eyebrow">Заявка №${escapeHtml(order.id.slice(-6).toUpperCase())}</span><h1>Статус поездки</h1><p>Создана ${formatDate(order.createdAt)}</p></div><span class="status-pill ${statusClass(order.status)}">${escapeHtml(statusLabels[order.status])}</span></div>
      <div class="track-layout"><section class="card"><h2>Этапы поездки</h2><div class="timeline">${stages.map((status, index) => `<div class="timeline-item ${index <= currentIndex && order.status !== "cancelled" ? "done" : ""} ${status === order.status ? "current" : ""}">${escapeHtml(statusLabels[status])}${status === order.status ? `<small>Текущий статус</small>` : ""}</div>`).join("")}${order.status === "cancelled" ? `<div class="timeline-item done">Заявка отменена</div>` : ""}</div></section>
      <aside class="card"><h3>Детали поездки</h3><div class="order-route"><span><svg class="route-marker route-marker-start" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/></svg>${escapeHtml(order.from)}</span><span><svg class="route-marker route-marker-end" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12Z"/><circle cx="12" cy="9" r="2.2"/></svg>${escapeHtml(order.to)}</span></div><hr class="rule"><p><span class="muted">Автомобиль</span><br><strong>${escapeHtml(order.carModel)} · ${escapeHtml(order.carColor)}</strong></p><p><span class="muted">Водитель</span><br><strong>${order.driverName ? escapeHtml(order.driverName) : "Назначается"}</strong></p><p><span class="muted">Стоимость</span><br><strong>${price ? `${Number(price).toLocaleString("ru-RU")} ₽` : "Уточняется оператором"}</strong></p>${order.status === "pending" ? `<button class="button danger" type="button" data-action="cancel-order">Отменить заявку</button>` : ""}${order.status === "completed" && !order.rating ? `<div><p class="rating-label">Оцените поездку</p><div class="rating-row" role="group" aria-label="Оценка поездки">${[1,2,3,4,5].map((rating) => `<button class="rating-star" type="button" data-action="rate" data-rating="${rating}" aria-label="${rating} из 5"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3Z"/></svg></button>`).join("")}</div></div>` : order.rating ? `<p class="notice">Спасибо за оценку поездки.</p>` : ""}</aside></div>
      <div class="form-actions"><button class="button secondary" type="button" data-action="home">На главную</button></div>`;
  }

  function renderLogin(role) {
    const admin = role === "admin";
    const title = admin ? "Вход для оператора" : "Вход для водителя";
    const message = admin
      ? "Используйте учётную запись администратора, заданную в переменных окружения."
      : "Учётную запись создаёт администратор после проверки документов.";
    return `<div class="page-heading"><div><span class="eyebrow">Защищённый доступ</span><h1>${title}</h1><p>${message}</p></div></div>
      <section class="step-panel login-panel"><form id="operator-login-form" data-role="${role}" novalidate>
        <div class="form-grid">
          <div class="field full"><label for="login-email">Электронная почта</label><input id="login-email" name="email" type="email" autocomplete="username" required maxlength="254"></div>
          <div class="field full"><label for="login-password">Пароль</label><input id="login-password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="200"></div>
        </div>
        <div class="form-actions"><button class="button" type="submit">Войти</button></div>
      </form></section>`;
  }

  function renderAccessDenied(expectedRole) {
    const message = expectedRole === "admin" ? "Для панели требуется учётная запись администратора." : "Этот раздел доступен водителю.";
    return `<section class="empty-state card"><strong>Нет доступа</strong><p>${message}</p><button class="button secondary" type="button" data-action="logout">Выйти</button></section>`;
  }

  function renderDriverOrder(order) {
    const next = driverActions[order.status];
    const mine = order.driverId === state.currentUser?.id;
    return `<article class="card order-card"><div class="order-head"><h3>Заявка №${escapeHtml(order.id.slice(-6).toUpperCase())}</h3><span class="status-pill ${statusClass(order.status)}">${escapeHtml(statusLabels[order.status])}</span></div>
      <div class="order-route"><span><svg class="route-marker route-marker-start" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/></svg>${escapeHtml(order.from)}</span><span><svg class="route-marker route-marker-end" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12Z"/><circle cx="12" cy="9" r="2.2"/></svg>${escapeHtml(order.to)}</span></div>
      <div class="order-meta"><span class="tag">${escapeHtml(order.clientName)}</span><span class="tag">${escapeHtml(order.carModel)}</span><span class="tag">${escapeHtml(order.carColor)}</span><span class="tag">${escapeHtml(order.transmission)}</span></div>
      <div class="order-foot"><span class="muted">${escapeHtml(order.condition)} · ${escapeHtml(order.pickupTime)}${mine ? ` · ${escapeHtml(order.clientPhone)}` : ""}</span>${order.status === "pending" ? `<button class="button" type="button" data-action="accept-order" data-id="${escapeHtml(order.id)}" ${state.currentUser.isOnline ? "" : "disabled"}>Принять заявку</button>` : mine && next ? `<button class="button" type="button" data-action="advance-order" data-id="${escapeHtml(order.id)}" data-status="${next[0]}">${escapeHtml(next[1])}</button>` : ""}</div>
      ${mine && order.status === "accepted" ? `<p class="notice">Закажите такси для себя и отметьте это кнопкой выше. Заказ такси выполняется вне сервиса.</p>` : ""}
      ${mine && order.status === "driver_arrived" ? `<p class="notice">Сверьте автомобиль и документы с клиентом до передачи ключей.</p>` : ""}
    </article>`;
  }

  function renderDriver() {
    if (!state.currentUser) return renderLogin("driver");
    if (state.currentUser.role !== "driver") return renderAccessDenied("driver");
    const availability = state.currentUser.isOnline;
    return `<div class="page-heading"><div><span class="eyebrow">Рабочее место</span><h1>Заявки водителя</h1><p>На линии отображаются новые заявки и ваши текущие поездки.</p></div><button class="button ${availability ? "secondary" : ""}" type="button" data-action="toggle-online">${availability ? "На линии · выключить" : "Выйти на линию"}</button></div>
      <div class="driver-grid">${state.driverOrders.length ? state.driverOrders.map(renderDriverOrder).join("") : `<section class="empty-state card"><strong>${availability ? "Новых заявок пока нет" : "Вы не на линии"}</strong><p>${availability ? "Новая заявка появится здесь." : "Включите режим «На линии», чтобы получать новые заявки."}</p></section>`}</div>
      <section class="card safety-card"><h3>Перед каждой поездкой</h3><p class="muted">Не садитесь за руль, если не можете безопасно вести автомобиль. Сверьте документы и состояние машины до передачи ключей.</p><button class="button secondary" type="button" data-action="logout">Выйти из аккаунта</button></section>`;
  }

  function renderAdminOrder(order) {
    const availableDrivers = state.drivers.filter((driver) => driver.status === "active" && driver.isOnline);
    const canAssign = ["pending", "accepted"].includes(order.status);
    return `<article class="card order-card admin-order-card"><div class="order-head"><h3>Заявка №${escapeHtml(order.id.slice(-6).toUpperCase())}</h3><span class="status-pill ${statusClass(order.status)}">${escapeHtml(statusLabels[order.status])}</span></div>
      <div class="order-route"><span>${escapeHtml(order.clientName)} · ${escapeHtml(order.clientPhone)}</span><span>${escapeHtml(order.from)} → ${escapeHtml(order.to)}</span></div>
      <div class="order-meta"><span class="tag">${escapeHtml(order.carModel)} · ${escapeHtml(order.carColor)}</span><span class="tag">${escapeHtml(order.transmission)}</span><span class="tag">${escapeHtml(order.condition)}</span><span class="tag">${formatDate(order.createdAt)}</span></div>
      <p class="order-assignee"><span class="muted">Водитель:</span> ${escapeHtml(order.driverName || "не назначен")}</p>
      ${canAssign ? `<div class="admin-order-tools">
        <form class="inline-form" data-form="quote" data-id="${escapeHtml(order.id)}"><label for="price-${escapeHtml(order.id)}">Цена, ₽</label><input id="price-${escapeHtml(order.id)}" name="amountRub" type="number" min="100" max="1000000" step="1" value="${order.quotedPriceRub || ""}" required><button class="button secondary" type="submit">Сохранить</button></form>
        <form class="inline-form" data-form="assign" data-id="${escapeHtml(order.id)}"><label for="driver-${escapeHtml(order.id)}">Назначить водителя</label><select id="driver-${escapeHtml(order.id)}" name="driverId" required ${availableDrivers.length ? "" : "disabled"}><option value="">Выберите</option>${availableDrivers.map((driver) => `<option value="${escapeHtml(driver.id)}" ${driver.id === order.driverId ? "selected" : ""}>${escapeHtml(driver.name)}</option>`).join("")}</select><button class="button secondary" type="submit" ${availableDrivers.length ? "" : "disabled"}>Назначить</button></form>
      </div>` : `<p class="muted">Стоимость: ${order.quotedPriceRub ? `${Number(order.quotedPriceRub).toLocaleString("ru-RU")} ₽` : "не указана"}</p>`}
    </article>`;
  }

  function renderDriverAdmin(driver) {
    const statusText = { pending: "Ожидает проверки", active: "Активен", blocked: "Заблокирован" }[driver.status];
    return `<article class="driver-admin-row"><div><strong>${escapeHtml(driver.name)}</strong><span>${escapeHtml(driver.email)} · ${escapeHtml(driver.phone || "")}</span></div><span class="status-pill ${driver.status === "pending" ? "warning" : driver.status === "blocked" ? "danger" : ""}">${statusText}${driver.isOnline ? " · на линии" : ""}</span><div class="driver-admin-actions">${driver.status !== "active" ? `<button class="button secondary" type="button" data-action="driver-status" data-id="${escapeHtml(driver.id)}" data-status="active">Активировать</button>` : ""}${driver.status !== "blocked" ? `<button class="button danger" type="button" data-action="driver-status" data-id="${escapeHtml(driver.id)}" data-status="blocked">Заблокировать</button>` : ""}</div></article>`;
  }

  function renderAdmin() {
    if (!state.currentUser) return renderLogin("admin");
    if (state.currentUser.role !== "admin") return renderAccessDenied("admin");
    const summary = state.summary || { total: 0, active: 0, completed: 0 };
    return `<div class="page-heading"><div><span class="eyebrow">Операционная панель</span><h1>Заявки и водители</h1><p>Вы вошли как ${escapeHtml(state.currentUser.email)}.</p></div><button class="button secondary" type="button" data-action="logout">Выйти</button></div>
      <div class="metrics"><div class="metric"><small>Всего заявок</small><strong>${summary.total}</strong></div><div class="metric"><small>Активные</small><strong>${summary.active}</strong></div><div class="metric"><small>Завершённые</small><strong>${summary.completed}</strong></div></div>
      <section class="card"><div class="order-head"><h2>Очередь заявок</h2><button class="button secondary" type="button" data-action="refresh-admin">Обновить</button></div>
        ${state.adminOrders.length ? `<div class="admin-orders">${state.adminOrders.map(renderAdminOrder).join("")}</div>` : `<div class="empty-state"><strong>Заявок пока нет</strong><p>Новые заявки появятся здесь.</p></div>`}
      </section>
      <section class="card admin-drivers"><div class="order-head"><h2>Водители</h2><span class="muted">${state.drivers.length} профилей</span></div>
        <p class="notice">Проверяйте документы вне сайта и активируйте профиль только после ручной проверки.</p>
        <form id="driver-create-form" class="driver-create-form" novalidate><h3>Добавить водителя</h3><div class="form-grid">
          <div class="field"><label for="driver-name">Имя</label><input id="driver-name" name="name" required maxlength="80"></div>
          <div class="field"><label for="driver-email">Почта для входа</label><input id="driver-email" name="email" type="email" required maxlength="254"></div>
          <div class="field"><label for="driver-phone">Телефон</label><input id="driver-phone" name="phone" type="tel" required maxlength="32"></div>
          <div class="field"><label for="driver-password">Временный пароль</label><input id="driver-password" name="password" type="password" minlength="12" maxlength="200" required></div>
        </div><button class="button secondary" type="submit">Создать профиль</button></form>
        <div class="driver-admin-list">${state.drivers.length ? state.drivers.map(renderDriverAdmin).join("") : `<p class="muted">Профили водителей ещё не созданы.</p>`}</div>
      </section>`;
  }

  async function refreshCurrentOrder({ silent = false } = {}) {
    const id = state.currentOrderId;
    const token = id && safeStorageGet(sessionStorage, `sober-order-token:${id}`);
    if (!id || !token) {
      if (id) {
        state.currentOrderId = null;
        safeStorageRemove(localStorage, CURRENT_ORDER_KEY);
      }
      return;
    }
    try {
      const result = await api(`/api/orders/${encodeURIComponent(id)}`, { token });
      state.currentOrder = result.order;
      if (view === "home" || view === "tracking") render();
    } catch (error) {
      if (error.status === 404) {
        state.currentOrderId = null;
        state.currentOrder = null;
        safeStorageRemove(localStorage, CURRENT_ORDER_KEY);
        safeStorageRemove(sessionStorage, `sober-order-token:${id}`);
      } else if (!silent) {
        showToast(error.message);
      }
    }
  }

  async function refreshDriver({ silent = false } = {}) {
    if (state.currentUser?.role !== "driver") return;
    try {
      const [session, result] = await Promise.all([
        api("/api/auth/session"),
        api("/api/driver/orders")
      ]);
      state.currentUser = session.user;
      state.driverOrders = result.orders;
      if (view === "driver") render();
    } catch (error) {
      if (error.status === 401) {
        state.currentUser = null;
        render();
      } else if (!silent) {
        showToast(error.message);
      }
    }
  }

  async function refreshAdmin({ silent = false } = {}) {
    if (state.currentUser?.role !== "admin") return;
    try {
      const [summary, orders, drivers] = await Promise.all([
        api("/api/admin/summary"),
        api("/api/admin/orders"),
        api("/api/admin/drivers")
      ]);
      state.summary = summary;
      state.adminOrders = orders.orders;
      state.drivers = drivers.drivers;
      if (view === "admin") render();
    } catch (error) {
      if (error.status === 401) {
        state.currentUser = null;
        render();
      } else if (!silent) {
        showToast(error.message);
      }
    }
  }

  async function restoreSession() {
    try {
      const result = await api("/api/auth/session");
      state.currentUser = result.user;
      if (view === "driver" || view === "admin") setView(view);
    } catch (error) {
      if (error.status !== 401) showToast(error.message);
    }
  }

  async function createOrder(values) {
    const result = await api("/api/orders", { method: "POST", body: { ...draft, ...values } });
    state.currentOrder = result.order;
    state.currentOrderId = result.order.id;
    safeStorageSet(localStorage, CURRENT_ORDER_KEY, result.order.id);
    safeStorageSet(sessionStorage, `sober-order-token:${result.order.id}`, result.accessToken);
    draft = {};
    setView("tracking");
    showToast("Заявка отправлена оператору.");
  }

  async function updateDriverStatus(id, status) {
    const result = await api(`/api/driver/orders/${encodeURIComponent(id)}/status`, { method: "PATCH", body: { status } });
    replaceOrder(result.order);
    await refreshDriver({ silent: true });
    if (view === "tracking") render();
    showToast(`Статус обновлён: ${statusLabels[result.order.status]}`);
  }

  async function submitForm(form) {
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form).entries());
    const submitButton = form.querySelector('[type="submit"]');
    if (submitButton) submitButton.disabled = true;
    try {
      if (form.id === "address-form") {
        draft = { ...draft, ...values };
        step = 2;
        renderStep();
      } else if (form.id === "car-form") {
        draft = { ...draft, ...values };
        step = 3;
        renderStep();
      } else if (form.id === "confirm-form") {
        const digitCount = String(values.clientPhone).replace(/\D/g, "").length;
        if (digitCount < 10 || digitCount > 15) {
          const phone = document.getElementById("client-phone");
          phone.setCustomValidity("Введите корректный номер телефона.");
          phone.reportValidity();
          phone.setCustomValidity("");
          return;
        }
        values.personalDataConsent = values.personalDataConsent === "true";
        await createOrder(values);
      } else if (form.id === "operator-login-form") {
        const result = await api("/api/auth/login", { method: "POST", body: values });
        state.currentUser = result.user;
        setView(result.user.role === "admin" ? "admin" : "driver");
        showToast("Вы вошли в систему.");
      } else if (form.id === "driver-create-form") {
        await api("/api/admin/drivers", { method: "POST", body: values });
        form.reset();
        await refreshAdmin();
        showToast("Профиль водителя создан. Проверьте документы и активируйте его.");
      } else if (form.dataset.form === "quote") {
        const result = await api(`/api/admin/orders/${encodeURIComponent(form.dataset.id)}/quote`, {
          method: "PATCH",
          body: { amountRub: Number(values.amountRub) }
        });
        replaceOrder(result.order);
        await refreshAdmin({ silent: true });
        showToast("Стоимость сохранена.");
      } else if (form.dataset.form === "assign") {
        const result = await api(`/api/admin/orders/${encodeURIComponent(form.dataset.id)}/assign`, {
          method: "PATCH",
          body: { driverId: values.driverId }
        });
        replaceOrder(result.order);
        await refreshAdmin({ silent: true });
        showToast("Водитель назначен.");
      }
    } catch (error) {
      showToast(error.message);
    } finally {
      if (submitButton?.isConnected) submitButton.disabled = false;
    }
  }

  async function exportOrders() {
    const result = await api("/api/admin/orders");
    const header = ["Номер", "Создана", "Имя", "Телефон", "Откуда", "Куда", "Автомобиль", "Статус"];
    const rows = result.orders.map((order) => [
      order.id, order.createdAt, order.clientName, order.clientPhone,
      order.from, order.to, order.carModel, statusLabels[order.status]
    ]);
    const csv = [header, ...rows].map((row) => row.map((cell) => {
      const value = String(cell ?? "");
      const safeValue = /^[\s\u0000-\u001f]*[=+\-@]/.test(value) ? `'${value}` : value;
      return `"${safeValue.replace(/"/g, '""')}"`;
    }).join(";")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "orders.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  async function handleAction(action, button) {
    if (action === "start-booking") {
      const order = getCurrentOrder();
      if (order && !["completed", "cancelled"].includes(order.status)) setView("tracking");
      else { step = 1; draft = {}; setView("booking"); }
    } else if (action === "previous-step") {
      const form = app.querySelector("form");
      if (form) draft = { ...draft, ...Object.fromEntries(new FormData(form).entries()) };
      step = Math.max(1, step - 1);
      renderStep();
    } else if (action === "track") {
      setView("tracking");
    } else if (action === "cancel-order") {
      if (!window.confirm("Отменить заявку?")) return;
      const order = getCurrentOrder();
      const token = order && safeStorageGet(sessionStorage, `sober-order-token:${order.id}`);
      const result = await api(`/api/orders/${encodeURIComponent(order.id)}/cancel`, { method: "POST", token });
      state.currentOrder = result.order;
      render();
      showToast("Заявка отменена.");
    } else if (action === "home") {
      setView("home");
    } else if (action === "driver-view") {
      setView("driver");
    } else if (action === "toggle-online") {
      const result = await api("/api/driver/availability", {
        method: "PATCH",
        body: { online: !state.currentUser.isOnline }
      });
      state.currentUser = result.user;
      await refreshDriver({ silent: true });
      render();
    } else if (action === "accept-order") {
      await api(`/api/driver/orders/${encodeURIComponent(button.dataset.id)}/accept`, { method: "POST", body: {} });
      await refreshDriver({ silent: true });
      showToast("Заявка принята.");
    } else if (action === "advance-order") {
      await updateDriverStatus(button.dataset.id, button.dataset.status);
    } else if (action === "driver-status") {
      await api(`/api/admin/drivers/${encodeURIComponent(button.dataset.id)}/status`, {
        method: "PATCH",
        body: { status: button.dataset.status }
      });
      await refreshAdmin({ silent: true });
      showToast(button.dataset.status === "active" ? "Профиль водителя активирован." : "Профиль водителя заблокирован.");
    } else if (action === "refresh-admin") {
      await refreshAdmin();
    } else if (action === "logout") {
      await api("/api/auth/logout", { method: "POST", body: {} });
      state.currentUser = null;
      state.driverOrders = [];
      state.adminOrders = [];
      setView("home");
      showToast("Вы вышли из системы.");
    } else if (action === "export") {
      await exportOrders();
    } else if (action === "rate") {
      const order = getCurrentOrder();
      const token = order && safeStorageGet(sessionStorage, `sober-order-token:${order.id}`);
      const result = await api(`/api/orders/${encodeURIComponent(order.id)}/rating`, {
        method: "POST",
        token,
        body: { rating: Number(button.dataset.rating) }
      });
      state.currentOrder = result.order;
      render();
      showToast("Спасибо за оценку.");
    }
  }

  document.addEventListener("click", (event) => {
    const viewButton = event.target.closest("[data-view]");
    if (viewButton) {
      event.preventDefault();
      setView(viewButton.dataset.view);
      return;
    }
    const button = event.target.closest("[data-action]");
    if (button) {
      handleAction(button.dataset.action, button).catch((error) => showToast(error.message));
      return;
    }
    if (!nav.contains(event.target) && !menuButton.contains(event.target)) {
      nav.classList.remove("open");
      menuButton.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("submit", (event) => {
    if (!(event.target instanceof HTMLFormElement)) return;
    event.preventDefault();
    submitForm(event.target);
  });

  menuButton.addEventListener("click", () => {
    const open = nav.classList.toggle("open");
    menuButton.setAttribute("aria-expanded", String(open));
  });

  async function initialize() {
    render();
    await Promise.all([restoreSession(), refreshCurrentOrder({ silent: true })]);
  }

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("./service-worker.js").catch((error) => console.error("Service worker registration failed:", error));
  }

  window.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    if (view === "tracking") refreshCurrentOrder({ silent: true });
    if (view === "driver") refreshDriver({ silent: true });
    if (view === "admin") refreshAdmin({ silent: true });
  }, 15000);

  initialize();
})();
