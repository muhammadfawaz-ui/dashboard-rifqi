/* ==========================================================================
   BINGO (Bin Got You) — Smart Trash Bin IoT Dashboard Script
   Pure Vanilla JavaScript • Direct Supabase REST API Integration
   ========================================================================== */

(function () {
  "use strict";

  const STORAGE_KEY = "bingo_supabase_config_v1";
  const DEFAULT_SUPABASE_CONFIG = {
    url: "https://zvyyhhfphtwnxbjqbmjx.supabase.co/rest/v1/log_sensor",
    apiKey: "sb_publishable_KbrFIblmuAEFBRq4d1xuJw_Y3Mw9aie",
    tableName: "log_sensor"
  };

  const POLL_INTERVAL_MS = 5000;
  const GAUGE_RADIUS = 74;
  const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;

  const appState = {
    activeView: "dashboard",
    selectedRange: "1h",
    showAllRecords: false,
    config: { ...DEFAULT_SUPABASE_CONFIG },
    connection: {
      state: "connecting", // "connecting" | "connected" | "empty" | "error"
      title: "Menghubungkan ke Supabase...",
      detail: "Menginisialisasi koneksi ke endpoint REST.",
      badge: "CHECKING",
      endpoint: DEFAULT_SUPABASE_CONFIG.url,
      lastSync: null
    },
    records: [],
    charts: {
      capacity: null,
      temperature: null,
      humidity: null,
      distance: null
    },
    pollTimer: null,
    toastTimer: null,
    activeFetchId: 0
  };

  /* ------------------------------------------------------------------------
     1. Helpers: Status Fallback & Endpoint Resolution
     ------------------------------------------------------------------------ */
  function computeEsp32Status(persenIsi, suhu, kelembapan) {
    if (persenIsi >= 80) return "PENUH";
    if (persenIsi >= 50 && suhu >= 33 && kelembapan >= 80) return "SEGERA KOSONGKAN";
    if (persenIsi >= 30) return "TERISI";
    return "KOSONG";
  }

  function isValidHttpsUrl(value) {
    if (!value) return false;
    try {
      const parsed = new URL(value);
      return parsed.protocol === "https:" && Boolean(parsed.hostname) && parsed.hostname.includes(".");
    } catch {
      return false;
    }
  }

  function buildSupabaseEndpoint(rawUrl, tableName) {
    const cleanUrl = (rawUrl || "").trim().replace(/\/+$/, "");
    const cleanTable = (tableName || "log_sensor").trim() || "log_sensor";
    const parsed = new URL(cleanUrl);
    const path = parsed.pathname.replace(/\/+$/, "");

    if (/\/rest\/v1\/[^/]+$/i.test(path)) {
      return { endpoint: `${parsed.origin}${path}`, tableLabel: path.split("/").pop() };
    }
    if (/\/rest\/v1$/i.test(path)) {
      return {
        endpoint: `${parsed.origin}${path}/${encodeURIComponent(cleanTable)}`,
        tableLabel: cleanTable
      };
    }
    return {
      endpoint: `${parsed.origin}/rest/v1/${encodeURIComponent(cleanTable)}`,
      tableLabel: cleanTable
    };
  }

  /* ------------------------------------------------------------------------
     2. Live Supabase REST API Fetch & Connection Diagnostics
     ------------------------------------------------------------------------ */
  async function fetchWithTimeout(url, options, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchRowsWithOrderFallback(endpoint, apiKey) {
    const headers = {
      apikey: apiKey,
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json"
    };

    const candidateQueries = [
      `${endpoint}?select=*&order=created_at.desc&limit=120`,
      `${endpoint}?select=*&order=id.desc&limit=120`,
      `${endpoint}?select=*&limit=120`
    ];

    let lastResponse = null;

    for (let i = 0; i < candidateQueries.length; i += 1) {
      const res = await fetchWithTimeout(candidateQueries[i], {
        method: "GET",
        headers,
        cache: "no-store"
      });

      lastResponse = res;

      // If column created_at / id doesn't exist, Supabase returns 400; try next fallback
      if (res.status === 400 && i < candidateQueries.length - 1) {
        continue;
      }
      return res;
    }

    return lastResponse;
  }

  function normalizeSupabaseRows(rows) {
    if (!Array.isArray(rows)) return [];
    const now = Date.now();

    const mapped = rows.map((row, idx) => {
      const rawTs = row.created_at || row.timestamp || row.waktu || row.inserted_at;
      const parsedTs = rawTs ? Date.parse(rawTs) : NaN;
      const timestamp = Number.isFinite(parsedTs) ? parsedTs : now - idx * 5000;

      const suhu = Number.parseFloat(row.suhu ?? 0);
      const kelembapan = Number.parseFloat(row.kelembapan ?? 0);
      const jarak = Number.parseFloat(row.jarak ?? 0);
      const persen_isi = Number.parseFloat(row.persen_isi ?? 0);

      const safeSuhu = Number.isFinite(suhu) ? suhu : 0;
      const safeHum = Number.isFinite(kelembapan) ? kelembapan : 0;
      const safeJarak = Number.isFinite(jarak) ? jarak : 0;
      const safeIsi = Number.isFinite(persen_isi) ? persen_isi : 0;

      const status =
        typeof row.status === "string" && row.status.trim() !== ""
          ? row.status.trim().toUpperCase()
          : computeEsp32Status(safeIsi, safeSuhu, safeHum);

      return {
        timestamp,
        suhu: safeSuhu,
        kelembapan: safeHum,
        jarak: safeJarak,
        persen_isi: safeIsi,
        status
      };
    });

    // Sort ascending chronologically for charts; newest record is last
    return mapped.sort((a, b) => a.timestamp - b.timestamp);
  }

  function describeHttpError(status, bodyText) {
    if (status === 401 || status === 403) {
      return `HTTP ${status}: API Key tidak valid atau akses tabel ditolak oleh kebijakan RLS Supabase.`;
    }
    if (status === 404) {
      return `HTTP 404: Endpoint URL atau nama tabel tidak ditemukan di project Supabase.`;
    }
    if (status >= 500) {
      return `HTTP ${status}: Server Supabase sedang mengalami gangguan.`;
    }
    const snippet = bodyText ? ` (${bodyText.slice(0, 110)})` : "";
    return `HTTP ${status}: Gagal membaca data dari Supabase${snippet}.`;
  }

  async function connectAndSyncSupabase(options = { showSuccessToast: false, animateCharts: false }) {
    const fetchId = ++appState.activeFetchId;
    const { url, apiKey, tableName } = appState.config;

    if (!isValidHttpsUrl(url) || !apiKey) {
      appState.records = [];
      appState.connection = {
        state: "error",
        title: "Konfigurasi Tidak Valid",
        detail: "URL HTTPS atau API Key belum lengkap. Periksa halaman Settings.",
        badge: "INVALID",
        endpoint: url || "-",
        lastSync: null
      };
      renderConnectionUI();
      renderDashboard(false);
      return false;
    }

    let resolved;
    try {
      resolved = buildSupabaseEndpoint(url, tableName);
    } catch {
      appState.records = [];
      appState.connection = {
        state: "error",
        title: "Format URL Salah",
        detail: "URL tidak dapat diparsing. Gunakan format https://project.supabase.co/rest/v1/tabel.",
        badge: "BAD URL",
        endpoint: url,
        lastSync: null
      };
      renderConnectionUI();
      renderDashboard(false);
      return false;
    }

    const headerTableBadge = document.getElementById("headerTableBadge");
    if (headerTableBadge) {
      headerTableBadge.textContent = resolved.tableLabel;
    }

    // Show checking state immediately on manual connect or initial check
    if (options.showSuccessToast || appState.connection.state !== "connected") {
      appState.connection = {
        state: "connecting",
        title: "Menghubungkan ke Supabase...",
        detail: `Menguji koneksi ke ${resolved.endpoint}`,
        badge: "CHECKING",
        endpoint: resolved.endpoint,
        lastSync: appState.connection.lastSync
      };
      renderConnectionUI();
    }

    try {
      const response = await fetchRowsWithOrderFallback(resolved.endpoint, apiKey);
      if (fetchId !== appState.activeFetchId) return false;

      if (!response.ok) {
        let errBody = "";
        try {
          const jsonErr = await response.json();
          errBody = jsonErr.message || jsonErr.hint || "";
        } catch {
          errBody = await response.text().catch(() => "");
        }

        appState.records = [];
        appState.connection = {
          state: "error",
          title: "Gagal Terhubung ke Supabase",
          detail: describeHttpError(response.status, errBody),
          badge: `HTTP ${response.status}`,
          endpoint: resolved.endpoint,
          lastSync: null
        };
        renderConnectionUI();
        renderDashboard(false);
        return false;
      }

      const rawRows = await response.json();
      if (fetchId !== appState.activeFetchId) return false;

      const normalized = normalizeSupabaseRows(rawRows);
      const syncTime = formatTimeOnly(Date.now());

      if (normalized.length === 0) {
        appState.records = [];
        appState.connection = {
          state: "empty",
          title: "Terhubung — Tabel Masih Kosong",
          detail: `Endpoint merespons HTTP 200 OK, namun tabel "${resolved.tableLabel}" belum memiliki data (0 baris).`,
          badge: "HTTP 200 • 0 ROWS",
          endpoint: resolved.endpoint,
          lastSync: syncTime
        };
        renderConnectionUI();
        renderDashboard(false);
        if (options.showSuccessToast) {
          showToast("Terhubung ke Supabase, tetapi tabel masih kosong (0 baris).");
        }
        return true;
      }

      appState.records = normalized;
      appState.connection = {
        state: "connected",
        title: "Terhubung ke Supabase (Live)",
        detail: `Berhasil memuat ${normalized.length} data terbaru dari tabel "${resolved.tableLabel}".`,
        badge: `HTTP 200 • ${normalized.length} ROWS`,
        endpoint: resolved.endpoint,
        lastSync: syncTime
      };
      renderConnectionUI();
      renderDashboard(Boolean(options.animateCharts));

      if (options.showSuccessToast) {
        showToast(`Berhasil terhubung! ${normalized.length} data sensor dimuat.`);
      }
      return true;
    } catch (err) {
      if (fetchId !== appState.activeFetchId) return false;

      const isTimeout = err && err.name === "AbortError";
      appState.records = [];
      appState.connection = {
        state: "error",
        title: isTimeout
          ? "Koneksi Timeout (>8 detik)"
          : "Gagal Terhubung (Network / URL Tidak Dijangkau)",
        detail: isTimeout
          ? "Server Supabase tidak merespons dalam 8 detik. Periksa koneksi internet atau URL endpoint."
          : `Tidak dapat menjangkau server Supabase. Pastikan URL project benar, aktif, dan mendukung CORS (${err.message || "NetworkError"}).`,
        badge: isTimeout ? "TIMEOUT" : "NETWORK ERROR",
        endpoint: resolved.endpoint,
        lastSync: null
      };
      renderConnectionUI();
      renderDashboard(false);
      return false;
    }
  }

  /* ------------------------------------------------------------------------
     3. Formatting Helpers
     ------------------------------------------------------------------------ */
  function formatTimeOnly(ts) {
    return new Intl.DateTimeFormat("id-ID", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    }).format(new Date(ts));
  }

  function formatChartTime(ts, range) {
    const d = new Date(ts);
    if (range === "7d") {
      return new Intl.DateTimeFormat("id-ID", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      }).format(d);
    }
    return new Intl.DateTimeFormat("id-ID", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(d);
  }

  function formatTableTimestamp(ts) {
    return new Intl.DateTimeFormat("id-ID", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    }).format(new Date(ts));
  }

  function getCapacityStage(persen) {
    if (persen < 30) {
      return { label: "Hampir kosong", detail: "Hampir kosong (0–29%)" };
    }
    if (persen < 50) {
      return { label: "Mulai terisi", detail: "Mulai terisi (30–49%)" };
    }
    if (persen < 80) {
      return { label: "Terisi cukup banyak", detail: "Terisi cukup banyak (50–79%)" };
    }
    return { label: "Hampir penuh / penuh", detail: "Hampir penuh atau penuh (80–100%)" };
  }

  /* ------------------------------------------------------------------------
     4. Connection Status & Clock Renderers
     ------------------------------------------------------------------------ */
  function updateLiveClock() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const dayNames = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
    const dateStr = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} | ${dayNames[now.getDay()]}`;

    const timeEl = document.getElementById("currentTime");
    const dateEl = document.getElementById("currentDate");
    const mobileTimeEl = document.getElementById("mobileTimeInline");

    if (timeEl) timeEl.textContent = timeStr;
    if (dateEl) dateEl.textContent = dateStr;
    if (mobileTimeEl) mobileTimeEl.textContent = timeStr;
  }

  function renderConnectionUI() {
    const conn = appState.connection;
    const headerBox = document.getElementById("headerConnBox");
    const headerText = document.getElementById("headerConnText");
    const mobilePill = document.getElementById("mobileConnPill");
    const mobileText = document.getElementById("mobileConnText");

    const shortLabelMap = {
      connecting: "Menghubungkan...",
      connected: "Terhubung",
      empty: "Terhubung (Kosong)",
      error: "Gagal Terhubung"
    };
    const shortLabel = shortLabelMap[conn.state] || "Terputus";

    headerBox.setAttribute("data-state", conn.state);
    headerText.textContent = shortLabel;
    mobilePill.setAttribute("data-state", conn.state);
    mobileText.textContent = shortLabel;

    // Dashboard alert strip (visible whenever not connected with data)
    const dashAlert = document.getElementById("dashboardConnAlert");
    const dashAlertTitle = document.getElementById("dashboardConnAlertTitle");
    const dashAlertDetail = document.getElementById("dashboardConnAlertDetail");
    const dashAlertIcon = document.getElementById("dashboardConnAlertIcon");

    if (conn.state === "error" || conn.state === "empty") {
      dashAlert.hidden = false;
      dashAlert.setAttribute("data-state", conn.state);
      dashAlertTitle.textContent = conn.title;
      dashAlertDetail.textContent = conn.detail;
      dashAlertIcon.setAttribute("data-lucide", conn.state === "error" ? "wifi-off" : "database");
      if (window.lucide) {
        window.lucide.createIcons({ nodes: [dashAlert] });
      }
    } else {
      dashAlert.hidden = true;
    }

    // Settings Diagnostic Box
    const diagBox = document.getElementById("settingsConnDiag");
    diagBox.setAttribute("data-state", conn.state);
    document.getElementById("settingsDiagTitle").textContent = conn.title;
    document.getElementById("settingsDiagBadge").textContent = conn.badge;
    document.getElementById("settingsDiagDetail").textContent = conn.detail;
    document.getElementById("settingsDiagEndpoint").textContent = conn.endpoint ? `Endpoint: ${conn.endpoint}` : "";
  }

  /* ------------------------------------------------------------------------
     5. Dashboard Data Renderers
     ------------------------------------------------------------------------ */
  function getLatestRecord() {
    if (!appState.records.length) return null;
    return appState.records[appState.records.length - 1];
  }

  function renderHeaderTelemetry(record) {
    const tempEl = document.getElementById("headerTempVal");
    const humEl = document.getElementById("headerHumVal");

    if (!record) {
      tempEl.textContent = "--.-°C";
      humEl.textContent = "--% RH";
      return;
    }

    tempEl.textContent = `${record.suhu.toFixed(1)}°C`;
    humEl.textContent = `${record.kelembapan.toFixed(0)}% RH`;
  }

  function renderHero(record) {
    const statusBadge = document.getElementById("heroStatusBadge");
    const gaugeCircle = document.getElementById("heroGaugeCircle");
    const syncEl = document.getElementById("heroLastUpdate");

    if (!record) {
      statusBadge.textContent = appState.connection.state === "error" ? "TERPUTUS" : "NO DATA";
      statusBadge.setAttribute("data-status", appState.connection.state === "error" ? "PENUH" : "KOSONG");
      gaugeCircle.style.strokeDasharray = String(GAUGE_CIRCUMFERENCE);
      gaugeCircle.style.strokeDashoffset = String(GAUGE_CIRCUMFERENCE);
      document.getElementById("heroPercentValue").textContent = "--%";
      document.getElementById("heroCapacityDesc").textContent = "Menunggu data sensor";
      document.getElementById("heroDistanceValue").textContent = "--";
      document.getElementById("heroLevelStage").textContent = "Belum ada data";
      syncEl.textContent = appState.connection.lastSync ? `Sync: ${appState.connection.lastSync}` : "Sync: --";

      const wasteRect = document.getElementById("binWasteRect");
      const wasteSurface = document.getElementById("binWasteSurface");
      const sonarBeam = document.getElementById("binSonarBeam");
      wasteRect.setAttribute("y", "269.5");
      wasteRect.setAttribute("height", "0");
      wasteSurface.setAttribute("y", "269.5");
      sonarBeam.setAttribute("y2", "266");
      return;
    }

    const stage = getCapacityStage(record.persen_isi);

    statusBadge.textContent = record.status;
    statusBadge.setAttribute("data-status", record.status);
    syncEl.textContent = `Live • ${formatTimeOnly(record.timestamp)}`;

    const clampedPct = Math.max(0, Math.min(100, record.persen_isi));
    const offset = GAUGE_CIRCUMFERENCE * (1 - clampedPct / 100);
    gaugeCircle.style.strokeDasharray = String(GAUGE_CIRCUMFERENCE);
    gaugeCircle.style.strokeDashoffset = String(offset);

    document.getElementById("heroPercentValue").textContent = `${record.persen_isi.toFixed(1)}%`;
    document.getElementById("heroCapacityDesc").textContent = stage.detail;
    document.getElementById("heroDistanceValue").textContent = record.jarak.toFixed(2);
    document.getElementById("heroLevelStage").textContent = stage.label;

    const chamberTop = 88;
    const chamberBottom = 269.5;
    const chamberHeight = chamberBottom - chamberTop;
    const fillHeight = Math.max(4, (clampedPct / 100) * chamberHeight);
    const fillY = chamberBottom - fillHeight;

    const wasteRect = document.getElementById("binWasteRect");
    const wasteSurface = document.getElementById("binWasteSurface");
    const sonarBeam = document.getElementById("binSonarBeam");
    const gradTop = document.getElementById("wasteGradTop");
    const gradBottom = document.getElementById("wasteGradBottom");

    wasteRect.setAttribute("y", fillY.toFixed(1));
    wasteRect.setAttribute("height", fillHeight.toFixed(1));
    wasteSurface.setAttribute("y", Math.max(chamberTop, fillY - 2).toFixed(1));
    sonarBeam.setAttribute("y2", Math.max(chamberTop + 4, fillY).toFixed(1));

    if (record.status === "PENUH" || clampedPct >= 80) {
      gradTop.setAttribute("stop-color", "#FCA5A5");
      gradBottom.setAttribute("stop-color", "#DC2626");
    } else if (record.status === "SEGERA KOSONGKAN") {
      gradTop.setAttribute("stop-color", "#FDBA74");
      gradBottom.setAttribute("stop-color", "#EA580C");
    } else if (clampedPct >= 30) {
      gradTop.setAttribute("stop-color", "#D9EE83");
      gradBottom.setAttribute("stop-color", "#6FB468");
    } else {
      gradTop.setAttribute("stop-color", "#B8D9C4");
      gradBottom.setAttribute("stop-color", "#4D9A6A");
    }
  }

  function renderKPIs(record) {
    if (!record) {
      document.getElementById("kpiTempValue").textContent = "--";
      document.getElementById("kpiTempCondition").textContent = "--";
      document.getElementById("kpiTempCondition").className = "kpi-indicator";

      document.getElementById("kpiHumidityValue").textContent = "--";
      document.getElementById("kpiHumidityCondition").textContent = "--";
      document.getElementById("kpiHumidityCondition").className = "kpi-indicator";

      document.getElementById("kpiDistanceValue").textContent = "--";
      document.getElementById("kpiDistanceCondition").textContent = "--";
      document.getElementById("kpiDistanceCondition").className = "kpi-indicator";

      document.getElementById("kpiCapacityValue").textContent = "--";
      document.getElementById("kpiCapacityBar").style.width = "0%";
      document.getElementById("kpiCapacityCondition").textContent = "--";
      return;
    }

    const stage = getCapacityStage(record.persen_isi);

    document.getElementById("kpiTempValue").textContent = record.suhu.toFixed(2);
    const tempInd = document.getElementById("kpiTempCondition");
    if (record.suhu >= 33) {
      tempInd.textContent = "Tinggi (≥33°C)";
      tempInd.className = "kpi-indicator is-warn";
    } else {
      tempInd.textContent = "Normal";
      tempInd.className = "kpi-indicator";
    }

    document.getElementById("kpiHumidityValue").textContent = record.kelembapan.toFixed(2);
    const humInd = document.getElementById("kpiHumidityCondition");
    if (record.kelembapan >= 80) {
      humInd.textContent = "Lembap (≥80%)";
      humInd.className = "kpi-indicator is-warn";
    } else {
      humInd.textContent = "Normal";
      humInd.className = "kpi-indicator";
    }

    document.getElementById("kpiDistanceValue").textContent = record.jarak.toFixed(2);
    const distInd = document.getElementById("kpiDistanceCondition");
    if (record.jarak <= 5) {
      distInd.textContent = "Sangat dekat";
      distInd.className = "kpi-indicator is-danger";
    } else {
      distInd.textContent = "Terbaca";
      distInd.className = "kpi-indicator";
    }

    document.getElementById("kpiCapacityValue").textContent = record.persen_isi.toFixed(1);
    document.getElementById("kpiCapacityBar").style.width = `${Math.max(0, Math.min(100, record.persen_isi))}%`;
    document.getElementById("kpiCapacityCondition").textContent = stage.label;
  }

  function renderConditionPanel(record) {
    const badge = document.getElementById("condStatusBadge");
    const alertBox = document.getElementById("conditionAlertBox");
    const alertTitle = document.getElementById("conditionAlertTitle");
    const alertMessage = document.getElementById("conditionAlertMessage");
    const alertIcon = document.getElementById("conditionAlertIcon");

    if (!record) {
      badge.textContent = "NO DATA";
      badge.setAttribute("data-status", "KOSONG");
      document.getElementById("condCapacityVal").textContent = "--%";
      document.getElementById("condTempVal").textContent = "-- °C";
      document.getElementById("condHumVal").textContent = "-- %";
      alertBox.setAttribute("data-level", "normal");
      alertTitle.textContent = "Menunggu Data Sensor";
      alertMessage.textContent = "Belum ada pembacaan sensor aktif dari Supabase.";
      alertIcon.setAttribute("data-lucide", "clock");
      if (window.lucide) {
        window.lucide.createIcons({ nodes: [alertBox] });
      }
      return;
    }

    badge.textContent = record.status;
    badge.setAttribute("data-status", record.status);

    document.getElementById("condCapacityVal").textContent = `${record.persen_isi.toFixed(1)}%`;
    document.getElementById("condTempVal").textContent = `${record.suhu.toFixed(2)} °C`;
    document.getElementById("condHumVal").textContent = `${record.kelembapan.toFixed(2)} %`;

    if (record.persen_isi >= 80) {
      alertBox.setAttribute("data-level", "full");
      alertTitle.textContent = "Kapasitas Penuh";
      alertMessage.textContent = "Tempat sampah penuh. Segera kosongkan.";
      alertIcon.setAttribute("data-lucide", "alert-octagon");
    } else if (record.persen_isi >= 50 && record.suhu >= 33 && record.kelembapan >= 80) {
      alertBox.setAttribute("data-level", "priority");
      alertTitle.textContent = "Prioritas Pengosongan";
      alertMessage.textContent = "Kondisi prioritas. Sampah hangat dan lembap, segera kosongkan.";
      alertIcon.setAttribute("data-lucide", "alert-triangle");
    } else {
      alertBox.setAttribute("data-level", "normal");
      alertTitle.textContent = "Operasional Normal";
      alertMessage.textContent = "Kondisi tempat sampah masih dalam batas operasional.";
      alertIcon.setAttribute("data-lucide", "shield-check");
    }

    if (window.lucide) {
      window.lucide.createIcons({ nodes: [alertBox] });
    }
  }

  function renderRecordsTable() {
    const tbody = document.getElementById("recordsTableBody");
    const viewAllBtn = document.getElementById("viewAllRecordsBtn");

    if (!appState.records.length) {
      tbody.innerHTML = `
        <tr>
          <td colspan="6" style="text-align:center; color:#829084; padding:1.4rem;">
            Belum ada data sensor yang dimuat.
          </td>
        </tr>`;
      viewAllBtn.hidden = true;
      return;
    }

    viewAllBtn.hidden = appState.records.length <= 5;

    const sortedDesc = [...appState.records].sort((a, b) => b.timestamp - a.timestamp);
    const limit = appState.showAllRecords ? 15 : 5;
    const rows = sortedDesc.slice(0, limit);

    tbody.innerHTML = rows
      .map(
        (rec) => `
      <tr>
        <td>${formatTableTimestamp(rec.timestamp)}</td>
        <td>${rec.suhu.toFixed(2)}</td>
        <td>${rec.kelembapan.toFixed(2)}</td>
        <td>${rec.jarak.toFixed(2)}</td>
        <td>${rec.persen_isi.toFixed(1)}%</td>
        <td><span class="status-badge" data-status="${rec.status}">${rec.status}</span></td>
      </tr>`
      )
      .join("");

    viewAllBtn.setAttribute("aria-expanded", String(appState.showAllRecords));
    viewAllBtn.innerHTML = appState.showAllRecords
      ? `<span>Show Less</span><i data-lucide="chevron-up"></i>`
      : `<span>View All</span><i data-lucide="chevron-down"></i>`;

    if (window.lucide) {
      window.lucide.createIcons({ nodes: [viewAllBtn] });
    }
  }

  /* ------------------------------------------------------------------------
     6. Chart.js Analytics & Threshold Plugin
     ------------------------------------------------------------------------ */
  const capacityThresholdPlugin = {
    id: "capacityThresholdLines",
    afterDatasetsDraw(chart) {
      if (chart.canvas.id !== "chartCapacity") return;

      const { ctx, chartArea, scales } = chart;
      if (!chartArea || !scales.y) return;

      const thresholds = [
        { value: 30, label: "30%", color: "#4D9A6A" },
        { value: 50, label: "50%", color: "#D97706" },
        { value: 80, label: "80%", color: "#DC2626" }
      ];

      ctx.save();
      ctx.font = "700 10px 'Poppins', sans-serif";
      ctx.textBaseline = "bottom";

      for (const t of thresholds) {
        const yPos = scales.y.getPixelForValue(t.value);
        if (yPos < chartArea.top || yPos > chartArea.bottom) continue;

        ctx.beginPath();
        ctx.setLineDash([5, 4]);
        ctx.lineWidth = 1.3;
        ctx.strokeStyle = t.color;
        ctx.moveTo(chartArea.left, yPos);
        ctx.lineTo(chartArea.right, yPos);
        ctx.stroke();

        ctx.fillStyle = t.color;
        ctx.textAlign = "right";
        ctx.fillText(t.label, chartArea.right - 4, yPos - 3);
      }
      ctx.restore();
    }
  };

  function getFilteredRecordsForRange(range) {
    if (!appState.records.length) return [];
    const latestTs = getLatestRecord().timestamp;
    const rangeMsMap = {
      "1h": 60 * 60 * 1000,
      "6h": 6 * 60 * 60 * 1000,
      "24h": 24 * 60 * 60 * 1000,
      "7d": 7 * 24 * 60 * 60 * 1000
    };
    const cutoff = latestTs - (rangeMsMap[range] || rangeMsMap["1h"]);
    let filtered = appState.records.filter((r) => r.timestamp >= cutoff);

    // If all fetched rows fall outside 1h window (e.g. older logs), show available points cleanly
    if (filtered.length === 0) {
      filtered = appState.records.slice(-20);
    }

    if (filtered.length > 24) {
      const step = Math.ceil(filtered.length / 20);
      const sampled = filtered.filter((_, idx) => idx % step === 0);
      const last = filtered[filtered.length - 1];
      if (sampled[sampled.length - 1] !== last) {
        sampled.push(last);
      }
      return sampled;
    }
    return filtered;
  }

  function createBaseChartConfig({ label, labels, data, borderColor, backgroundColor, fill, yMin, yMax, unit }) {
    return {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label,
            data,
            borderColor,
            backgroundColor,
            fill,
            tension: 0.32,
            borderWidth: 2.4,
            pointRadius: 3,
            pointHoverRadius: 5.5,
            pointBackgroundColor: "#FFFFFF",
            pointBorderColor: borderColor,
            pointBorderWidth: 2
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
          mode: "index",
          intersect: false
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "#174C43",
            titleColor: "#D9EE83",
            bodyColor: "#F7F7EE",
            padding: 10,
            cornerRadius: 10,
            displayColors: false,
            callbacks: {
              label(ctx) {
                return `${label}: ${ctx.parsed.y} ${unit}`;
              }
            }
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: {
              color: "#829084",
              font: { family: "'Poppins', sans-serif", size: 11 },
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 6
            }
          },
          y: {
            suggestedMin: yMin,
            suggestedMax: yMax,
            grid: { color: "rgba(49, 93, 45, 0.08)" },
            ticks: {
              color: "#829084",
              font: { family: "'Poppins', sans-serif", size: 11 }
            }
          }
        }
      }
    };
  }

  function initOrUpdateCharts(animate) {
    if (typeof window.Chart === "undefined") return;

    const series = getFilteredRecordsForRange(appState.selectedRange);
    const labels = series.map((r) => formatChartTime(r.timestamp, appState.selectedRange));
    const capData = series.map((r) => r.persen_isi);
    const tempData = series.map((r) => r.suhu);
    const humData = series.map((r) => r.kelembapan);
    const distData = series.map((r) => r.jarak);

    if (!appState.charts.capacity) {
      window.Chart.register(capacityThresholdPlugin);

      appState.charts.capacity = new window.Chart(
        document.getElementById("chartCapacity"),
        createBaseChartConfig({
          label: "Kapasitas Isi",
          labels,
          data: capData,
          borderColor: "#315D2D",
          backgroundColor: "rgba(184, 217, 196, 0.35)",
          fill: true,
          yMin: 0,
          yMax: 100,
          unit: "%"
        })
      );

      appState.charts.temperature = new window.Chart(
        document.getElementById("chartTemperature"),
        createBaseChartConfig({
          label: "Suhu",
          labels,
          data: tempData,
          borderColor: "#D97706",
          backgroundColor: "rgba(217, 119, 6, 0.12)",
          fill: false,
          yMin: 22,
          yMax: 40,
          unit: "°C"
        })
      );

      appState.charts.humidity = new window.Chart(
        document.getElementById("chartHumidity"),
        createBaseChartConfig({
          label: "Kelembapan",
          labels,
          data: humData,
          borderColor: "#174C43",
          backgroundColor: "rgba(23, 76, 67, 0.14)",
          fill: true,
          yMin: 40,
          yMax: 100,
          unit: "% RH"
        })
      );

      appState.charts.distance = new window.Chart(
        document.getElementById("chartDistance"),
        createBaseChartConfig({
          label: "Jarak Sensor",
          labels,
          data: distData,
          borderColor: "#4A7C59",
          backgroundColor: "rgba(74, 124, 89, 0.12)",
          fill: false,
          yMin: 0,
          yMax: 30,
          unit: "cm"
        })
      );
      return;
    }

    const mode = animate ? undefined : "none";
    const updates = [
      [appState.charts.capacity, capData],
      [appState.charts.temperature, tempData],
      [appState.charts.humidity, humData],
      [appState.charts.distance, distData]
    ];

    for (const [chart, dataset] of updates) {
      chart.data.labels = labels;
      chart.data.datasets[0].data = dataset;
      chart.update(mode);
    }
  }

  function renderDashboard(animateCharts) {
    const latest = getLatestRecord();
    renderHeaderTelemetry(latest);
    renderHero(latest);
    renderKPIs(latest);
    renderConditionPanel(latest);
    renderRecordsTable();
    initOrUpdateCharts(animateCharts);
  }

  /* ------------------------------------------------------------------------
     7. Navigation & Responsive Top Header Drawer
     ------------------------------------------------------------------------ */
  function setMobileDrawerState(isOpen) {
    const drawer = document.getElementById("mobileNavDrawer");
    const hamburger = document.getElementById("hamburgerBtn");
    const icon = document.getElementById("hamburgerIcon");
    if (!drawer || !hamburger) return;

    drawer.hidden = !isOpen;
    hamburger.setAttribute("aria-expanded", String(isOpen));
    hamburger.setAttribute("aria-label", isOpen ? "Tutup menu navigasi" : "Buka menu navigasi");

    if (icon) {
      icon.setAttribute("data-lucide", isOpen ? "x" : "menu");
      if (window.lucide) {
        window.lucide.createIcons({ nodes: [hamburger] });
      }
    }
  }

  function toggleMobileDrawer() {
    const drawer = document.getElementById("mobileNavDrawer");
    if (!drawer) return;
    setMobileDrawerState(drawer.hidden);
  }

  function switchView(viewName) {
    const isSettings = viewName === "settings";
    appState.activeView = isSettings ? "settings" : "dashboard";

    const viewDashboard = document.getElementById("viewDashboard");
    const viewSettings = document.getElementById("viewSettings");
    const navDashboard = document.getElementById("navDashboard");
    const navSettings = document.getElementById("navSettings");
    const mobileNavDashboard = document.getElementById("mobileNavDashboard");
    const mobileNavSettings = document.getElementById("mobileNavSettings");

    if (isSettings) {
      viewDashboard.hidden = true;
      viewDashboard.classList.remove("is-active");
      viewSettings.hidden = false;
      viewSettings.classList.add("is-active");
    } else {
      viewSettings.hidden = true;
      viewSettings.classList.remove("is-active");
      viewDashboard.hidden = false;
      viewDashboard.classList.add("is-active");
    }

    navDashboard.classList.toggle("is-active", !isSettings);
    navDashboard.setAttribute("aria-selected", String(!isSettings));
    navSettings.classList.toggle("is-active", isSettings);
    navSettings.setAttribute("aria-selected", String(isSettings));

    mobileNavDashboard?.classList.toggle("is-active", !isSettings);
    mobileNavSettings?.classList.toggle("is-active", isSettings);

    setMobileDrawerState(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ------------------------------------------------------------------------
     8. Toast & Settings Management (Saves + Live Connects)
     ------------------------------------------------------------------------ */
  function showToast(message) {
    const toast = document.getElementById("toastNotification");
    const toastMsg = document.getElementById("toastMessage");

    toastMsg.textContent = message;
    toast.hidden = false;

    if (window.lucide) {
      window.lucide.createIcons({ nodes: [toast] });
    }

    clearTimeout(appState.toastTimer);
    appState.toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 4200);
  }

  function clearSettingsErrors() {
    const fields = [
      ["supabaseUrl", "supabaseUrlError"],
      ["supabaseApiKey", "supabaseKeyError"],
      ["supabaseTableName", "supabaseTableError"]
    ];
    for (const [inputId, errId] of fields) {
      document.getElementById(inputId).classList.remove("is-invalid");
      const errEl = document.getElementById(errId);
      errEl.textContent = "";
      errEl.hidden = true;
    }
  }

  function showFieldError(inputId, errId, message) {
    const input = document.getElementById(inputId);
    const errEl = document.getElementById(errId);
    input.classList.add("is-invalid");
    errEl.textContent = message;
    errEl.hidden = false;
  }

  function syncInputsFromConfig() {
    document.getElementById("supabaseUrl").value = appState.config.url;
    document.getElementById("supabaseApiKey").value = appState.config.apiKey;
    document.getElementById("supabaseTableName").value = appState.config.tableName;
  }

  function loadSavedSettings() {
    appState.config = { ...DEFAULT_SUPABASE_CONFIG };
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved.url) appState.config.url = saved.url;
        if (saved.apiKey) appState.config.apiKey = saved.apiKey;
        if (saved.tableName) appState.config.tableName = saved.tableName;
      }
    } catch {
      // Fall back to default configuration
    }
    syncInputsFromConfig();
  }

  function initSettingsHandlers() {
    const form = document.getElementById("supabaseSettingsForm");
    const urlInput = document.getElementById("supabaseUrl");
    const keyInput = document.getElementById("supabaseApiKey");
    const tableInput = document.getElementById("supabaseTableName");
    const toggleBtn = document.getElementById("toggleApiKeyBtn");
    const toggleLabel = document.getElementById("toggleApiKeyLabel");
    const toggleIcon = document.getElementById("toggleApiKeyIcon");
    const resetBtn = document.getElementById("resetConfigBtn");
    const saveBtn = document.getElementById("saveConfigBtn");

    toggleBtn.addEventListener("click", () => {
      const isPassword = keyInput.type === "password";
      keyInput.type = isPassword ? "text" : "password";
      toggleBtn.setAttribute("aria-pressed", String(isPassword));
      toggleBtn.setAttribute("aria-label", isPassword ? "Hide API Key" : "Show API Key");
      toggleLabel.textContent = isPassword ? "Hide" : "Show";
      toggleIcon.setAttribute("data-lucide", isPassword ? "eye-off" : "eye");

      if (window.lucide) {
        window.lucide.createIcons({ nodes: [toggleBtn] });
      }
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      clearSettingsErrors();

      const urlVal = urlInput.value.trim();
      const keyVal = keyInput.value.trim();
      const tableVal = tableInput.value.trim();
      let hasError = false;

      if (!isValidHttpsUrl(urlVal)) {
        showFieldError(
          "supabaseUrl",
          "supabaseUrlError",
          "Masukkan URL HTTPS yang valid (contoh: https://your-project.supabase.co/rest/v1/log_sensor)."
        );
        hasError = true;
      }

      if (!keyVal) {
        showFieldError("supabaseApiKey", "supabaseKeyError", "Supabase API Key wajib diisi.");
        hasError = true;
      }

      if (!tableVal) {
        showFieldError("supabaseTableName", "supabaseTableError", "Nama tabel tidak boleh kosong.");
        hasError = true;
      }

      if (hasError) return;

      appState.config = { url: urlVal, apiKey: keyVal, tableName: tableVal };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(appState.config));

      saveBtn.disabled = true;
      const connected = await connectAndSyncSupabase({ showSuccessToast: true, animateCharts: true });
      saveBtn.disabled = false;

      if (!connected) {
        showToast("Konfigurasi disimpan, tetapi gagal terhubung ke URL Supabase.");
      }
    });

    resetBtn.addEventListener("click", async () => {
      clearSettingsErrors();
      localStorage.removeItem(STORAGE_KEY);
      appState.config = { ...DEFAULT_SUPABASE_CONFIG };
      syncInputsFromConfig();

      keyInput.type = "password";
      toggleLabel.textContent = "Show";
      toggleBtn.setAttribute("aria-pressed", "false");
      toggleIcon.setAttribute("data-lucide", "eye");
      if (window.lucide) {
        window.lucide.createIcons({ nodes: [toggleBtn] });
      }

      await connectAndSyncSupabase({ showSuccessToast: true, animateCharts: true });
    });
  }

  /* ------------------------------------------------------------------------
     9. Event Wiring & App Initialization
     ------------------------------------------------------------------------ */
  function bindEvents() {
    document.querySelectorAll("[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    document.querySelector(".brand[data-nav]")?.addEventListener("click", (e) => {
      e.preventDefault();
      switchView("dashboard");
    });

    document.getElementById("backToDashboardBtn")?.addEventListener("click", () => switchView("dashboard"));
    document.getElementById("dashboardGoSettingsBtn")?.addEventListener("click", () => switchView("settings"));
    document.getElementById("hamburgerBtn")?.addEventListener("click", toggleMobileDrawer);

    document.querySelectorAll(".filter-btn[data-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".filter-btn[data-range]").forEach((el) => el.classList.remove("is-active"));
        btn.classList.add("is-active");
        appState.selectedRange = btn.dataset.range;
        initOrUpdateCharts(true);
      });
    });

    document.getElementById("viewAllRecordsBtn")?.addEventListener("click", () => {
      appState.showAllRecords = !appState.showAllRecords;
      renderRecordsTable();
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    if (window.lucide) {
      window.lucide.createIcons();
    }

    updateLiveClock();
    setInterval(updateLiveClock, 1000);

    bindEvents();
    initSettingsHandlers();
    loadSavedSettings();

    // Render initial UI shell then immediately connect to Supabase
    renderConnectionUI();
    renderDashboard(false);
    connectAndSyncSupabase({ showSuccessToast: false, animateCharts: true });

    // Poll Supabase every 5 seconds
    appState.pollTimer = setInterval(() => {
      connectAndSyncSupabase({ showSuccessToast: false, animateCharts: false });
    }, POLL_INTERVAL_MS);
  });
})();
