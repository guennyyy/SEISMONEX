import { firebaseConfig, DB, FIELDS, SETTINGS }
  from "./firebase-config.js";

/* =========================================
   SEISMONEX - MAIN APPLICATION
   Firebase + MPU6050 + SW-420 + Piezo + USGS
========================================= */

const $ = selector => document.querySelector(selector);

const num = value => {
  if (value === null || value === undefined || value === "") {
    return NaN;
  }
  return Number(value);
};

const fmt = (value, decimals = 3) =>
  Number.isFinite(value) ? value.toFixed(decimals) : "—";

const safe = value =>
  value === undefined || value === null || value === ""
    ? "—"
    : String(value);

const escapeHtml = value =>
  String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[character]));

function getSaved(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function timeText(value) {
  let time = Number(value);

  if (Number.isFinite(time) && time > 0) {
    if (time < 1e12) time *= 1000;
    return new Date(time).toLocaleString();
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleString();
}

/* =========================================
   APPLICATION STATE
========================================= */

let settings = getSaved("seismonex.settings", {
  location: "",
  lat: "",
  lon: "",
  warn: SETTINGS.warnG,
  crit: SETTINGS.critG,
  notify: true,
  calibration: null
});

let history = getSaved("seismonex.events", []);
let contacts = getSaved("seismonex.contacts", []);

let latest = null;
let lastUpdate = 0;
let activeEventId = null;
let paused = false;
let calibrationSession = null;
let calibrationTimer = null;

let recoveredActiveEvents = false;
history.forEach(event => {
  if (event.startTime && !event.ended) {
    event.ended = true;
    event.interrupted = true;
    event.endTime ??= event.time;
    event.durationMs = Math.max(0, (event.endTime ?? event.startTime) - event.startTime);
    recoveredActiveEvents = true;
  }
});
if (recoveredActiveEvents) save("seismonex.events", history);

let motionChart = null;
let axisChart = null;
let lastUsgsFetch = 0;

const pages = {
  dashboard: [
    "Dashboard",
    "Live sensor readings and earthquake reports"
  ],
  live: [
    "Sensor data",
    "Individual sensor outputs and movement"
  ],
  bmkg: [
    "Philippines Earthquake Update",
    "Recent USGS events in and around the Philippines"
  ],
  alerts: [
    "Safety guide",
    "Earthquake preparedness information"
  ],
  history: [
    "Event history",
    "Recorded sensor warning and critical events"
  ],
  contacts: [
    "Emergency contacts",
    "Emergency personnel"
  ],
  settings: [
    "Settings",
    "Configure monitoring and installation location"
  ]
};

/* =========================================
   UI HELPERS
========================================= */

function toast(message) {
  const element = $("#toast");

  if (!element) return;

  element.textContent = message;
  element.classList.add("show");

  setTimeout(() => {
    element.classList.remove("show");
  }, 2500);
}

function showBanner(message) {
  const element = $("#banner");

  if (!element) return;

  element.hidden = !message;
  element.textContent = message || "";
}

function setPill(selector, state, text) {
  const element = $(selector);

  if (!element) return;

  element.textContent = text;
  element.dataset.state = state;
}

function setDecision(name, state, text) {
  const dot = $(`#decision${name}Dot`);
  const label = $(`#decision${name}`);

  if (dot) dot.dataset.state = state;
  if (label) label.textContent = text;
}

/* =========================================
   CHARTS
========================================= */

function initCharts() {
  if (!window.Chart) {
    console.warn("Chart.js is not loaded.");
    return;
  }

  const dark =
    document.documentElement.dataset.theme === "dark";

  const tick = dark ? "#9ab2ce" : "#647a95";
  const grid = dark ? "#24435f" : "#d8e4f1";

  const baseOptions = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,

    interaction: {
      mode: "index",
      intersect: false
    },

    scales: {
      x: {
        ticks: {
          color: tick,
          maxTicksLimit: 6
        },
        grid: {
          color: grid
        }
      },

      y: {
        ticks: {
          color: tick
        },
        grid: {
          color: grid
        }
      }
    },

    plugins: {
      legend: {
        labels: {
          color: tick
        }
      }
    }
  };

  const dataset = (label, color, axis = "y") => ({
    label,
    data: [],
    borderColor: color,
    backgroundColor: color,
    borderWidth: 2,
    tension: 0.25,
    pointRadius: 0,
    yAxisID: axis
  });

  motionChart?.destroy();
  axisChart?.destroy();

  const motionCanvas = $("#chartMotion");
  const axisCanvas = $("#chartAxes");

  if (motionCanvas) {
    motionChart = new Chart(motionCanvas, {
      type: "line",

      data: {
        labels: [],

        datasets: [
          dataset("Piezo raw value", "#17c7f1"),
          dataset(
            "Dynamic acceleration (g)",
            "#a57bff",
            "y1"
          )
        ]
      },

      options: {
        ...baseOptions,

        scales: {
          ...baseOptions.scales,

          y1: {
            position: "right",

            grid: {
              drawOnChartArea: false
            },

            ticks: {
              color: tick
            }
          }
        }
      }
    });
  }

  if (axisCanvas) {
    axisChart = new Chart(axisCanvas, {
      type: "line",

      data: {
        labels: [],

        datasets: [
          dataset("X (g)", "#168dff"),
          dataset("Y (g)", "#20d978"),
          dataset("Z (g)", "#a57bff")
        ]
      },

      options: baseOptions
    });
  }
}

function addChartSample(reading) {
  if (paused) return;

  const label =
    new Date(reading.time).toLocaleTimeString();

  function add(chart, values) {
    if (!chart) return;

    chart.data.labels.push(label);

    chart.data.datasets.forEach((dataset, index) => {
      dataset.data.push(values[index]);
    });

    if (chart.data.labels.length > 60) {
      chart.data.labels.shift();

      chart.data.datasets.forEach(dataset => {
        dataset.data.shift();
      });
    }

    chart.update("none");
  }

  add(motionChart, [
    Number.isFinite(reading.piezoValue)
      ? reading.piezoValue
      : null,

    reading.dynamic
  ]);

  if (reading.axes) {
    add(axisChart, [
      reading.x,
      reading.y,
      reading.z
    ]);
  }
}

/* =========================================
   SENSOR PROCESSING
========================================= */

function getSeverity(reading) {
  if (reading.dynamic >= settings.crit) {
    return "critical";
  }

  if (
    reading.dynamic >= settings.warn ||
    reading.sw === true ||
    reading.piezoTriggered === true
  ) {
    return "warning";
  }

  return "normal";
}

function logEvent(reading) {
  const activeEvent = history.find(event => event.id === activeEventId);

  if (["warning", "critical"].includes(reading.severity)) {
    const snapshot = {
      dynamicG: reading.dynamic,
      resultantG: reading.total,
      xG: reading.x,
      yG: reading.y,
      zG: reading.z,
      piezoValue: reading.piezoValue,
      piezoPeak: reading.piezoPeak,
      sw420Triggered: reading.sw,
      vibrationLevel: reading.vibration,
      deviceStatus: reading.status
    };

    if (activeEvent) {
      activeEvent.endTime = reading.time;
      activeEvent.durationMs = Math.max(0, reading.time - activeEvent.startTime);
      if (reading.severity === "critical") activeEvent.level = "critical";
      activeEvent.peakDynamicG = Math.max(activeEvent.peakDynamicG ?? 0, reading.dynamic);
      activeEvent.latestReadings = snapshot;
    } else {
      const event = {
        id: "SX-" + Date.now().toString().slice(-7),
        time: reading.time,
        startTime: reading.time,
        endTime: reading.time,
        durationMs: 0,
        level: reading.severity,
        location: settings.location || "Not configured",
        movement: fmt(reading.dynamic) + " g dynamic acceleration",
        peakDynamicG: reading.dynamic,
        readings: snapshot,
        latestReadings: snapshot,
        status: "Pending"
      };

      history.unshift(event);
      history = history.slice(0, 200);
      activeEventId = event.id;
      toast(reading.severity.toUpperCase() + " sensor event recorded");
    }
  } else if (activeEvent) {
    activeEvent.endTime = reading.time;
    activeEvent.durationMs = Math.max(0, reading.time - activeEvent.startTime);
    activeEvent.ended = true;
    activeEvent.latestReadings = {
      dynamicG: reading.dynamic,
      resultantG: reading.total,
      xG: reading.x,
      yG: reading.y,
      zG: reading.z,
      piezoValue: reading.piezoValue,
      piezoPeak: reading.piezoPeak,
      sw420Triggered: reading.sw,
      vibrationLevel: reading.vibration,
      deviceStatus: reading.status
    };
    activeEventId = null;
  } else {
    return;
  }

  save("seismonex.events", history);
  renderHistory();
}

function processSensorData(data) {
  const xRaw = num(data.x);
  const yRaw = num(data.y);
  const zRaw = num(data.z);

  const axes = [
    xRaw,
    yRaw,
    zRaw
  ].every(Number.isFinite);

  // Convert acceleration from m/s² to g.
  const unit =
    SETTINGS.accelUnit === "g"
      ? 1
      : 1 / 9.80665;

  const x = xRaw * unit;
  const y = yRaw * unit;
  const z = zRaw * unit;

  const total = axes
    ? Math.hypot(x, y, z)
    : NaN;

  const acceleration =
    num(data[FIELDS.acceleration]);

  // Approximate dynamic acceleration:
  // total acceleration magnitude minus gravity.
  const dynamic = Number.isFinite(total)
    ? Math.abs(total - 1)
    : Number.isFinite(acceleration)
      ? Math.abs(acceleration * unit - 1)
      : NaN;

  if (!Number.isFinite(dynamic)) {
    showBanner(
      "No usable acceleration value found in Firebase."
    );
    return;
  }

  const swRaw = num(data.sw420);

  const sw = Number.isFinite(swRaw)
    ? swRaw === SETTINGS.sw420Active
    : null;

  const piezoValue = num(data.piezoValue);
  const piezoPeak = num(data.piezoPeak);
  const piezoStatus = num(data.piezoStatus);

  const piezoTriggered =
    Number.isFinite(piezoStatus)
      ? piezoStatus !== 0
      : null;

  let time = num(data[FIELDS.time]);

  if (!Number.isFinite(time)) {
    time = Date.now();
  } else if (time < 1e12) {
    time *= 1000;
  }

  const reading = {
    time,

    x,
    y,
    z,

    axes,
    total,
    dynamic,

    sw,

    piezoValue,
    piezoPeak,
    piezoStatus,
    piezoTriggered,

    vibration:
      data[FIELDS.vibration] ?? "—",

    status:
      data[FIELDS.status] ?? "—",

    hasVibration:
      data[FIELDS.vibration] !== undefined && data[FIELDS.vibration] !== null,

    hasDeviceStatus:
      data[FIELDS.status] !== undefined && data[FIELDS.status] !== null
  };

  reading.severity = getSeverity(reading);

  if (calibrationSession) {
    calibrationSession.values.push(dynamic);
  }

  logEvent(reading);

  latest = reading;
  lastUpdate = Date.now();

  showBanner("");

  addChartSample(reading);

  renderSensors();
}

/* =========================================
   SENSOR DISPLAY
========================================= */

function renderSensors() {
  const online =
    latest &&
    Date.now() - lastUpdate <
      SETTINGS.offlineAfterSec * 1000;

  if (!online && activeEventId) {
    const activeEvent = history.find(event => event.id === activeEventId);
    if (activeEvent) {
      activeEvent.ended = true;
      activeEvent.interrupted = true;
      activeEvent.durationMs = Math.max(0, (activeEvent.endTime ?? activeEvent.startTime) - activeEvent.startTime);
      save("seismonex.events", history);
      renderHistory();
    }
    activeEventId = null;
  }

  const severity = latest
    ? online
      ? latest.severity
      : "wait"
    : "wait";

  const hero = $("#band");

  if (hero) {
    hero.dataset.sev = severity;
  }

  const word =
    severity === "normal"
      ? "SAFE"
      : severity === "warning"
        ? "ALERT"
        : severity === "critical"
          ? "DANGER"
          : latest
            ? "DEVICE OFFLINE"
            : "WAITING FOR DATA";

  if ($("#bandWord")) {
    $("#bandWord").textContent = word;
  }

  if ($("#bandText")) {
    $("#bandText").textContent =
      severity === "normal"
        ? "No sensor trigger or significant movement detected."
        : severity === "warning"
          ? "One or more sensors detected vibration or movement."
          : severity === "critical"
            ? "High dynamic acceleration detected. Follow official safety guidance."
            : "Waiting for current sensor data from Firebase.";
  }

  if ($("#cEsp")) {
    $("#cEsp").textContent =
      latest
        ? online
          ? "Online"
          : "Offline"
        : "Waiting";

    $("#cEsp").dataset.s =
      online
        ? "ok"
        : latest
          ? "bad"
          : "wait";
  }

  if ($("#connectionDot")) {
    $("#connectionDot").dataset.state =
      online
        ? "ok"
        : latest
          ? "bad"
          : "wait";
  }

  if ($("#cMpu")) {
    $("#cMpu").textContent =
      latest
        ? latest.axes
          ? "Active"
          : "Data partial"
        : "Waiting";
  }

  if ($("#cLocation")) {
    $("#cLocation").textContent =
      settings.location || "Not configured";
  }

  if ($("#cTime")) {
    $("#cTime").textContent =
      latest
        ? timeText(latest.time)
        : "—";
  }

  renderHealth(online);

  if (!latest) return;

  const r = latest;

  const piezoSeen =
    Number.isFinite(r.piezoValue) ||
    Number.isFinite(r.piezoPeak) ||
    Number.isFinite(r.piezoStatus);

  // PIEZO
  $("#piezoValue").textContent =
    fmt(r.piezoValue, 0);

  $("#piezoPeak").textContent =
    fmt(r.piezoPeak, 0);

  $("#piezoStatus").textContent =
    r.piezoTriggered === null
      ? "No status"
      : r.piezoTriggered
        ? "Triggered (1)"
        : "Idle (0)";

  setPill(
    "#piezoBadge",
    !piezoSeen
      ? ""
      : r.piezoTriggered
        ? "warn"
        : "ok",

    !piezoSeen
      ? "NO DATA"
      : r.piezoTriggered
        ? "TRIGGERED"
        : "NORMAL"
  );

  // MPU6050
  $("#mpuDynamic").textContent =
    fmt(r.dynamic) + " g";

  $("#mpuTotal").textContent =
    fmt(r.total) + " g";

  $("#axisX").textContent =
    r.axes ? fmt(r.x) + " g" : "—";

  $("#axisY").textContent =
    r.axes ? fmt(r.y) + " g" : "—";

  $("#axisZ").textContent =
    r.axes ? fmt(r.z) + " g" : "—";

  setPill(
    "#mpuBadge",

    r.dynamic >= settings.crit
      ? "bad"
      : r.dynamic >= settings.warn
        ? "warn"
        : "ok",

    r.dynamic >= settings.crit
      ? "HIGH"
      : r.dynamic >= settings.warn
        ? "MOVEMENT"
        : "NORMAL"
  );

  // SW-420
  $("#swValue").textContent =
    r.sw === null
      ? "—"
      : r.sw
        ? "HIGH (1)"
        : "LOW (0)";

  $("#swStatus").textContent =
    r.sw === null
      ? "No sw420 field"
      : r.sw
        ? "Vibration detected"
        : "No vibration detected";

  $("#swLogic").textContent =
    SETTINGS.sw420Active === 1
      ? "Active HIGH"
      : "Active LOW";

  setPill(
    "#swBadge",

    r.sw === null
      ? ""
      : r.sw
        ? "warn"
        : "ok",

    r.sw === null
      ? "NO DATA"
      : r.sw
        ? "TRIGGERED"
        : "NORMAL"
  );

  // LIVE DATA
  if ($("#rAcc")) {
    $("#rAcc").textContent =
      fmt(r.dynamic) + " g";
  }

  if ($("#rLvl")) {
    $("#rLvl").textContent =
      safe(r.vibration);
  }

  if ($("#rTotal")) {
    $("#rTotal").textContent =
      fmt(r.total) + " g";
  }

  if ($("#mpuStatus")) {
    $("#mpuStatus").textContent =
      r.axes
        ? "X/Y/Z acceleration received"
        : "Acceleration received";
  }

  if ($("#swLive")) {
    $("#swLive").textContent =
      r.sw === null
        ? "No SW-420 data"
        : r.sw
          ? "Triggered (1)"
          : "Not triggered (0)";
  }

  if ($("#piezoLive")) {
    $("#piezoLive").textContent =
      `Value ${safe(r.piezoValue)} · ` +
      `Peak ${safe(r.piezoPeak)} · ` +
      `Status ${safe(r.piezoStatus)}`;
  }

  // SENSOR DECISION
  setDecision(
    "Piezo",

    r.piezoTriggered
      ? "warn"
      : piezoSeen
        ? "ok"
        : "",

    r.piezoTriggered
      ? "Trigger"
      : piezoSeen
        ? "Normal"
        : "No data"
  );

  setDecision(
    "Mpu",

    r.dynamic >= settings.crit
      ? "bad"
      : r.dynamic >= settings.warn
        ? "warn"
        : "ok",

    r.dynamic >= settings.crit
      ? "High movement"
      : r.dynamic >= settings.warn
        ? "Movement"
        : "Normal"
  );

  setDecision(
    "Sw",

    r.sw
      ? "warn"
      : r.sw === false
        ? "ok"
        : "",

    r.sw
      ? "Vibration"
      : r.sw === false
        ? "No trigger"
        : "No data"
  );

  const overall = $("#overallDecision");

  if (overall) {
    overall.dataset.sev = severity;
    overall.textContent =
      "OVERALL: " + word;
  }

  if ($("#recent")) {
    $("#recent").textContent =
      severity === "normal"
        ? "No sensor trigger or significant movement detected."
        : "Sensor activity detected. Review individual sensor outputs.";
  }
}

/* =========================================
   EVENT HISTORY
========================================= */

function eventDuration(event) {
  const duration = Number(event.durationMs);
  if (!Number.isFinite(duration)) return "Not available";
  if (!event.ended) return "Ongoing";
  if (duration < 1000) return "< 1 sec";
  const seconds = Math.round(duration / 1000);
  return seconds < 60
    ? `${seconds} sec`
    : `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
}

function renderReadingDetails(readings = {}) {
  const labels = [
    ["dynamicG", "Dynamic acceleration", " g"],
    ["resultantG", "Resultant acceleration", " g"],
    ["xG", "X axis", " g"],
    ["yG", "Y axis", " g"],
    ["zG", "Z axis", " g"],
    ["piezoValue", "Piezo value", ""],
    ["piezoPeak", "Piezo peak", ""],
    ["sw420Triggered", "SW-420 trigger", ""],
    ["vibrationLevel", "Vibration level", ""],
    ["deviceStatus", "Device status", ""]
  ];
  return labels.map(([key, label, unit]) => {
    const value = readings[key];
    const shown = value === undefined || value === null || value === ""
      ? "—"
      : typeof value === "number" && Number.isFinite(value)
        ? `${value.toFixed(3)}${unit}`
        : String(value);
    return `<div><dt>${label}</dt><dd>${escapeHtml(shown)}</dd></div>`;
  }).join("");
}

function filteredEvents() {
  const query = ($("#eventSearch")?.value || "").toLowerCase();
  const filter = $("#eventFilter")?.value || "";
  return history.filter(event =>
    (!filter || event.level === filter) &&
    JSON.stringify(event).toLowerCase().includes(query)
  );
}

function renderHistory() {
  const rows = filteredEvents();

  if ($("#allEvents")) {
    $("#allEvents").innerHTML = rows.length
      ? rows.map(event => `
        <tr class="event-row">
          <td>${escapeHtml(event.id)}</td>
          <td>${timeText(event.startTime ?? event.time)}</td>
          <td>${escapeHtml(event.location)}</td>
          <td>
            <span class="pill ${event.level}">
              ${escapeHtml(event.level)}
            </span>
          </td>
          <td>${escapeHtml(event.status)}</td>
          <td><button class="btn event-detail-toggle" type="button" aria-expanded="false">View</button></td>
        </tr>
        <tr class="event-detail-row" hidden><td colspan="6"><div class="event-detail">
          <div class="event-detail-meta"><span>Started <b>${timeText(event.startTime ?? event.time)}</b></span><span>${event.interrupted ? "Last reading" : "End status"} <b>${event.ended ? timeText(event.endTime) : Number.isFinite(Number(event.durationMs)) ? "Ongoing" : "Not recorded"}</b></span><span>Duration <b>${eventDuration(event)}${event.interrupted ? " (approx.)" : ""}</b></span><span>Peak dynamic <b>${Number.isFinite(event.peakDynamicG) ? fmt(event.peakDynamicG) + " g" : "Not available"}</b></span></div>
          <h4>Readings at start</h4><dl>${renderReadingDetails(event.readings)}</dl>
          ${event.latestReadings && event.ended ? `<h4>Readings at end</h4><dl>${renderReadingDetails(event.latestReadings)}</dl>` : ""}
        </div></td></tr>
      `).join("")
      : `
        <tr>
          <td colspan="6">No recorded events yet.</td>
        </tr>
      `;
  }

  const pending =
    history.filter(event => event.status === "Pending");

  if ($("#activeAlerts")) {
    $("#activeAlerts").innerHTML = pending.length
      ? pending.map(event => `
        <p>
          <b>
            ${escapeHtml(event.id)} ·
            ${escapeHtml(event.level.toUpperCase())}
          </b>
          <br>
          <small>
            ${timeText(event.time)} ·
            ${escapeHtml(event.location)}
          </small>
        </p>
      `).join("<hr>")
      : "No active alerts. Monitoring is standing by.";
  }

  if ($("#alertBadge")) {
    $("#alertBadge").hidden = !pending.length;
    $("#alertBadge").textContent = pending.length;
  }
}

/* =========================================
   EMERGENCY CONTACTS
========================================= */

function renderContacts() {
  if (!$("#contactList")) return;

  $("#contactList").innerHTML = contacts.length
    ? contacts.map((contact, index) => `
      <div class="contact">
        <div class="avatar">
          ${escapeHtml((contact.name || "?")[0])}
        </div>

        <p>
          <b>${escapeHtml(contact.name)}</b>
          <small>
            ${escapeHtml(contact.role)} ·
            ${escapeHtml(contact.org)}
          </small>
          <small>
            ${escapeHtml(contact.phone)} ·
            ${escapeHtml(contact.email)}
          </small>
        </p>

        <button class="btn" data-delete="${index}">
          Remove
        </button>
      </div>
    `).join("")
    : `
      <div class="empty">
        No emergency contacts registered.
      </div>
    `;

  document.querySelectorAll("[data-delete]").forEach(button => {
    button.onclick = () => {
      const index = Number(button.dataset.delete);

      if (confirm("Remove this emergency contact?")) {
        contacts.splice(index, 1);

        save("seismonex.contacts", contacts);

        renderContacts();
        toast("Contact removed");
      }
    };
  });
}

/* =========================================
   NAVIGATION
========================================= */

function navigate() {
  const requested = location.hash.slice(1);

  const page = pages[requested]
    ? requested
    : "dashboard";

  document.querySelectorAll(".page").forEach(element => {
    element.hidden = element.id !== page;
  });

  document.querySelectorAll("nav a").forEach(element => {
    element.classList.toggle(
      "on",
      element.hash === "#" + page
    );
  });

  if ($("#title")) {
    $("#title").textContent = pages[page][0];
  }

  if ($("#sub")) {
    $("#sub").textContent = pages[page][1];
  }

  if (page === "bmkg") {
    fetchUsgs(true);
  }
}

/* =========================================
   WORLD EARTHQUAKE UPDATE
========================================= */

function distanceKm(a, b) {
  const rad = value => value * Math.PI / 180;
  const earthRadius = 6371;

  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);

  const value =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) *
    Math.cos(rad(b.lat)) *
    Math.sin(dLon / 2) ** 2;

  return earthRadius *
    2 *
    Math.atan2(
      Math.sqrt(value),
      Math.sqrt(1 - value)
    );
}

function getInstallationCoords() {
  const lat = Number(settings.lat);
  const lon = Number(settings.lon);

  if (
    settings.lat === "" ||
    settings.lon === "" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon)
  ) {
    return null;
  }

  return { lat, lon };
}

function parseCoord(value) {
  if (value === undefined || value === null) {
    return NaN;
  }

  const text = String(value).trim().replace(",", ".");
  const match = text.match(/-?\d+(?:\.\d+)?/);

  if (!match) return NaN;

  let result = Number(match[0]);

  if (/\b(S|LS|South)\b/i.test(text)) {
    result = -Math.abs(result);
  }

  if (/\b(W|BB|Barat)\b/i.test(text)) {
    result = -Math.abs(result);
  }

  return result;
}

const USGS_PHILIPPINES_URL = "https://earthquake.usgs.gov/fdsnws/event/1/query";
const PHILIPPINES_BOUNDS = {
  minlatitude: 4,
  maxlatitude: 22,
  minlongitude: 115,
  maxlongitude: 130
};

function philippinesEarthquakeUrl() {
  const url = new URL(USGS_PHILIPPINES_URL);
  url.search = new URLSearchParams({
    format: "geojson",
    starttime: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    eventtype: "earthquake",
    orderby: "time",
    limit: "2000",
    ...Object.fromEntries(
      Object.entries(PHILIPPINES_BOUNDS).map(([key, value]) => [key, String(value)])
    )
  }).toString();
  return url.toString();
}

/* =========================================
   PHILIPPINES EARTHQUAKE FEED (USGS CATALOG)
========================================= */

function normalizeUsgsFeature(feature) {
  const [lon, lat, depth] = feature?.geometry?.coordinates || [];

  return {
    magnitude: Number(feature?.properties?.mag),
    region: feature?.properties?.place || "Location not provided",
    time: Number(feature?.properties?.time),
    depth: Number.isFinite(Number(depth)) ? `${Number(depth).toFixed(1)} km` : "—",
    coords: Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))
      ? { lat: Number(lat), lon: Number(lon) }
      : null,
    url: feature?.properties?.url || ""
  };
}

function formatUsgsTime(value) {
  return Number.isFinite(value)
    ? new Date(value).toLocaleString()
    : "Time not provided";
}

function showUsgsFetchError(message) {
  if ($("#usgsList")) {
    $("#usgsList").innerHTML = `
      <div class="empty">
        Unable to load Philippines earthquake data right now.
        <br>
        <a href="${escapeHtml(philippinesEarthquakeUrl())}" target="_blank" rel="noopener">Open the USGS Philippines earthquake query</a>.
        <br>
        <small>${escapeHtml(message)}</small>
      </div>`;
  }

  if ($("#usgsSummary")) {
    $("#usgsSummary").textContent = "Philippines earthquake data temporarily unavailable.";
  }

  if ($("#bmkgPreview")) {
    $("#bmkgPreview").textContent = "Philippines earthquake data temporarily unavailable.";
  }
}

function showNoPhilippinesEarthquakes() {
  const message = "No earthquakes were reported in the Philippines region during the past 24 hours.";
  if ($("#bmkgMagnitude")) $("#bmkgMagnitude").textContent = "No events";
  if ($("#bmkgRegion")) $("#bmkgRegion").textContent = message;
  if ($("#bmkgTime")) $("#bmkgTime").textContent = "";
  if ($("#bmkgDepth")) $("#bmkgDepth").textContent = "—";
  if ($("#bmkgCoords")) $("#bmkgCoords").textContent = "—";
  if ($("#bmkgDistance")) $("#bmkgDistance").textContent = "—";
  if ($("#bmkgPreview")) $("#bmkgPreview").textContent = message;
  if ($("#usgsSummary")) $("#usgsSummary").textContent = "0 reported events in the Philippines region in the past 24 hours · USGS catalog";
  if ($("#usgsList")) $("#usgsList").innerHTML = `<div class="empty">${message}</div>`;
}

async function fetchUsgs(force = false) {
  if (!force && Date.now() - lastUsgsFetch < 55000) return;

  lastUsgsFetch = Date.now();

  if ($("#usgsList")) {
    $("#usgsList").innerHTML =
      `<div class="empty">Loading recent Philippines earthquake data…</div>`;
  }

  try {
    const response = await fetch(philippinesEarthquakeUrl(), { cache: "no-store" });

    if (response.status === 204) {
      showNoPhilippinesEarthquakes();
      return;
    }

    if (!response.ok) {
      throw new Error("USGS returned HTTP " + response.status + ".");
    }

    const payload = await response.json();
    const earthquakes = (Array.isArray(payload?.features) ? payload.features : [])
      .map(normalizeUsgsFeature)
      .sort((a, b) => b.time - a.time);

    if (!earthquakes.length) {
      showNoPhilippinesEarthquakes();
      return;
    }

    const latestEvent = earthquakes[0];
    const site = getInstallationCoords();

    if ($("#bmkgMagnitude")) {
      $("#bmkgMagnitude").textContent = Number.isFinite(latestEvent.magnitude)
        ? "M " + latestEvent.magnitude.toFixed(1)
        : "No latest event";
    }
    if ($("#bmkgRegion")) $("#bmkgRegion").textContent = latestEvent.region;
    if ($("#bmkgTime")) $("#bmkgTime").textContent = formatUsgsTime(latestEvent.time);
    if ($("#bmkgDepth")) $("#bmkgDepth").textContent = latestEvent.depth;
    if ($("#bmkgCoords")) {
      $("#bmkgCoords").textContent = latestEvent.coords
        ? `${latestEvent.coords.lat.toFixed(2)}, ${latestEvent.coords.lon.toFixed(2)}`
        : "—";
    }
    if ($("#bmkgDistance")) {
      $("#bmkgDistance").textContent = site && latestEvent.coords
        ? Math.round(distanceKm(site, latestEvent.coords)) + " km"
        : "Set location";
    }
    if ($("#bmkgPreview")) {
      $("#bmkgPreview").textContent = Number.isFinite(latestEvent.magnitude)
        ? `Latest Philippines-region event: M${latestEvent.magnitude.toFixed(1)} · ${latestEvent.region}`
        : "Latest Philippines-region event unavailable";
    }

    if ($("#usgsSummary")) {
      $("#usgsSummary").textContent =
        `${payload.metadata?.count ?? earthquakes.length} events in the Philippines region in the past 24 hours · USGS catalog`;
    }

    if ($("#usgsList")) {
      $("#usgsList").innerHTML = earthquakes.slice(0, 15).map(quake => {
        const title = escapeHtml(quake.region);
        const location = quake.url
          ? `<a href="${escapeHtml(quake.url)}" target="_blank" rel="noopener">${title}</a>`
          : title;
        const coords = quake.coords
          ? ` · ${quake.coords.lat.toFixed(2)}, ${quake.coords.lon.toFixed(2)}`
          : "";

        return `
          <div class="quake-row">
            <div class="quake-mag">M ${Number.isFinite(quake.magnitude) ? quake.magnitude.toFixed(1) : "—"}</div>
            <div><b>${location}</b><small>${escapeHtml(formatUsgsTime(quake.time))}${coords}</small></div>
            <div class="quake-depth">Depth<br><b>${escapeHtml(quake.depth)}</b></div>
          </div>`;
      }).join("");
    }
  } catch (error) {
    console.error("USGS fetch error:", error);
    showUsgsFetchError(error.message);
  }
}

/* =========================================
   FIREBASE CONNECTION
========================================= */

async function connectFirebase() {
  const version = "10.14.1";

  const [
    appModule,
    databaseModule
  ] = await Promise.all([
    import(
      `https://www.gstatic.com/firebasejs/${version}/firebase-app.js`
    ),
    import(
      `https://www.gstatic.com/firebasejs/${version}/firebase-database.js`
    )
  ]);

  const app =
    appModule.initializeApp(firebaseConfig);

  const database =
    databaseModule.getDatabase(app);

  const accountButton = $("#accountButton");
  const loginDialog = $("#loginDialog");
  const loginForm = $("#loginForm");

  try {
    const authModule = await import(
      `https://www.gstatic.com/firebasejs/${version}/firebase-auth.js`
    );
    const auth = authModule.getAuth(app);

    accountButton.onclick = () => {
      if (auth.currentUser) {
        authModule.signOut(auth).catch(error => {
          toast("Sign-out failed: " + (error.code || error.message));
        });
        return;
      }

      $("#loginErr").textContent = "";
      loginDialog.showModal();
    };

    loginForm.addEventListener("submit", async event => {
      if (event.submitter?.value === "cancel") {
        loginDialog.close();
        return;
      }

      event.preventDefault();

      const button = event.submitter;
      button.disabled = true;

      try {
        await authModule.signInWithEmailAndPassword(
          auth,
          $("#email").value.trim(),
          $("#password").value
        );

        loginDialog.close();
        loginForm.reset();
        toast("Signed in");
      } catch (error) {
        $("#loginErr").textContent =
          "Sign-in failed: " + (error.code || error.message);
      } finally {
        button.disabled = false;
      }
    });

    authModule.onAuthStateChanged(auth, user => {
      accountButton.textContent =
        user ? "Sign out" : "Sign in";
      accountButton.title =
        user?.email || "Optional sign in";
    });
  } catch (error) {
    console.warn("Optional Firebase authentication unavailable:", error);
    accountButton.onclick = () => {
      toast("Sign-in is temporarily unavailable");
    };
  }

  const sensorRef =
    databaseModule.ref(database, DB.live);

  databaseModule.onValue(
    sensorRef,

    snapshot => {
      const data = snapshot.val();

      if (!data || typeof data !== "object") {
        showBanner(
          "Waiting for sensor data at /" + DB.live
        );
        return;
      }

      showBanner("");
      processSensorData(data);
    },

    error => {
      showBanner(
        "Firebase error: " + error.message
      );
    }
  );
}

/* =========================================
   THEME
========================================= */

function toggleTheme() {
  const dark =
    document.documentElement.dataset.theme === "dark";

  document.documentElement.dataset.theme =
    dark ? "light" : "dark";

  localStorage.setItem(
    "seismonex.theme",
    document.documentElement.dataset.theme
  );

  initCharts();
}

$("#themeToggle").onclick = toggleTheme;

/* =========================================
   CHART CONTROLS
========================================= */

$("#pause").onclick = () => {
  paused = !paused;

  $("#pause").textContent =
    paused
      ? "Resume chart"
      : "Pause chart";
};

/* =========================================
   HISTORY CONTROLS
========================================= */

$("#eventSearch").oninput = renderHistory;
$("#eventFilter").onchange = renderHistory;

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+@\-\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

function csvTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

$("#exportEvents").onclick = () => {
  const events = filteredEvents();
  const columns = [
    ["Event ID", event => event.id],
    ["Severity", event => event.level],
    ["Start time", event => csvTime(event.startTime ?? event.time)],
    ["End time", event => event.endTime ? csvTime(event.endTime) : ""],
    ["Duration (ms)", event => event.durationMs],
    ["Location", event => event.location],
    ["Response", event => event.status],
    ["Peak dynamic (g)", event => event.peakDynamicG],
    ["Start readings (JSON)", event => JSON.stringify(event.readings ?? {})],
    ["Latest readings (JSON)", event => JSON.stringify(event.latestReadings ?? {})]
  ];
  const csv = [
    columns.map(([name]) => csvCell(name)).join(","),
    ...events.map(event => columns.map(([, value]) => csvCell(value(event))).join(","))
  ].join("\r\n");
  const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `seismonex-events-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Exported ${events.length} event${events.length === 1 ? "" : "s"}`);
};

$("#allEvents").addEventListener("click", event => {
  const button = event.target.closest(".event-detail-toggle");
  if (!button) return;
  const row = button.closest("tr");
  const detailRow = row?.nextElementSibling;
  const opening = detailRow?.hidden ?? false;
  if (!detailRow) return;
  detailRow.hidden = !opening;
  button.setAttribute("aria-expanded", String(opening));
  button.textContent = opening ? "Hide" : "View";
});

$("#markRead").onclick = () => {
  history.forEach(event => {
    event.status = "Acknowledged";
  });

  save("seismonex.events", history);

  renderHistory();

  toast("Alerts acknowledged");
};

/* =========================================
   USGS REFRESH BUTTON
========================================= */

$("#usgsRefresh").onclick = () => {
  fetchUsgs(true);
};

/* =========================================
   CONTACT FORM
========================================= */

$("#addContact").onclick = () => {
  $("#contactDialog").showModal();
};

$("#contactForm").onsubmit = event => {
  event.preventDefault();

  contacts.push({
    name: $("#contactName").value,
    org: $("#contactOrg").value,
    role: $("#contactRole").value,
    phone: $("#contactPhone").value,
    email: $("#contactEmail").value
  });

  save("seismonex.contacts", contacts);

  $("#contactDialog").close();

  event.target.reset();

  renderContacts();

  toast("Contact saved");
};

/* =========================================
   SETTINGS FORM
========================================= */

function renderHealth(online = latest && Date.now() - lastUpdate < SETTINGS.offlineAfterSec * 1000) {
  const connection = $("#healthConnection");
  if (connection) {
    connection.textContent = online ? "Connected" : latest ? "No recent data" : "Waiting for data";
    connection.dataset.state = online ? "ok" : latest ? "bad" : "wait";
  }

  const quality = $("#healthQuality");
  if (quality) {
    if (!latest) {
      quality.textContent = "No readings yet";
    } else {
      const checks = [
        latest.axes,
        Number.isFinite(latest.piezoValue) || Number.isFinite(latest.piezoPeak),
        latest.sw !== null,
        latest.hasVibration,
        latest.hasDeviceStatus
      ];
      const available = checks.filter(Boolean).length;
      quality.textContent = `${available}/5 fields present${latest.axes ? " · axes OK" : " · axis data missing"}`;
    }
  }

  const calibration = settings.calibration;
  const baseline = $("#healthBaseline");
  const calibratedAt = $("#healthCalibratedAt");
  const suggestion = $("#calibrationSuggestion");
  if (baseline) baseline.textContent = calibration
    ? `${fmt(calibration.noiseP95G)} g typical noise · ${calibration.samples} samples`
    : "Not calibrated";
  if (calibratedAt) calibratedAt.textContent = calibration
    ? timeText(calibration.calibratedAt)
    : "—";
  if (suggestion) suggestion.hidden = !calibration;
  if (calibration && $("#calibrationSuggestionText")) {
    $("#calibrationSuggestionText").textContent =
      `Suggested experimental thresholds: warning ${fmt(calibration.suggestedWarnG)} g · critical ${fmt(calibration.suggestedCritG)} g`;
  }
}

function completeCalibration() {
  const values = calibrationSession?.values ?? [];
  calibrationSession = null;
  clearInterval(calibrationTimer);
  calibrationTimer = null;
  const message = $("#calibrationMessage");
  const button = $("#calibrateSensor");

  if (values.length < 5) {
    if (message) message.textContent = `Only ${values.length} readings arrived. Check the device connection and try again.`;
    if (button) button.disabled = false;
    return;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const noiseP95G = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
  const suggestedWarnG = Math.max(0.10, Math.ceil(noiseP95G * 3 * 100) / 100);
  const suggestedCritG = Math.max(0.20, Math.ceil(noiseP95G * 6 * 100) / 100);
  settings.calibration = {
    meanG: mean,
    noiseP95G,
    samples: values.length,
    calibratedAt: Date.now(),
    suggestedWarnG,
    suggestedCritG
  };
  save("seismonex.settings", settings);
  if (message) message.textContent = `Baseline captured from ${values.length} readings. Review the suggested thresholds before applying them.`;
  if (button) {
    button.disabled = false;
    button.textContent = "Capture again";
  }
  renderHealth();
}

$("#calibrateSensor").onclick = () => {
  calibrationSession = { values: [], endsAt: Date.now() + 10000 };
  const button = $("#calibrateSensor");
  button.disabled = true;
  button.textContent = "Measuring…";
  $("#calibrationMessage").textContent = "Keep the sensor stationary; collecting readings for 10 seconds…";
  calibrationTimer = setInterval(() => {
    const remaining = Math.max(0, Math.ceil((calibrationSession?.endsAt - Date.now()) / 1000));
    if (remaining <= 0) {
      completeCalibration();
    } else if (button) {
      button.textContent = `Measuring… ${remaining}s`;
    }
  }, 250);
};

$("#applyCalibration").onclick = () => {
  if (!settings.calibration) return;
  settings.warn = settings.calibration.suggestedWarnG;
  settings.crit = settings.calibration.suggestedCritG;
  $("#settingWarn").value = settings.warn;
  $("#settingCrit").value = settings.crit;
  save("seismonex.settings", settings);
  renderSensors();
  toast("Suggested thresholds applied");
};

$("#settingsForm").onsubmit = event => {
  event.preventDefault();

  settings = {
    ...settings,

    location: $("#settingLocation").value,
    lat: $("#settingLat").value,
    lon: $("#settingLon").value,

    warn: Number($("#settingWarn").value),
    crit: Number($("#settingCrit").value),

    notify: $("#notifyOn").checked
  };

  save("seismonex.settings", settings);

  renderSensors();

  fetchUsgs(true);

  toast("Settings saved");
};

/* =========================================
   LOAD SAVED SETTINGS
========================================= */

$("#settingLocation").value =
  settings.location || "";

$("#settingLat").value =
  settings.lat ?? "";

$("#settingLon").value =
  settings.lon ?? "";

$("#settingWarn").value =
  settings.warn;

$("#settingCrit").value =
  settings.crit;

$("#notifyOn").checked =
  settings.notify !== false;

/* =========================================
   NAVIGATION EVENTS
========================================= */

window.addEventListener(
  "hashchange",
  navigate
);

/* =========================================
   INITIALIZE APPLICATION
========================================= */

initCharts();

navigate();

renderSensors();
renderHistory();
renderContacts();

/* =========================================
   CLOCK
========================================= */

function updateClock() {
  if ($("#clock")) {
    $("#clock").textContent =
      new Date().toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
  }
}

updateClock();

setInterval(updateClock, 1000);

/* =========================================
   SENSOR DISPLAY REFRESH
========================================= */

setInterval(renderSensors, 1000);

/* =========================================
   USGS AUTO REFRESH
========================================= */

fetchUsgs(true);

setInterval(() => {
  fetchUsgs(false);
}, 60000);

/* =========================================
   START FIREBASE
========================================= */

connectFirebase().catch(error => {
  console.error(
    "Firebase initialization error:",
    error
  );
  showBanner(
    "Could not initialize Firebase. Check your connection and configuration."
  );
});
