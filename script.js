// ============================================================
// HỆ THỐNG GIÁM SÁT VÀ CẢNH BÁO LŨ - XỬ LÝ DỮ LIỆU & GIAO DIỆN
// ============================================================
// Cấu trúc Firebase theo từng trạm (station-1, station-2, station-3):
//   - Stations/<id>/FloodSystem   : dữ liệu mới nhất từ ESP32
//   - Stations/<id>/Measurement   : lịch sử các lần đo từ ESP32
//   - Stations/<id>/Configuration : cấu hình ngưỡng & chu kỳ đo (Web ghi, ESP32 đọc)
//   - WebSettings/<id>            : mực nước tham chiếu & 3 mức cảnh báo (chỉ Web dùng)
//
// Mực nước dâng = mực nước tham chiếu - khoảng cách đo hiện tại.
// ============================================================

import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
    getDatabase,
    ref,
    onValue,
    update,
    get,
    set,
    runTransaction,
    query,
    orderByKey,
    startAfter,
    endAt,
    limitToFirst,
    limitToLast,
    increment,
    onChildAdded,
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-database.js";
import {
    getAuth,
    GoogleAuthProvider,
    signInWithPopup,
    signOut,
    onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

// Cấu hình kết nối Firebase Realtime Database
const firebaseConfig = {
    apiKey: "AIzaSyCy37cWboOIIxPN0_LvnZiefjDq1Z5coEw",
    authDomain: "flood-iot-9bd06.firebaseapp.com",
    databaseURL: "https://flood-iot-9bd06-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "flood-iot-9bd06",
    storageBucket: "flood-iot-9bd06.firebasestorage.app",
    messagingSenderId: "999141864715",
    appId: "1:999141864715:web:0baa1905357397afd55e0e",
    measurementId: "G-BG54YREV5D",
};

const app = initializeApp(firebaseConfig);
const database = getDatabase(app);
const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

// Danh sách email Google có quyền quản trị trên giao diện (để [] nếu kiểm soát bằng Firebase Rules)
const ADMIN_EMAILS = [ "duongtuyen130804@gmail.com" ];

const connectedRef = ref(database, ".info/connected");
// Độ lệch thời gian (ms) giữa đồng hồ máy chủ Firebase và trình duyệt
const serverTimeOffsetRef = ref(database, ".info/serverTimeOffset");
let serverTimeOffsetMs = 0;
let serverTimeOffsetLoaded = false;
function serverNow() {
    return Date.now() + serverTimeOffsetMs;
}

function getChartHistory(stationId, scope) {
    const clearedThrough = state.chartHistoryClearThrough[scope][stationId];
    const history = state.stations[stationId].history;
    return clearedThrough === undefined
        ? history
        : history.filter((point) => point.t.getTime() > clearedThrough);
}

function clearChartHistory(stationId = null) {
    const scope = stationId ? "stations" : "home";
    const stationIds = stationId ? [stationId] : STATION_IDS;

    stationIds.forEach((id) => {
        const history = state.stations[id].history;
        const latestTimestamp = history.reduce(
            (latest, point) => Math.max(latest, point.t.getTime()),
            serverNow()
        );
        const previousCutoff = state.chartHistoryClearThrough[scope][id];
        state.chartHistoryClearThrough[scope][id] =
            previousCutoff === undefined ? latestTimestamp : Math.max(previousCutoff, latestTimestamp);
    });

    if (stationId) {
        // Khi ẩn lịch sử, đặt lại luôn mốc dự đoán và tính lại xu hướng
        state.stations[stationId].predictionResetAt = null;
        renderPredictionReset(stationId);
        stationCharts[stationId].resetZoom();
        renderChartForStation(stationId);
        renderPredictionForStation(stationId);
    } else {
        homeChart.resetZoom();
        renderHomeChart();
    }
}

// ------------------------------------------------------------
// HẰNG SỐ CẤU HÌNH
// ------------------------------------------------------------
// Firebase RTDB chỉ lưu đệm dữ liệu gần đây (tối đa 7 ngày / 10.100 bản ghi mỗi trạm)
const MAX_MEASUREMENTS = 10100;
const RETENTION_DAYS = 7;
const RETENTION_MS = RETENTION_DAYS * 24 * 3600 * 1000;
const CLIENT_HISTORY_LIMIT = 10100;
const PRUNE_INTERVAL_MS = 3600 * 1000;
const PRUNE_BATCH = 500;
const PRUNE_MAX_ROUNDS = 40;

// Giới hạn chu kỳ đo (giây), đồng bộ với firmware ESP32
const DEFAULT_MEASURE_INTERVAL_SEC = 300;
const MIN_MEASURE_INTERVAL_SEC = 60;
const MAX_MEASURE_INTERVAL_SEC = 86400;

// Giới hạn khoảng cách ngưỡng hợp lệ cho cảm biến
const MIN_THRESHOLD_DIST_M = 0.4;
const MAX_THRESHOLD_DIST_M = 100;

// Định dạng giây sang chuỗi "m:ss" (vd: 170 -> "2:50")
function formatMSS(totalSec) {
    if (!Number.isFinite(totalSec)) return "--:--";
    const sec = Math.round(totalSec);
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

// Chuyển chuỗi "m:ss" sang số giây, trả về null nếu sai định dạng
function parseMSS(text) {
    const m = /^\s*(\d{1,4}):([0-5]\d)\s*$/.exec(String(text));
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
}

// Làm tròn khoảng cách về 0,1 mm để tránh sai số dấu phẩy động
function roundDist(x) {
    return Math.round(x * 10000) / 10000;
}

// Kiểm tra tính hợp lệ của bộ cấu hình trước khi gửi xuống ESP32
function validateConfigValues(intervalSec, initialLevel, levels) {
    if (!Number.isInteger(intervalSec) || intervalSec < MIN_MEASURE_INTERVAL_SEC || intervalSec > MAX_MEASURE_INTERVAL_SEC) {
        return {
            ok: false,
            field: "interval",
            message: `Chu kỳ đo phải từ ${formatMSS(MIN_MEASURE_INTERVAL_SEC)} đến ${formatMSS(MAX_MEASURE_INTERVAL_SEC)} (phút:giây).`,
        };
    }
    const d1 = roundDist(initialLevel - levels.level1);
    const d2 = roundDist(initialLevel - levels.level2);
    const d3 = roundDist(initialLevel - levels.level3);
    if (![d1, d2, d3].every(Number.isFinite) || !(d1 > d2 && d2 > d3)) {
        return {
            ok: false,
            field: "levels",
            message: "Các mức cảnh báo phải tăng dần: Mức 1 < Mức 2 < Mức 3.",
        };
    }
    if (d3 < MIN_THRESHOLD_DIST_M) {
        const maxH3 = roundDist(initialLevel - MIN_THRESHOLD_DIST_M);
        const minRef = roundDist(levels.level3 + MIN_THRESHOLD_DIST_M);
        return {
            ok: false,
            field: "d3",
            d3,
            maxH3,
            minRef,
            message:
                `Khoảng cách ngưỡng mức 3 = mực nước tham chiếu - mức 3 = ${formatVN(d3)} m, nhỏ hơn giới hạn ${formatVN(MIN_THRESHOLD_DIST_M)} m ` +
                `(quá gần cảm biến). Cần mức 3 ≤ ${formatVN(maxH3)} m (với mực nước tham chiếu hiện tại) ` +
                `hoặc mực nước tham chiếu ≥ ${formatVN(minRef)} m (với mức 3 hiện tại).`,
        };
    }
    if (d1 > MAX_THRESHOLD_DIST_M) {
        return {
            ok: false,
            field: "dmax",
            d1,
            message:
                `Khoảng cách ngưỡng mức 1 = mực nước tham chiếu - mức 1 = ${formatVN(d1)} m, vượt giới hạn ${formatVN(MAX_THRESHOLD_DIST_M)} m ` +
                `mà ESP32 chấp nhận. Hãy giảm mực nước tham chiếu hoặc tăng mức 1.`,
        };
    }
    return { ok: true, d1, d2, d3 };
}

function validateStationConfig(s) {
    return validateConfigValues(s.measureIntervalSec, s.initialLevel, s.alertLevels);
}

// Ngưỡng thời gian coi trạm bị mất kết nối: 1,5 * chu kỳ đo + 30 giây dự phòng
const STALE_GRACE_MS = 30 * 1000;
function staleBasisSec(s) {
    const base = Number.isFinite(s.measureIntervalSec) ? s.measureIntervalSec : DEFAULT_MEASURE_INTERVAL_SEC;
    let sec = base;
    if (Number.isFinite(s.deviceIntervalSec) && s.deviceIntervalSec > 0) {
        sec = s.deviceIntervalSec;
        if (Number.isFinite(s.prevDeviceIntervalSec) && s.prevDeviceIntervalSec > sec) sec = s.prevDeviceIntervalSec;
    }
    // Giữ chu kỳ lớn hơn trong thời gian chờ ESP32 đồng bộ chu kỳ mới
    if (s.intervalGraceUntil && Date.now() < s.intervalGraceUntil) {
        sec = Math.max(sec, base, Number.isFinite(s.prevMeasureIntervalSec) ? s.prevMeasureIntervalSec : 0);
    }
    return sec;
}
function staleMsFor(s) {
    return staleBasisSec(s) * 1000 * 1.5 + STALE_GRACE_MS;
}

// Tuổi dữ liệu của trạm (ms) tính từ lần gửi gần nhất của thiết bị
function stationDataAgeMs(s) {
    if (Number.isFinite(s.deviceUpdatedAt)) return serverNow() - s.deviceUpdatedAt;
    if (s.lastReceivedAt) return Date.now() - s.lastReceivedAt;
    return Infinity;
}

// Giá trị mặc định khi trạm chưa có cài đặt trên Firebase
const DEFAULT_INITIAL_LEVEL = 2.0;
const DEFAULT_ALERT_LEVELS = { level1: 0.6, level2: 1.0, level3: 1.4 };
const DEFAULT_DISTANCES = { "1-2": 5.0, "2-3": 7.0 }; // km

const RANGE_MS = {
    "6h": 6 * 3600 * 1000,
    "12h": 12 * 3600 * 1000,
    "24h": 24 * 3600 * 1000,
    "7d": 7 * 24 * 3600 * 1000,
};

// Khoảng trống tối thiểu (10 phút hoặc 2,5 * chu kỳ đo) để ngắt đường nối trên biểu đồ
const MIN_CHART_GAP_MS = 10 * 60 * 1000;
function chartGapMsFor(intervalSec) {
    const sec = Number.isFinite(intervalSec) ? intervalSec : DEFAULT_MEASURE_INTERVAL_SEC;
    return Math.max(MIN_CHART_GAP_MS, sec * 1000 * 2.5);
}

// Giới hạn số điểm hiển thị trên Chart.js để giữ hiệu năng mượt khi xem 7 ngày
const CHART_MAX_POINTS = 1200;

const HORIZON_LABEL = { 30: "30 phút", 60: "60 phút", 180: "3 giờ" };

// Tham số hồi quy Theil-Sen cho dự đoán xu hướng mực nước
const PREDICTION_MAX_POINTS = 30;
const PREDICTION_MIN_POINTS = 3;
const MIN_PREDICTION_SPAN_MINUTES = 2; // tránh khuếch đại độ dốc khi khoảng thời gian quá ngắn
const PREDICTION_STABLE_M = 0.01;

const SEVERITY_COLOR = {
    normal: "#00a651",
    warning: "#f5a623",
    danger: "#d9534f",
    critical: "#8e1a1a",
    unknown: "#8a8a8a",
};

const SEVERITY_LABEL = {
    normal: "🟢 Bình thường",
    warning: "🟠 Cảnh báo",
    danger: "🔴 Nguy hiểm",
    critical: "🆘 SOS - Nguy cấp",
    unknown: "⚪ Chưa có dữ liệu",
};

const SEVERITY_DESC = {
    normal: "Mực nước đang ở mức an toàn. Không cần hành động.",
    warning: "Mực nước đã dâng qua Cảnh báo mức 1. Cần theo dõi.",
    danger: "Mực nước đã dâng qua Cảnh báo mức 2. Cần chuẩn bị phương án ứng phó.",
    critical: "Mực nước đã dâng qua Cảnh báo mức 3 (SOS). ESP32 đã/sẽ gửi SMS, gọi điện và bật còi cảnh báo.",
    unknown: "Chưa có đủ dữ liệu để đánh giá tình trạng.",
    outOfRangeNear:
        "Mực nước đang dâng và đã vào vùng mù của cảm biến (vượt giới hạn đo gần 0,25 m). Trạm được xem là vượt Cảnh báo mức 3 (SOS) - nguy cấp.",
    outOfRangeFar: "Mực nước đang rút và đã ra ngoài giới hạn đo xa 6,00 m của cảm biến. Mực nước được xem là an toàn.",
    outOfRangeUnknown:
        "Cảm biến ngoài tầm đo, chưa xác định được xu hướng từ các lần đo trước. Trạng thái được giữ theo lần đo hợp lệ gần nhất.",
    notConnected: "Trạm chưa được kết nối - chưa có thiết bị ESP32 thật gửi dữ liệu.",
};

const ALL_SEVERITY_CLASSES = ["is-normal", "is-warning", "is-danger", "is-critical", "is-unknown"];

const STATION_IDS = ["station-1", "station-2", "station-3"];
const STATION_META = {
    "station-1": { name: "Trạm 1", deviceId: "ESP32-STATION-01", color: "#2196f3" },
    "station-2": { name: "Trạm 2", deviceId: "ESP32-STATION-02", color: "#00a651" },
    "station-3": { name: "Trạm 3", deviceId: "ESP32-STATION-03", color: "#d9534f" },
};

// Cặp trạm tính tốc độ truyền lũ (cặp 1-3 cộng dồn khoảng cách từ 1-2 và 2-3)
const FLOW_PAIRS = {
    "1-2": { from: "station-1", to: "station-2", distanceKey: "1-2" },
    "2-3": { from: "station-2", to: "station-3", distanceKey: "2-3" },
    "1-3": { from: "station-1", to: "station-3", distanceKey: null },
};

// ------------------------------------------------------------
// TRẠNG THÁI DÙNG CHUNG
// ------------------------------------------------------------
function createStationState(stationId) {
    return {
        id: stationId,
        distance: null, // khoảng cách đo từ cảm biến (m), -1 nếu ngoài tầm đo
        outOfRange: false,
        lastUpdateRaw: null,
        lastReceivedAt: null, // thời điểm trình duyệt nhận gói tin mới (dự phòng khi thiếu UpdatedAt)
        deviceUpdatedAt: null, // giờ máy chủ Firebase (ms) lúc thiết bị gửi lần cuối
        deviceStamp: null, // chuỗi nhận diện lần gửi mới của thiết bị
        prevMeasureIntervalSec: null,
        intervalGraceUntil: 0,
        deviceIntervalSec: null, // chu kỳ đo thực tế ESP32 đang áp dụng
        prevDeviceIntervalSec: null,
        configLoaded: false,
        remoteConfig: null,
        configWritePending: false,
        startupPrunePending: false,
        startupPruneCapKey: null,
        initialLevel: DEFAULT_INITIAL_LEVEL,
        alertLevels: { ...DEFAULT_ALERT_LEVELS },
        history: [], // [{ t: Date, distance: number, rise: number }]
        webSettingsInitialized: false,
        isCleaningUp: false,
        hasReceivedData: false, // true khi trạm từng nhận dữ liệu FloodSystem từ Firebase
        measureIntervalSec: DEFAULT_MEASURE_INTERVAL_SEC,
        predictionResetAt: null, // mốc thời gian (ms) khi bấm "Làm lại dự đoán"
    };
}

const state = {
    currentViewId: "home",
    activeRange: "6h",
    firebaseConnected: false,
    authUser: null,
    activeFlowPair: "1-2",
    flowLog: { "1-2": {}, "2-3": {}, "1-3": {} }, // đồng bộ với WebSettings/FlowSpeedPeakLog
    flowLogLoaded: false,
    flowLogPending: {},
    flowManualResults: { "1-2": null, "2-3": null, "1-3": null },
    distances: { ...DEFAULT_DISTANCES },
    distancesInitialized: false,
    chartHistoryClearThrough: { home: {}, stations: {} },
    stations: {
        "station-1": createStationState("station-1"),
        "station-2": createStationState("station-2"),
        "station-3": createStationState("station-3"),
    },
};

// ------------------------------------------------------------
// THAM CHIẾU FIREBASE THEO TRẠM
// ------------------------------------------------------------
function stationRefs(stationId) {
    return {
        flood: ref(database, `Stations/${stationId}/FloodSystem`),
        measurement: ref(database, `Stations/${stationId}/Measurement`),
        configuration: ref(database, `Stations/${stationId}/Configuration`),
        webSettings: ref(database, `WebSettings/${stationId}`),
    };
}

const distancesRef = ref(database, "WebSettings/StationDistances");
const flowLogRef = ref(database, "WebSettings/FlowSpeedPeakLog");

// ------------------------------------------------------------
// XÁC THỰC QUẢN TRỊ VIÊN (Google Sign-In)
// ------------------------------------------------------------
function isAdminUser() {
    if (!state.authUser) return false;
    if (ADMIN_EMAILS.length === 0) return true;
    const email = String(state.authUser.email || "").toLowerCase();
    return ADMIN_EMAILS.some((allowed) => allowed.toLowerCase() === email);
}

function handleWriteError(context, error) {
    console.error(`${context}:`, error);
    if (error && (error.code === "PERMISSION_DENIED" || /permission_denied/i.test(String(error.message)))) {
        alert("Tài khoản hiện tại không có quyền chỉnh sửa dữ liệu trên Firebase.");
    }
}

// ------------------------------------------------------------
// HÀM TIỆN ÍCH
// ------------------------------------------------------------
function isOutOfRange(distance) {
    return !Number.isFinite(distance) || distance < 0;
}

// Phân loại trạng thái khi cảm biến báo ngoài tầm đo (-1) dựa trên xu hướng gần nhất
const SENSOR_MIN_RANGE_M = 0.25; // vùng mù của cảm biến AJ-SR04M
const SENSOR_MAX_RANGE_M = 6.0;
const NEAR_LIMIT_M = 1.0; // khớp OOR_NEAR_LIMIT_M trong firmware ESP32
const FAR_LIMIT_MARGIN_M = 0.5;
const TREND_MIN_CHANGE_M = 0.02;
const OOR_TREND_POINTS = 3;
const OUT_OF_RANGE_TEXT = "Ngoài tầm đo";
const OUT_OF_RANGE_NOTE = {
    near: "Mặt nước cách cảm biến dưới 0,25 m (vùng mù)",
    far: "Mặt nước cách cảm biến trên 6,00 m",
    unknown: "Chưa xác định được xu hướng",
};
const OUT_OF_RANGE_SHORT = { near: " (vùng mù)", far: " (> 6 m)", unknown: "" };
const OUT_OF_RANGE_DESC_KEY = { near: "outOfRangeNear", far: "outOfRangeFar", unknown: "outOfRangeUnknown" };

function lastValidPoints(s, n) {
    return s.history.filter((p) => Number.isFinite(p.distance) && p.distance >= 0).slice(-n);
}

function classifyOutOfRange(s) {
    const pts = lastValidPoints(s, OOR_TREND_POINTS);
    if (pts.length < 2) return "unknown";
    const oldest = pts[0].distance;
    const newest = pts[pts.length - 1].distance;
    const change = oldest - newest; // > 0: khoảng cách giảm = nước dâng
    const d3 = s.initialLevel - s.alertLevels.level3;
    const nearLimit = Math.max(NEAR_LIMIT_M, Number.isFinite(d3) ? d3 : 0);
    if (change >= TREND_MIN_CHANGE_M && newest <= nearLimit) return "near";
    if (-change >= TREND_MIN_CHANGE_M && newest >= SENSOR_MAX_RANGE_M - FAR_LIMIT_MARGIN_M) return "far";
    return "unknown";
}

function lastValidSeverity(s) {
    const pts = lastValidPoints(s, 1);
    if (pts.length === 0) return "unknown";
    return computeSeverity(computeRise(pts[0].distance, s.initialLevel), s.alertLevels);
}

// Mức nước dâng (m) = mốc tham chiếu - khoảng cách đo hiện tại
function computeRise(distance, initialLevel) {
    return initialLevel - distance;
}

function computeSeverity(rise, levels) {
    if (!Number.isFinite(rise)) return "unknown";
    if (rise >= levels.level3) return "critical";
    if (rise >= levels.level2) return "danger";
    if (rise >= levels.level1) return "warning";
    return "normal";
}

function formatVNDateTime(raw) {
    if (!raw || raw === "N/A") return "--:--:-- --/--/----";
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(raw);
    if (!m) return raw;
    const [, y, mo, d, h, mi, s] = m;
    return `${h}:${mi}:${s} ${d}/${mo}/${y}`;
}

function parseVNDateTimeToDate(raw) {
    if (!raw) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(raw);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const h = Number(m[4]);
    const mi = Number(m[5]);
    const s = Number(m[6]);
    return new Date(y, mo - 1, d, h, mi, s);
}

// Xác định thời điểm đo: ưu tiên timestamp từ ESP32, nếu "N/A" thì suy ra từ serverTs - ageSec
const MIN_VALID_SERVER_TS = Date.UTC(2024, 0, 1);
function measurementTimeFromRecord(timestampRaw, serverTs, ageSec) {
    const t = parseVNDateTimeToDate(timestampRaw);
    if (t) return t;
    if (serverTs === null || serverTs === undefined || ageSec === null || ageSec === undefined) return null;
    const st = Number(serverTs);
    const age = Number(ageSec);
    if (!Number.isFinite(st) || st < MIN_VALID_SERVER_TS || !Number.isFinite(age) || age < 0) return null;
    return new Date(Math.round((st - age * 1000) / 1000) * 1000);
}

// Loại bỏ mốc thời gian lỗi nằm ở tương lai xa (tránh kéo giãn trục X biểu đồ)
const FUTURE_TOLERANCE_MS = 2 * 60 * 1000;
function isPlausibleMeasurementTime(date) {
    return date instanceof Date && !isNaN(date.getTime()) && date.getTime() <= Date.now() + FUTURE_TOLERANCE_MS;
}

// Ước lượng tốc độ thay đổi mực nước (m/phút) bằng hồi quy Theil-Sen
function theilSenSlopePerMinute(points) {
    if (points.length < PREDICTION_MIN_POINTS) return null;
    const t0 = points[0].t.getTime();
    const xs = points.map((p) => (p.t.getTime() - t0) / 60000);
    const ys = points.map((p) => p.rise);

    const spanMinutes = xs[xs.length - 1] - xs[0];
    if (spanMinutes < MIN_PREDICTION_SPAN_MINUTES) return null;

    const slopes = [];
    for (let i = 0; i < xs.length - 1; i += 1) {
        for (let j = i + 1; j < xs.length; j += 1) {
            const dx = xs[j] - xs[i];
            if (dx > 1e-9) slopes.push((ys[j] - ys[i]) / dx);
        }
    }
    if (slopes.length === 0) return null;
    slopes.sort((a, b) => a - b);
    const mid = Math.floor(slopes.length / 2);
    return slopes.length % 2 === 1 ? slopes[mid] : (slopes[mid - 1] + slopes[mid]) / 2;
}

function isStationFresh(s) {
    return stationDataAgeMs(s) <= staleMsFor(s);
}

function isStationConnected(stationId) {
    return state.stations[stationId].hasReceivedData;
}

function stationSeverity(s, stationId) {
    if (!isStationConnected(stationId)) return "unknown";
    if (s.distance === null) return "unknown";
    if (s.outOfRange) {
        const kind = classifyOutOfRange(s);
        if (kind === "near") return "critical"; // dâng vào vùng mù -> mức 3
        if (kind === "far") return "normal"; // rút ra ngoài 6 m -> an toàn
        return lastValidSeverity(s);
    }
    return computeSeverity(computeRise(s.distance, s.initialLevel), s.alertLevels);
}

function setSeverityClasses(elm, severity) {
    elm.classList.remove(...ALL_SEVERITY_CLASSES);
    elm.classList.add(`is-${severity}`);
}

function flashSaved(button) {
    const original = button.textContent;
    button.textContent = "✔ Đã lưu";
    button.disabled = true;
    setTimeout(() => {
        button.textContent = original;
        button.disabled = false;
    }, 1100);
}

// Hiển thị phản hồi đã gửi lệnh lên Firebase
function flashSent(button, stationId) {
    const original = button.innerHTML;
    button.textContent = "✔ Đã gửi lệnh";
    button.disabled = true;
    setTimeout(() => {
        button.innerHTML = original;
        button.disabled = !isStationConnected(stationId);
    }, 1500);
}

// ------------------------------------------------------------
// XÂY DỰNG GIAO DIỆN TỪNG TRẠM TỪ TEMPLATE
// ------------------------------------------------------------
const stationViewTemplate = document.getElementById("stationViewTemplate");
const stationViewsContainer = document.getElementById("stationViewsContainer");
const navList = document.getElementById("navList");
const navStationTemplate = document.getElementById("navStationTemplate");

// stationEls[stationId] = { root, waterLevel, ... } - tham chiếu DOM riêng cho từng trạm
const stationEls = {};

// Chart.js instance riêng cho từng trạm + 1 instance dùng chung cho trang chủ
const stationCharts = {};
let homeChart = null;

const chartZoomPlugin = window.zoomPlugin || window.ChartZoom || window["chartjs-plugin-zoom"];
if (chartZoomPlugin) Chart.register(chartZoomPlugin);

Chart.defaults.font.size = 15;
Chart.defaults.font.family = '"Segoe UI", Arial, Helvetica, sans-serif';

// Cấu hình zoom/pan riêng cho từng biểu đồ (cuộn chuột phóng to, mặc định kéo để di chuyển)
function createChartZoomOptions() {
    return {
        zoom: {
            wheel: {
                enabled: true,
                speed: 0.1,
            },
            pinch: {
                enabled: true,
            },
            drag: {
                enabled: false, // bật bằng nút "🔍 Chọn vùng"
                backgroundColor: "rgba(33, 150, 243, 0.15)",
                borderColor: "#2196f3",
                borderWidth: 1,
                threshold: 10, // kéo dưới 10 px coi như bấm nhầm, không phóng to
            },
            mode: "xy",
            onZoomComplete: ({ chart }) => refreshChartDetail(chart), // vẽ lại chi tiết vùng đang xem
        },
        pan: {
            enabled: true, // luôn true; chế độ chọn vùng chỉ đổi phím bổ trợ (modifierKey)
            mode: "xy",
            threshold: 4,
            modifierKey: null,
            onPanComplete: ({ chart }) => refreshChartDetail(chart),
        },
    };
}

// Bật/tắt chế độ kéo chuột chọn vùng để phóng to
function setChartSelectZoom(chart, enabled, toggleBtn, canvasWrapper) {
    const zoomOpts = chart.options.plugins.zoom;
    zoomOpts.zoom.drag.enabled = enabled;
    zoomOpts.pan.modifierKey = enabled ? "shift" : null;
    chart.update("none");

    toggleBtn.setAttribute("aria-pressed", enabled ? "true" : "false");
    canvasWrapper.classList.toggle("is-select-zoom", enabled);
}

function bindSelectZoomToggle(getChart, toggleBtn, canvasWrapper) {
    toggleBtn.addEventListener("click", () => {
        const enabled = toggleBtn.getAttribute("aria-pressed") !== "true";
        setChartSelectZoom(getChart(), enabled, toggleBtn, canvasWrapper);
    });
}

function buildStationView(stationId) {
    const fragment = stationViewTemplate.content.cloneNode(true);
    const root = fragment.querySelector(".view--station");
    root.id = `view-${stationId}`;
    root.dataset.viewId = stationId;
    root.hidden = true;

    const meta = STATION_META[stationId];

    root.querySelectorAll('[data-field="stationLabel"]').forEach((elm) => {
        elm.textContent = meta.name;
    });
    root.querySelectorAll('[data-field="deviceName"]').forEach((elm) => {
        elm.textContent = meta.name;
    });
    root.querySelector('[data-field="deviceId"]').textContent = meta.deviceId;

    const els = {
        root,
        connectionStatus: root.querySelector('[data-field="connectionStatus"]'),
        waterLevel: root.querySelector('[data-field="waterLevel"]'),
        waterLevelUnit: root.querySelector('[data-field="waterLevelUnit"]'),
        waterLevelDelta: root.querySelector('[data-field="waterLevelDelta"]'),
        waterLevelDeltaIcon: root.querySelector('[data-field="waterLevelDeltaIcon"]'),
        waterLevelDeltaValue: root.querySelector('[data-field="waterLevelDeltaValue"]'),
        waterLevelNote: root.querySelector('[data-field="waterLevelNote"]'),
        initialLevelInput: root.querySelector('[data-field="initialLevelInput"]'),
        initialLevelSetBtn: root.querySelector('[data-field="initialLevelSetBtn"]'),
        cardSystemStatus: root.querySelector('[data-field="cardSystemStatus"]'),
        systemStatusDot: root.querySelector('[data-field="systemStatusDot"]'),
        systemStatus: root.querySelector('[data-field="systemStatus"]'),
        statusDescription: root.querySelector('[data-field="statusDescription"]'),
        predictionRange: root.querySelector('[data-field="predictionRange"]'),
        predictionTrend: root.querySelector('[data-field="predictionTrend"]'),
        predictionTrendIcon: root.querySelector('[data-field="predictionTrendIcon"]'),
        predictionTrendText: root.querySelector('[data-field="predictionTrendText"]'),
        predictionDelta: root.querySelector('[data-field="predictionDelta"]'),
        predictionTime: root.querySelector('[data-field="predictionTime"]'),
        chartRangeTabs: root.querySelector('[data-field="chartRangeTabs"]'),
        zoomResetBtn: root.querySelector('[data-field="zoomResetBtn"]'),
        zoomModeBtn: root.querySelector('[data-field="zoomModeBtn"]'),
        predictionResetBtn: root.querySelector('[data-field="predictionResetBtn"]'),
        predictionResetStatus: root.querySelector('[data-field="predictionResetStatus"]'),
        chartCanvasWrapper: root.querySelector('[data-field="chartCanvasWrapper"]'),
        clearHistoryBtn: root.querySelector('[data-field="clearHistoryBtn"]'),
        chartEmptyNote: root.querySelector('[data-field="chartEmptyNote"]'),
        waterChartCanvas: root.querySelector('[data-field="waterChart"]'),
        alertLevel1Input: root.querySelector('[data-field="alertLevel1Input"]'),
        alertLevel2Input: root.querySelector('[data-field="alertLevel2Input"]'),
        alertLevel3Input: root.querySelector('[data-field="alertLevel3Input"]'),
        alertLevel1SetBtn: root.querySelector('[data-field="alertLevel1SetBtn"]'),
        alertLevel2SetBtn: root.querySelector('[data-field="alertLevel2SetBtn"]'),
        alertLevel3SetBtn: root.querySelector('[data-field="alertLevel3SetBtn"]'),
        measureIntervalInput: root.querySelector('[data-field="measureIntervalInput"]'),
        measureIntervalSetBtn: root.querySelector('[data-field="measureIntervalSetBtn"]'),
        appliedIntervalNote: root.querySelector('[data-field="appliedIntervalNote"]'),
        configWarning: root.querySelector('[data-field="configWarning"]'),
        alarmControlGroup: root.querySelector('[data-field="alarmControlGroup"]'),
        callRefreshBtn: root.querySelector('[data-field="callRefreshBtn"]'),
        buzzerRecheckBtn: root.querySelector('[data-field="buzzerRecheckBtn"]'),
    };

    els.exportCsvBtn = root.querySelector('[data-field="exportCsvBtn"]');

    stationEls[stationId] = els;
    stationViewsContainer.appendChild(fragment);

    // Khởi tạo biểu đồ mức nước dâng cho trạm
    stationCharts[stationId] = new Chart(els.waterChartCanvas, {
        type: "line",
        data: {
            labels: [],
            datasets: [
                {
                    label: `Mức nước dâng (m) - ${meta.name}`,
                    data: [],
                    borderColor: meta.color,
                    backgroundColor: hexToRgba(meta.color, 0.15),
                    borderWidth: 3,
                    tension: 0.35,
                    fill: true,
                    pointRadius: chartPointRadius(4),
                    pointHitRadius: 8,
                },
            ],
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: true,
            scales: {
                // Trục X dùng kiểu linear theo timestamp (ms) để phản ánh đúng khoảng cách thời gian thực
                x: {
                    type: "linear",
                    ticks: {
                        callback: (value) => formatChartLabel(new Date(value), state.activeRange),
                    },
                },
                y: {
                    title: { display: true, text: "Mức nước dâng (m)" },
                    ticks: {
                        precision: 2,
                        callback: (value) => formatChartValue(value),
                    },
                },
            },
            plugins: {
                zoom: createChartZoomOptions(),
                tooltip: {
                    callbacks: {
                        title: (items) => (items[0] ? new Date(items[0].parsed.x).toLocaleString("vi-VN") : ""),
                        label: (context) => `${context.dataset.label}: ${formatChartValue(context.parsed.y)}`,
                    },
                },
            },
        },
    });

    // Sự kiện giao diện riêng cho trạm này
    els.chartRangeTabs.querySelectorAll(".range-tab").forEach((btn) => {
        btn.addEventListener("click", () => setActiveRange(btn.dataset.range));
    });

    els.zoomResetBtn.addEventListener("click", () => resetChartZoom(stationCharts[stationId]));
    bindSelectZoomToggle(() => stationCharts[stationId], els.zoomModeBtn, els.chartCanvasWrapper);
    els.clearHistoryBtn.addEventListener("click", () => clearChartHistory(stationId));

    els.predictionRange.addEventListener("change", () => renderPredictionForStation(stationId));

    els.initialLevelSetBtn.addEventListener("click", () => {
        if (!isAdminUser()) return;
        const val = parseVNNumber(els.initialLevelInput.value);
        if (!Number.isFinite(val) || val < 0) {
            els.initialLevelInput.setCustomValidity("Vui lòng nhập một số hợp lệ, không âm.");
            els.initialLevelInput.reportValidity();
            return;
        }
        // Kiểm tra ràng buộc khoảng cách ngưỡng mức 3 (d3 >= 0,40 m)
        const s0 = state.stations[stationId];
        const check = validateConfigValues(s0.measureIntervalSec, val, s0.alertLevels);
        if (!check.ok && (check.field === "d3" || check.field === "dmax")) {
            els.initialLevelInput.setCustomValidity(check.message);
            els.initialLevelInput.reportValidity();
            return;
        }
        els.initialLevelInput.setCustomValidity("");

        const { webSettings } = stationRefs(stationId);
        update(webSettings, { InitialLevel: val })
            .then(() => {
                const s = state.stations[stationId];
                s.initialLevel = val;
                recomputeHistoryRise(stationId);
                if (isStationConnected(stationId)) writeConfiguration(stationId);
                flashSaved(els.initialLevelSetBtn);
                renderStation(stationId);
                renderChartForStation(stationId);
                renderPredictionForStation(stationId);
                renderHomeIfActive();
            })
            .catch((error) => handleWriteError(`Lỗi khi lưu Mực nước tham chiếu (${stationId})`, error));
    });

    function handleSetAlertLevels(triggerBtn) {
        if (!isAdminUser()) return;
        const v1 = parseVNNumber(els.alertLevel1Input.value);
        const v2 = parseVNNumber(els.alertLevel2Input.value);
        const v3 = parseVNNumber(els.alertLevel3Input.value);
        const values = [v1, v2, v3];
        const inputs = [els.alertLevel1Input, els.alertLevel2Input, els.alertLevel3Input];

        const invalidIndex = values.findIndex((v) => !Number.isFinite(v) || v < 0);
        if (invalidIndex !== -1) {
            inputs[invalidIndex].setCustomValidity("Vui lòng nhập một số hợp lệ, không âm.");
            inputs[invalidIndex].reportValidity();
            return;
        }

        if (!(v1 < v2 && v2 < v3)) {
            els.alertLevel2Input.setCustomValidity("Các mức cảnh báo phải tăng dần: Mức 1 < Mức 2 < Mức 3.");
            els.alertLevel2Input.reportValidity();
            return;
        }

        // Kiểm tra ràng buộc khoảng cách ngưỡng mức 3 và mức 1
        const s0 = state.stations[stationId];
        const check = validateConfigValues(s0.measureIntervalSec, s0.initialLevel, { level1: v1, level2: v2, level3: v3 });
        if (!check.ok && check.field === "d3") {
            els.alertLevel3Input.setCustomValidity(check.message);
            els.alertLevel3Input.reportValidity();
            return;
        }
        if (!check.ok && check.field === "dmax") {
            els.alertLevel1Input.setCustomValidity(check.message);
            els.alertLevel1Input.reportValidity();
            return;
        }
        inputs.forEach((input) => input.setCustomValidity(""));

        const { webSettings } = stationRefs(stationId);
        update(webSettings, { AlertLevels: { level1: v1, level2: v2, level3: v3 } })
            .then(() => {
                const s = state.stations[stationId];
                s.alertLevels = { level1: v1, level2: v2, level3: v3 };
                if (isStationConnected(stationId)) writeConfiguration(stationId);
                if (triggerBtn) flashSaved(triggerBtn);
                renderStation(stationId);
                renderChartForStation(stationId);
                renderPredictionForStation(stationId);
                renderHomeIfActive();
            })
            .catch((error) => handleWriteError(`Lỗi khi lưu ngưỡng cảnh báo (${stationId})`, error));
    }

    els.alertLevel1SetBtn.addEventListener("click", () => handleSetAlertLevels(els.alertLevel1SetBtn));
    els.alertLevel2SetBtn.addEventListener("click", () => handleSetAlertLevels(els.alertLevel2SetBtn));
    els.alertLevel3SetBtn.addEventListener("click", () => handleSetAlertLevels(els.alertLevel3SetBtn));
    // Xóa thông báo lỗi cũ khi người dùng nhập lại
    [els.alertLevel1Input, els.alertLevel2Input, els.alertLevel3Input, els.initialLevelInput, els.measureIntervalInput].forEach(
        (input) => input.addEventListener("input", () => input.setCustomValidity(""))
    );

    // Lưu chu kỳ đo gốc (phút:giây) lên Firebase để ESP32 áp dụng
    els.measureIntervalSetBtn.addEventListener("click", () => {
        if (!isAdminUser()) return;
        const sec = parseMSS(els.measureIntervalInput.value);
        if (sec === null || sec < MIN_MEASURE_INTERVAL_SEC || sec > MAX_MEASURE_INTERVAL_SEC) {
            els.measureIntervalInput.setCustomValidity(
                `Nhập chu kỳ theo dạng phút:giây, ví dụ 5:00 hoặc 2:50 (từ ${formatMSS(MIN_MEASURE_INTERVAL_SEC)} đến ${formatMSS(MAX_MEASURE_INTERVAL_SEC)}).`
            );
            els.measureIntervalInput.reportValidity();
            return;
        }
        const s0 = state.stations[stationId];
        const check = validateConfigValues(sec, s0.initialLevel, s0.alertLevels);
        if (!check.ok) {
            els.measureIntervalInput.setCustomValidity(
                `Chưa gửi được cấu hình xuống ESP32 vì ngưỡng cảnh báo hiện tại chưa hợp lệ. ${check.message}`
            );
            els.measureIntervalInput.reportValidity();
            return;
        }
        els.measureIntervalInput.setCustomValidity("");

        writeConfiguration(stationId, sec)
            .then((ok) => {
                if (!ok) return;
                flashSaved(els.measureIntervalSetBtn);
                renderStation(stationId);
                renderChartForStation(stationId);
                renderHomeIfActive();
            })
            .catch((error) => handleWriteError(`Lỗi khi lưu chu kỳ đo (${stationId})`, error));
    });

    // Gửi lệnh làm mới cuộc gọi hoặc kiểm tra lại còi bằng cách tăng bộ đếm trên Firebase
    function sendStationCommand(button, field, confirmText) {
        if (!isAdminUser() || !isStationConnected(stationId)) return;
        if (confirmText && !window.confirm(confirmText)) return;
        const { configuration } = stationRefs(stationId);
        update(configuration, { [field]: increment(1) })
            .then(() => flashSent(button, stationId))
            .catch((error) => handleWriteError(`Lỗi khi gửi lệnh ${field} (${stationId})`, error));
    }
    els.callRefreshBtn.addEventListener("click", () =>
        sendStationCommand(
            els.callRefreshBtn,
            "CallRefreshSeq",
            "Làm mới cảnh báo cuộc gọi?\n\nNếu lần đo mới nhất của trạm vẫn đang vượt ngưỡng cảnh báo mức 3, ESP32 sẽ gửi lại 1 SMS và gọi điện ngay (sau tối đa ~30 giây)."
        )
    );
    els.buzzerRecheckBtn.addEventListener("click", () => sendStationCommand(els.buzzerRecheckBtn, "BuzzerRecheckSeq", null));

    // Đặt lại mốc thời gian bắt đầu tính dự đoán xu hướng (chỉ lưu trên trình duyệt)
    els.predictionResetBtn.addEventListener("click", () => {
        const s = state.stations[stationId];
        const latestTimestamp = s.history.reduce(
            (latest, point) => Math.max(latest, point.t.getTime()),
            serverNow()
        );
        s.predictionResetAt =
            s.predictionResetAt == null ? latestTimestamp : Math.max(s.predictionResetAt, latestTimestamp);
        renderPredictionReset(stationId);
        renderPredictionForStation(stationId);
    });

    els.exportCsvBtn.addEventListener("click", () => exportStationHistoryCsv(stationId));
}

function hexToRgba(hex, alpha) {
    const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    if (!m) return hex;
    const r = parseInt(m[1], 16);
    const g = parseInt(m[2], 16);
    const b = parseInt(m[3], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// ------------------------------------------------------------
// XUẤT DỮ LIỆU CSV (từ lịch sử đang nạp trong phiên trình duyệt)
// ------------------------------------------------------------
function csvEscape(value) {
    const s = String(value ?? "");
    if (/[",\n]/.test(s)) {
        return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
}

function downloadCsv(filename, rows) {
    const csvContent = rows.map((row) => row.map(csvEscape).join(",")).join("\r\n");
    // Thêm BOM để Excel trên Windows nhận đúng bảng mã UTF-8
    const blob = new Blob(["﻿" + csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function formatCsvTimestamp(date) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function exportStationHistoryCsv(stationId) {
    const s = state.stations[stationId];
    const meta = STATION_META[stationId];
    const rows = [["Trạm", "Thời gian đo", "Khoảng cách cảm biến (m)", "Mức nước dâng (m)"]];
    s.history.forEach((p) => {
        rows.push([meta.name, formatCsvTimestamp(p.t), p.distance, p.rise.toFixed(3)]);
    });
    if (rows.length === 1) {
        console.warn(`[${stationId}] Chưa có dữ liệu lịch sử để xuất CSV.`);
        return;
    }
    const stamp = formatCsvTimestamp(new Date()).replace(/[: ]/g, "-");
    downloadCsv(`${stationId}_${stamp}.csv`, rows);
}

function exportAllStationsHistoryCsv() {
    const rows = [["Trạm", "Thời gian đo", "Khoảng cách cảm biến (m)", "Mức nước dâng (m)"]];
    STATION_IDS.forEach((stationId) => {
        const s = state.stations[stationId];
        const meta = STATION_META[stationId];
        s.history.forEach((p) => {
            rows.push([meta.name, formatCsvTimestamp(p.t), p.distance, p.rise.toFixed(3)]);
        });
    });
    if (rows.length === 1) {
        console.warn("Chưa có dữ liệu lịch sử để xuất CSV.");
        return;
    }
    const stamp = formatCsvTimestamp(new Date()).replace(/[: ]/g, "-");
    downloadCsv(`tat-ca-tram_${stamp}.csv`, rows);
}

document.getElementById("exportCsvAllBtn").addEventListener("click", exportAllStationsHistoryCsv);

// Tạo giao diện cho từng trạm và gắn sự kiện điều hướng
STATION_IDS.forEach((stationId) => buildStationView(stationId));

document.querySelectorAll(".nav-item--station").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.viewId));
});
document.getElementById("navItem-home").addEventListener("click", () => switchView("home"));

// ------------------------------------------------------------
// BIỂU ĐỒ TRANG CHỦ (so sánh mức nước dâng cả 3 trạm)
// ------------------------------------------------------------
const homeChartCanvas = document.getElementById("homeWaterChart");
const homeChartEmptyNote = document.getElementById("homeChartEmptyNote");
const homeChartRangeTabs = document.querySelectorAll("#homeChartRangeTabs .range-tab");
const homeChartZoomResetBtn = document.getElementById("homeChartZoomResetBtn");
const homeChartZoomModeBtn = document.getElementById("homeChartZoomModeBtn");
const homeChartCanvasWrapper = document.getElementById("homeChartCanvasWrapper");
const homeChartClearHistoryBtn = document.getElementById("homeChartClearHistoryBtn");

homeChart = new Chart(homeChartCanvas, {
    type: "line",
    data: {
        labels: [],
        datasets: STATION_IDS.map((stationId) => ({
            label: STATION_META[stationId].name,
            data: [],
            borderColor: STATION_META[stationId].color,
            backgroundColor: hexToRgba(STATION_META[stationId].color, 0.12),
            borderWidth: 3,
            tension: 0.35,
            fill: false,
            pointRadius: chartPointRadius(3),
            pointHitRadius: 8,
            spanGaps: false,
        })),
    },
    options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: true,
        scales: {
            // Trục X dùng timestamp (ms) theo thời gian thực để đồng bộ vị trí giữa các trạm
            x: {
                type: "linear",
                ticks: {
                    callback: (value) => formatChartLabel(new Date(value), state.activeRange),
                },
            },
            y: {
                title: { display: true, text: "Mức nước dâng (m)" },
                ticks: {
                    precision: 2,
                    callback: (value) => formatChartValue(value),
                },
            },
        },
        plugins: {
            zoom: createChartZoomOptions(),
            tooltip: {
                callbacks: {
                    title: (items) => (items[0] ? new Date(items[0].parsed.x).toLocaleString("vi-VN") : ""),
                    label: (context) => `${context.dataset.label}: ${formatChartValue(context.parsed.y)}`,
                },
            },
        },
    },
});

homeChartZoomResetBtn.addEventListener("click", () => resetChartZoom(homeChart));
bindSelectZoomToggle(() => homeChart, homeChartZoomModeBtn, homeChartCanvasWrapper);
homeChartClearHistoryBtn.addEventListener("click", () => clearChartHistory());

homeChartRangeTabs.forEach((btn) => {
    btn.addEventListener("click", () => setActiveRange(btn.dataset.range));
});

// ------------------------------------------------------------
// ĐIỀU HƯỚNG NHIỀU TRANG
// ------------------------------------------------------------
function switchView(viewId) {
    if (viewId === state.currentViewId) return;
    state.currentViewId = viewId;

    document.querySelectorAll(".nav-item").forEach((btn) => {
        const active = btn.dataset.viewId === viewId;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
    });

    document.getElementById("view-home").hidden = viewId !== "home";
    STATION_IDS.forEach((stationId) => {
        stationEls[stationId].root.hidden = viewId !== stationId;
    });

    if (viewId === "home") {
        renderHome();
    } else {
        renderStation(viewId);
        renderChartForStation(viewId);
        renderPredictionForStation(viewId);
    }
    renderHeaderStatus(); // header giờ phản ánh đúng trang/trạm đang xem
}

// Cho phép bảng trạng thái ở Trang chủ điều hướng sang trang chi tiết trạm
window.__switchToStationView = (stationId) => switchView(stationId);

// ------------------------------------------------------------
// CẬP NHẬT LỊCH SỬ (rise) MỖI KHI MỰC NƯỚC THAM CHIẾU THAY ĐỔI
// ------------------------------------------------------------
// Lịch sử lưu cả distance thô lẫn rise đã tính sẵn để vẽ biểu đồ/ước
// tính tốc độ truyền lũ mà không cần tính lại mỗi lần render. Khi mực
// nước tham chiếu đổi, phải tính lại "rise" cho toàn bộ lịch sử đã có.
function recomputeHistoryRise(stationId) {
    const s = state.stations[stationId];
    s.history.forEach((point) => {
        point.rise = computeRise(point.distance, s.initialLevel);
    });
}

// ------------------------------------------------------------
// BIỂU ĐỒ THEO KHOẢNG THỜI GIAN (dùng chung cho trang chủ + từng trạm)
// ------------------------------------------------------------
function formatChartLabel(date, rangeKey) {
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");
    if (rangeKey === "7d") {
        const d = String(date.getDate()).padStart(2, "0");
        const mo = String(date.getMonth() + 1).padStart(2, "0");
        return `${d}/${mo} ${hh}:${mm}`;
    }
    return `${hh}:${mm}:${ss}`;
}

function roundChartValue(value) {
    if (!Number.isFinite(value)) return value;
    const rounded = Number(value.toFixed(2));
    return Object.is(rounded, -0) ? 0 : rounded;
}

function formatChartValue(value) {
    return formatVN(roundChartValue(Number(value)), 2);
}

function formatVN(value, digits = 2) {
    return Number(value).toFixed(digits).replace(".", ",");
}

function parseVNNumber(value) {
    const normalized = String(value).trim().replace(",", ".");
    return normalized === "" ? NaN : Number(normalized);
}

// ------------------------------------------------------------
// GIẢM MẪU BIỂU ĐỒ (giữ cực đại/cực tiểu từng đoạn để vẽ mượt)
// ------------------------------------------------------------
function downsampleSegment(seg, budget) {
    const n = seg.length;
    if (n <= budget) return seg;
    const buckets = Math.max(1, Math.floor((budget - 2) / 2));
    const out = [seg[0]];
    const inner = n - 2;
    for (let b = 0; b < buckets; b += 1) {
        const start = 1 + Math.floor((b * inner) / buckets);
        const end = 1 + Math.floor(((b + 1) * inner) / buckets); // không gồm end
        if (start >= end) continue;
        let minI = start;
        let maxI = start;
        for (let i = start + 1; i < end; i += 1) {
            if (seg[i].rise < seg[minI].rise) minI = i;
            if (seg[i].rise > seg[maxI].rise) maxI = i;
        }
        if (minI === maxI) out.push(seg[minI]);
        else if (minI < maxI) out.push(seg[minI], seg[maxI]);
        else out.push(seg[maxI], seg[minI]);
    }
    out.push(seg[n - 1]);
    return out;
}

// Chuyển danh sách {t, rise} sang dữ liệu Chart.js {x, y}, ngắt đường khi mất dữ liệu (> gapMs)
function toChartPoints(points, gapMs = MIN_CHART_GAP_MS, maxPoints = Infinity) {
    const sorted = [...points].sort((a, b) => a.t.getTime() - b.t.getTime());
    const segments = [];
    let current = [];
    sorted.forEach((point, index) => {
        if (index > 0 && point.t.getTime() - sorted[index - 1].t.getTime() > gapMs) {
            segments.push(current);
            current = [];
        }
        current.push(point);
    });
    if (current.length > 0) segments.push(current);

    const total = sorted.length;
    const chartPoints = [];
    segments.forEach((segment, segIndex) => {
        if (segIndex > 0) {
            const a = segments[segIndex - 1][segments[segIndex - 1].length - 1].t.getTime();
            const b = segment[0].t.getTime();
            chartPoints.push({ x: a + (b - a) / 2, y: null });
        }
        const budget = total <= maxPoints ? segment.length : Math.max(4, Math.floor((maxPoints * segment.length) / total));
        downsampleSegment(segment, budget).forEach((point) => {
            chartPoints.push({ x: point.t.getTime(), y: roundChartValue(point.rise) });
        });
    });
    return chartPoints;
}

// Chấm điểm chỉ vẽ khi ít điểm (nhiều điểm thì chấm dày đặc, chỉ vẽ đường).
function chartPointRadius(radius) {
    return (context) => (context.chart.data.datasets[context.datasetIndex].data.length > 150 ? 0 : radius);
}

// Chỉ số đầu tiên có thời điểm >= ms (points đã sắp xếp theo thời gian).
function lowerBoundByTime(points, ms) {
    let lo = 0;
    let hi = points.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (points[mid].t.getTime() < ms) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

// Dữ liệu NGUỒN (đầy đủ, theo thời gian) của từng dataset: chart.$series[i] = { points, gapMs }.
function setChartSeries(chart, datasetIndex, points, gapMs) {
    chart.$series = chart.$series || [];
    chart.$series[datasetIndex] = {
        points: [...points].sort((a, b) => a.t.getTime() - b.t.getTime()),
        gapMs,
    };
}

// Cập nhật chart.data từ dữ liệu nguồn: nếu biểu đồ đang được phóng to thì chỉ lấy vùng đang xem
// (cộng thêm lề 5% và 1 điểm sát mỗi bên để đường nối kéo tới mép) rồi giảm mẫu.
function applyChartSeries(chart) {
    const xOpts = chart.options.scales.x;
    const zoomed = Number.isFinite(xOpts.min) && Number.isFinite(xOpts.max);
    (chart.$series || []).forEach((series, index) => {
        if (!series) return;
        let pts = series.points;
        if (zoomed) {
            const pad = (xOpts.max - xOpts.min) * 0.05;
            const lo = Math.max(0, lowerBoundByTime(pts, xOpts.min - pad) - 1);
            const hi = Math.min(pts.length, lowerBoundByTime(pts, xOpts.max + pad) + 1);
            pts = pts.slice(lo, hi);
        }
        chart.data.datasets[index].data = toChartPoints(pts, series.gapMs, CHART_MAX_POINTS);
    });
}

function refreshChartDetail(chart) {
    applyChartSeries(chart);
    chart.update("none");
}

function resetChartZoom(chart) {
    chart.resetZoom();
    refreshChartDetail(chart);
}

// Lấy các điểm đang hiển thị trên biểu đồ của trạm (lọc theo khoảng thời gian và mốc ẩn lịch sử)
function getVisibleChartPoints(stationId) {
    const rangeMs = RANGE_MS[state.activeRange] ?? RANGE_MS["6h"];
    const now = Date.now();
    return getChartHistory(stationId, "stations").filter((p) => {
        const age = now - p.t.getTime();
        return age >= -FUTURE_TOLERANCE_MS && age <= rangeMs;
    });
}

function renderChartForStation(stationId) {
    if (state.currentViewId !== stationId) return;
    const els = stationEls[stationId];
    const s = state.stations[stationId];
    const points = getVisibleChartPoints(stationId);

    const chart = stationCharts[stationId];
    setChartSeries(chart, 0, points, chartGapMsFor(s.measureIntervalSec));
    applyChartSeries(chart);
    chart.update();

    els.chartEmptyNote.textContent = isStationConnected(stationId)
        ? "Chưa đủ dữ liệu lịch sử cho khoảng thời gian này."
        : `${STATION_META[stationId].name} chưa được kết nối - chưa có dữ liệu lịch sử.`;
    els.chartEmptyNote.hidden = points.length > 0;
}

function renderHomeChart() {
    const rangeMs = RANGE_MS[state.activeRange] ?? RANGE_MS["6h"];
    const now = Date.now();

    let hasAnyPoint = false;
    STATION_IDS.forEach((stationId, idx) => {
        const s = state.stations[stationId];
        const points = getChartHistory(stationId, "home")
            .filter((p) => {
                const age = now - p.t.getTime();
                return age >= -FUTURE_TOLERANCE_MS && age <= rangeMs;
            });
        if (points.length > 0) hasAnyPoint = true;
        setChartSeries(homeChart, idx, points, chartGapMsFor(s.measureIntervalSec));
    });
    applyChartSeries(homeChart);
    homeChart.update();

    homeChartEmptyNote.hidden = hasAnyPoint;
}

function setActiveRange(key) {
    state.activeRange = key;

    document.querySelectorAll(".chart-range-tabs .range-tab, #homeChartRangeTabs .range-tab").forEach((btn) => {
        const active = btn.dataset.range === key;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
    });

    if (state.currentViewId === "home") {
        renderHomeChart();
    } else {
        renderChartForStation(state.currentViewId);
        // Đổi khoảng thời gian -> dữ liệu trên biểu đồ đổi -> tính lại dự đoán
        renderPredictionForStation(state.currentViewId);
    }
}

// ------------------------------------------------------------
// DỰ ĐOÁN XU HƯỚNG MỰC NƯỚC
// ------------------------------------------------------------
// Lấy tối đa PREDICTION_MAX_POINTS điểm trong horizonMin phút cuối tính từ điểm mới nhất
function predictionWindowPoints(points, horizonMin) {
    if (points.length === 0) return [];
    const newest = points[points.length - 1].t.getTime();
    const from = newest - horizonMin * 60000;
    return points.filter((p) => p.t.getTime() >= from).slice(-PREDICTION_MAX_POINTS);
}

function renderPredictionForStation(stationId) {
    if (state.currentViewId !== stationId) return;
    const els = stationEls[stationId];
    const s = state.stations[stationId];
    const horizonMin = Number(els.predictionRange.value) || 30;
    const horizonLabel = HORIZON_LABEL[horizonMin] || `${horizonMin} phút`;

    // Dùng các điểm đang hiển thị trên biểu đồ (sau mốc "Làm lại dự đoán" nếu có)
    const resetAt = s.predictionResetAt;
    const candidates = getVisibleChartPoints(stationId).filter((p) => resetAt == null || p.t.getTime() > resetAt);
    const windowPoints = predictionWindowPoints(candidates, horizonMin);
    const slope = isStationConnected(stationId) && !s.outOfRange ? theilSenSlopePerMinute(windowPoints) : null;

    els.predictionTrend.classList.remove("is-up", "is-down", "is-flat");

    if (slope == null) {
        els.predictionTrend.classList.add("is-flat");
        els.predictionTrend.style.color = "";
        els.predictionTrendIcon.textContent = "--";
        els.predictionTrendText.textContent = !isStationConnected(stationId)
            ? "Chưa có dữ liệu để dự đoán"
            : s.outOfRange
                ? OUT_OF_RANGE_TEXT
                : `Chưa đủ dữ liệu để dự đoán (cần ≥ ${PREDICTION_MIN_POINTS} lần đo trong ${horizonLabel} gần nhất)`;
        els.predictionDelta.textContent = "--";
        els.predictionTime.textContent = isStationConnected(stationId) ? horizonLabel : "--";
        return;
    }

    const predictedRiseChange = slope * horizonMin;
    const dir = Math.abs(predictedRiseChange) < PREDICTION_STABLE_M ? "flat" : predictedRiseChange > 0 ? "up" : "down";

    els.predictionTrend.classList.add(`is-${dir}`);
    els.predictionTrendIcon.textContent = dir === "flat" ? "→" : dir === "up" ? "↑" : "↓";
    els.predictionTrendText.textContent =
        dir === "flat" ? "Mực nước dự kiến ổn định" : dir === "up" ? "Dự kiến mực nước dâng" : "Dự kiến mực nước rút";
    els.predictionDelta.textContent = `${predictedRiseChange >= 0 ? "+" : ""}${formatVN(predictedRiseChange)} m`;
    els.predictionTime.textContent = horizonLabel;
}

// ------------------------------------------------------------
// HIỂN THỊ THÔNG TIN & ĐIỀU KHIỂN CỦA TỪNG TRẠM
// ------------------------------------------------------------
function renderMeasureIntervalControls(stationId) {
    const els = stationEls[stationId];
    const s = state.stations[stationId];
    const connected = isStationConnected(stationId);
    const canEdit = isAdminUser();

    if (document.activeElement !== els.measureIntervalInput) {
        els.measureIntervalInput.value = formatMSS(s.measureIntervalSec);
    }
    els.measureIntervalInput.disabled = !canEdit || !connected;
    els.measureIntervalSetBtn.hidden = !canEdit;
    els.measureIntervalSetBtn.disabled = !canEdit || !connected;

    let note = `Chu kỳ gốc: ${formatMSS(s.measureIntervalSec)}`;
    if (!connected) {
        note += " · Trạm chưa kết nối.";
    } else if (!Number.isFinite(s.deviceIntervalSec)) {
        note += " · Chu kỳ đang áp dụng: chưa có dữ liệu từ ESP32.";
    } else {
        note += ` · Chu kỳ đang áp dụng: ${formatMSS(s.deviceIntervalSec)}`;
        if (s.deviceIntervalSec < s.measureIntervalSec) note += " (đang rút ngắn theo mực nước)";
        else if (s.deviceIntervalSec > s.measureIntervalSec) note += " (chu kỳ mới sẽ áp dụng từ lần đo kế tiếp)";
    }
    els.appliedIntervalNote.textContent = note;

    const check = validateStationConfig(s);
    els.configWarning.hidden = check.ok;
    els.configWarning.textContent = check.ok
        ? ""
        : connected
            ? `⚠ Cấu hình hiện tại chưa hợp lệ nên KHÔNG được gửi xuống ESP32 (ESP32 giữ cấu hình hợp lệ gần nhất). ${check.message}`
            : `⚠ ${check.message}`;

    if (els.alarmControlGroup) els.alarmControlGroup.hidden = !canEdit;
    els.callRefreshBtn.disabled = !canEdit || !connected;
    els.buzzerRecheckBtn.disabled = !canEdit || !connected;
}

function renderPredictionReset(stationId) {
    const els = stationEls[stationId];
    const s = state.stations[stationId];
    const connected = isStationConnected(stationId);

    els.predictionResetBtn.disabled = !connected;
    els.predictionResetBtn.title = connected
        ? "Bỏ các điểm đo hiện có khỏi phần dự đoán xu hướng; dự đoán tính lại từ lần đo kế tiếp. Biểu đồ không thay đổi."
        : "Trạm chưa kết nối";

    const status = els.predictionResetStatus;
    if (!connected || s.predictionResetAt == null) {
        status.hidden = true;
        status.textContent = "";
        return;
    }
    status.hidden = false;
    status.textContent =
        `Dự đoán chỉ dùng các lần đo sau ${formatClockDateTime(new Date(s.predictionResetAt))}.`;
}

function renderStation(stationId) {
    const els = stationEls[stationId];
    const s = state.stations[stationId];
    const meta = STATION_META[stationId];
    const connected = isStationConnected(stationId);
    const canEdit = isAdminUser();

    if (!connected) {
        els.waterLevel.textContent = "--";
        els.waterLevel.classList.remove("is-text");
        els.waterLevelUnit.style.display = "none";
        els.waterLevelDelta.hidden = true;
        els.waterLevelNote.hidden = true;

        setSeverityClasses(els.cardSystemStatus, "unknown");
        setSeverityClasses(els.systemStatusDot, "unknown");
        setSeverityClasses(els.systemStatus, "unknown");
        els.systemStatus.textContent = SEVERITY_LABEL.unknown;
        els.statusDescription.textContent = SEVERITY_DESC.notConnected;

        if (document.activeElement !== els.initialLevelInput) {
            els.initialLevelInput.value = formatVN(s.initialLevel);
        }
        els.initialLevelInput.placeholder = "";
        els.initialLevelInput.disabled = !canEdit;
        els.initialLevelSetBtn.hidden = !canEdit;
        els.initialLevelSetBtn.disabled = !canEdit;

        [1, 2, 3].forEach((n) => {
            const input = els[`alertLevel${n}Input`];
            if (document.activeElement !== input) {
                input.value = formatVN(s.alertLevels[`level${n}`]);
            }
            input.placeholder = "";
            input.disabled = !canEdit;
            const setBtn = els[`alertLevel${n}SetBtn`];
            setBtn.hidden = !canEdit;
            setBtn.disabled = !canEdit;
        });

        els.predictionRange.disabled = true;
        renderMeasureIntervalControls(stationId);
        renderPredictionReset(stationId);
        els.chartRangeTabs.querySelectorAll(".range-tab").forEach((b) => (b.disabled = false));

        els.connectionStatus.textContent = "Chưa kết nối";
        els.connectionStatus.classList.add("is-offline");

        if (els.root.hidden === false) {
            document.getElementById("lastUpdate").textContent = document.getElementById("lastUpdate").textContent;
        }
        return;
    }

    // --- Card 1: mực nước hiện tại ---
    const oorKind = s.outOfRange ? classifyOutOfRange(s) : null;
    els.waterLevelNote.hidden = true;
    els.waterLevelNote.textContent = "";
    if (s.distance === null) {
        els.waterLevel.textContent = "Đang tải...";
        els.waterLevel.classList.add("is-text");
        els.waterLevelUnit.style.display = "none";
        els.waterLevelDelta.hidden = true;
    } else if (s.outOfRange) {
        els.waterLevel.textContent = OUT_OF_RANGE_TEXT;
        els.waterLevel.classList.add("is-text");
        els.waterLevelUnit.style.display = "none";
        els.waterLevelDelta.hidden = true;
        els.waterLevelNote.textContent = OUT_OF_RANGE_NOTE[oorKind];
        els.waterLevelNote.style.color = SEVERITY_COLOR[stationSeverity(s, stationId)] || "";
        els.waterLevelNote.hidden = false;
    } else {
        els.waterLevel.classList.remove("is-text");
        els.waterLevel.textContent = formatVN(s.distance);
        els.waterLevelUnit.style.display = "";
        els.waterLevelDelta.hidden = false;

        const rise = computeRise(s.distance, s.initialLevel);
        els.waterLevelDeltaValue.textContent = `${rise >= 0 ? "+" : ""}${formatVN(rise)} m`;
        els.waterLevelDeltaIcon.textContent = Math.abs(rise) < 0.005 ? "→" : rise > 0 ? "↑" : "↓";

        const sev = computeSeverity(rise, s.alertLevels);
        els.waterLevelDelta.style.color = SEVERITY_COLOR[sev] || "";
    }

    // --- Card 3: tình trạng hệ thống ---
    const severity = stationSeverity(s, stationId);
    setSeverityClasses(els.cardSystemStatus, severity);
    setSeverityClasses(els.systemStatusDot, severity);
    setSeverityClasses(els.systemStatus, severity);
    els.systemStatus.textContent = SEVERITY_LABEL[severity];
    els.statusDescription.textContent = s.outOfRange
        ? SEVERITY_DESC[OUT_OF_RANGE_DESC_KEY[oorKind]]
        : SEVERITY_DESC[severity];

    // --- Card 2: mực nước tham chiếu ---
    if (document.activeElement !== els.initialLevelInput) {
        els.initialLevelInput.value = formatVN(s.initialLevel);
    }
    els.initialLevelInput.disabled = !canEdit;
    els.initialLevelInput.placeholder = "";
    els.initialLevelSetBtn.hidden = !canEdit;
    els.initialLevelSetBtn.disabled = !canEdit;

    // --- F: 3 mức cảnh báo ---
    [1, 2, 3].forEach((n) => {
        const input = els[`alertLevel${n}Input`];
        if (document.activeElement !== input) {
            input.value = formatVN(s.alertLevels[`level${n}`]);
        }
        input.disabled = !canEdit;
        input.placeholder = "";
        const setBtn = els[`alertLevel${n}SetBtn`];
        setBtn.hidden = !canEdit;
        setBtn.disabled = !canEdit;
    });

    els.predictionRange.disabled = false;
    renderMeasureIntervalControls(stationId);
    renderPredictionReset(stationId);
    els.chartRangeTabs.querySelectorAll(".range-tab").forEach((b) => (b.disabled = false));

    // --- Tóm tắt trạm (mục C) ---
    const fresh = isStationFresh(s);
    els.connectionStatus.textContent = fresh ? "Đang online" : "Mất kết nối";
    els.connectionStatus.classList.toggle("is-offline", !fresh);

    if (state.currentViewId === stationId) {
        document.getElementById("lastUpdate").textContent = formatVNDateTime(s.lastUpdateRaw);
    }
}

// ------------------------------------------------------------
// TRẠNG THÁI HỆ THỐNG TRÊN HEADER
// ------------------------------------------------------------
function renderHeaderStatus() {
    let healthy;
    let text;
    if (!state.firebaseConnected) {
        healthy = false;
        text = "Mất kết nối tới máy chủ Firebase";
    } else if (state.currentViewId !== "home") {
        const id = state.currentViewId;
        if (!isStationConnected(id)) {
            healthy = true;
            text = "Hệ thống hoạt động tốt";
        } else {
            healthy = isStationFresh(state.stations[id]);
            text = healthy ? "Thiết bị đang hoạt động" : `${STATION_META[id].name} mất kết nối / dữ liệu cũ`;
        }
    } else {
        const staleNames = STATION_IDS.filter((id) => isStationConnected(id) && !isStationFresh(state.stations[id])).map(
            (id) => STATION_META[id].name
        );
        healthy = staleNames.length === 0;
        text = healthy ? "Hệ thống hoạt động tốt" : `Mất kết nối: ${staleNames.join(", ")}`;
    }
    const systemHealthDot = document.getElementById("systemHealthDot");
    const systemHealthText = document.getElementById("systemHealthText");
    systemHealthDot.classList.toggle("is-online", healthy);
    systemHealthDot.classList.toggle("is-danger", !healthy);
    systemHealthText.textContent = text;

    // Cập nhật thời gian cập nhật lần cuối ở header
    if (state.currentViewId === "home") {
        let latest = null;
        STATION_IDS.forEach((id) => {
            const s = state.stations[id];
            const age = stationDataAgeMs(s);
            if (isStationConnected(id) && Number.isFinite(age) && (!latest || age < latest.age)) {
                latest = { age, raw: s.lastUpdateRaw };
            }
        });
        document.getElementById("lastUpdate").textContent = latest ? formatVNDateTime(latest.raw) : "--:--:-- --/--/----";
    }
}

function renderHomeIfActive() {
    updateFlowSpeedLog();
    if (state.currentViewId === "home") renderHome();
}

// ============================================================
// TRANG CHỦ - TỔNG QUAN TOÀN HỆ THỐNG
// ============================================================
function renderHome() {
    renderOverviewCards();
    renderHomeChart();
    renderStationStatusTable();
    renderRecentAlerts();
    renderFlowSpeedPanel();
}

function renderOverviewCards() {
    const total = STATION_IDS.length;
    let online = 0;
    let offline = 0;
    let alerting = 0;

    STATION_IDS.forEach((id) => {
        const s = state.stations[id];
        if (!isStationConnected(id)) {
            offline += 1;
            return;
        }
        if (isStationFresh(s)) {
            online += 1;
        } else {
            offline += 1;
        }
        const severity = stationSeverity(s, id);
        if (severity === "warning" || severity === "danger" || severity === "critical") {
            alerting += 1;
        }
    });

    document.getElementById("totalStationsValue").textContent = String(total);
    document.getElementById("onlineStationsValue").textContent = String(online);
    document.getElementById("offlineStationsValue").textContent = String(offline);
    document.getElementById("alertStationsValue").textContent = String(alerting);
}

function renderStationStatusTable() {
    const tbody = document.getElementById("stationStatusTableBody");
    tbody.innerHTML = "";

    STATION_IDS.forEach((id) => {
        const s = state.stations[id];
        const meta = STATION_META[id];
        const connected = isStationConnected(id);
        const fresh = connected && isStationFresh(s);
        const severity = stationSeverity(s, id);

        const rise = connected && s.distance !== null && !s.outOfRange ? computeRise(s.distance, s.initialLevel) : null;
        const currentLevelText = !connected || s.distance === null
            ? "--"
            : s.outOfRange
                ? OUT_OF_RANGE_TEXT + OUT_OF_RANGE_SHORT[classifyOutOfRange(s)]
                : `${formatVN(s.distance)} m`;
        const riseText = rise === null ? "--" : `${rise >= 0 ? "+" : ""}${formatVN(rise)} m`;

        const tr = document.createElement("tr");
        tr.innerHTML = `
            <td>
                <span class="station-status-name">
                    <span class="status-dot is-${connected && fresh ? "online" : "unknown"}" aria-hidden="true"></span>
                    ${meta.name}
                </span>
            </td>
            <td>${currentLevelText}</td>
            <td>${riseText}</td>
            <td><span class="status-pill is-${severity}">${SEVERITY_LABEL[severity]}</span></td>
            <td>
                <span class="status-dot is-${connected ? (fresh ? "online" : "danger") : "unknown"}" aria-hidden="true"></span>
                ${connected ? (fresh ? "Online" : "Mất kết nối") : "Offline"}
            </td>
            <td>${connected ? formatVNDateTime(s.lastUpdateRaw) : "--:--:-- --/--/----"}</td>
            <td><button type="button" class="btn-view-detail">Xem chi tiết</button></td>
        `;
        tr.querySelector(".btn-view-detail").addEventListener("click", () => switchView(id));
        tbody.appendChild(tr);
    });
}

// Tạo danh sách cảnh báo gần đây từ lịch sử biến động mực nước của các trạm
function computeRecentAlerts(limit = 8) {
    const events = [];

    STATION_IDS.forEach((id) => {
        if (!isStationConnected(id)) return;
        const s = state.stations[id];
        let prevSeverity = null;
        s.history.forEach((point) => {
            const sev = computeSeverity(point.rise, s.alertLevels);
            if (prevSeverity !== null && sev !== prevSeverity) {
                events.push({
                    stationId: id,
                    stationName: STATION_META[id].name,
                    t: point.t,
                    severity: sev,
                    rise: point.rise,
                });
            }
            prevSeverity = sev;
        });

        // Nếu cảm biến đang ngoài tầm đo do nước dâng vào vùng mù, thêm sự kiện mức 3
        if (s.outOfRange && classifyOutOfRange(s) === "near") {
            const t = parseVNDateTimeToDate(s.lastUpdateRaw);
            if (t && isPlausibleMeasurementTime(t)) {
                events.push({ stationId: id, stationName: STATION_META[id].name, t, severity: "critical", rise: null, blindZone: true });
            }
        }
    });

    events.sort((a, b) => b.t.getTime() - a.t.getTime());
    return events.slice(0, limit);
}

const ALERT_EVENT_TEXT = {
    normal: "Mực nước trở lại mức bình thường",
    warning: "Mực nước vượt ngưỡng cảnh báo mức 1",
    danger: "Mực nước vượt ngưỡng cảnh báo mức 2",
    critical: "Mực nước vượt ngưỡng cảnh báo mức 3 (SOS)",
};

const ALERT_EVENT_ICON = {
    normal: "✅",
    warning: "⚠️",
    danger: "🔴",
    critical: "🆘",
};

function renderRecentAlerts() {
    const list = document.getElementById("recentAlertsList");
    const events = computeRecentAlerts();

    list.innerHTML = "";

    if (events.length === 0) {
        const li = document.createElement("li");
        li.className = "recent-alerts-empty";
        li.textContent = "Chưa có cảnh báo nào được ghi nhận.";
        list.appendChild(li);
        return;
    }

    events.forEach((evt) => {
        const li = document.createElement("li");
        li.className = `recent-alert-item is-${evt.severity}`;
        li.innerHTML = `
            <div class="recent-alert-main">
                <span class="recent-alert-icon" aria-hidden="true">${ALERT_EVENT_ICON[evt.severity]}</span>
                <div>
                    <span class="recent-alert-time">${formatVNDateTime(
                        `${evt.t.getFullYear()}-${String(evt.t.getMonth() + 1).padStart(2, "0")}-${String(
                            evt.t.getDate()
                        ).padStart(2, "0")} ${String(evt.t.getHours()).padStart(2, "0")}:${String(
                            evt.t.getMinutes()
                        ).padStart(2, "0")}:${String(evt.t.getSeconds()).padStart(2, "0")}`
                    )} · ${evt.stationName}</span>
                    <span class="recent-alert-text">${
                        evt.blindZone ? "Mực nước dâng vào vùng mù cảm biến - cảnh báo mức 3 (SOS)" : ALERT_EVENT_TEXT[evt.severity]
                    }</span>
                    <span class="recent-alert-desc">${
                        evt.blindZone ? "Kết quả đo ngoài tầm đo, xác định theo xu hướng dâng của các lần đo trước" : "Mức nước dâng tại thời điểm ghi nhận"
                    }</span>
                </div>
            </div>
            <span class="recent-alert-value">${
                evt.blindZone ? OUT_OF_RANGE_TEXT : `${evt.rise >= 0 ? "+" : ""}${formatVN(evt.rise)} m`
            }</span>
        `;
        list.appendChild(li);
    });
}

// ------------------------------------------------------------
// ƯỚC TÍNH TỐC ĐỘ TRUYỀN LŨ GIỮA CÁC TRẠM (v = L / Δt)
// ------------------------------------------------------------
// Phát hiện đỉnh lũ (biến thiên >= PEAK_MIN_PROMINENCE_M) và ghép đỉnh trạm nguồn
// với đỉnh đầu tiên tương ứng ở trạm sau trong vòng FLOW_MAX_TRAVEL_MS.
const PEAK_MIN_PROMINENCE_M = 0.10;
const FLOW_MAX_TRAVEL_MS = 6 * 3600 * 1000;

// Chênh lệch theo mm (làm tròn) để tránh sai số dấu phẩy động
function riseDiffMm(a, b) {
    return Math.round((a - b) * 1000);
}

function sortedValidHistory(history) {
    return [...history]
        .filter((p) => p.t instanceof Date && !isNaN(p.t.getTime()) && Number.isFinite(p.rise))
        .sort((a, b) => a.t.getTime() - b.t.getTime());
}

// Đỉnh lũ của từng đợt (points đã sắp xếp theo thời gian).
function detectFloodPeaks(points) {
    const peaks = [];
    if (points.length < 3) return peaks;
    const minMm = Math.round(PEAK_MIN_PROMINENCE_M * 1000);
    let seekingPeak = false; // false: đang theo dõi đáy, chờ h dâng đủ; true: đang theo dõi đỉnh
    let low = points[0];
    let high = points[0];
    points.forEach((p) => {
        if (!seekingPeak) {
            if (p.rise < low.rise) low = p;
            if (riseDiffMm(p.rise, low.rise) >= minMm) {
                seekingPeak = true;
                high = p;
            }
        } else {
            if (p.rise > high.rise) high = p; // bằng nhau: giữ thời điểm đạt đỉnh sớm nhất
            if (riseDiffMm(high.rise, p.rise) >= minMm) {
                peaks.push({ t: high.t, rise: high.rise, distance: high.distance });
                seekingPeak = false;
                low = p;
            }
        }
    });
    return peaks;
}

// Ghép mỗi đỉnh trạm nguồn với đỉnh đầu tiên của trạm sau xảy ra sau nó.
// status: "ok" | "pending" (chưa có đỉnh trạm sau, còn trong 6 giờ) | "expired" (quá 6 giờ)
function matchFloodPeakEvents(fromPeaks, toPeaks) {
    let j = 0;
    return fromPeaks.map((src) => {
        const srcMs = src.t.getTime();
        while (j < toPeaks.length && toPeaks[j].t.getTime() <= srcMs) j += 1; // đỉnh trạm sau phải xảy ra SAU đỉnh nguồn
        if (j < toPeaks.length) {
            const dst = toPeaks[j];
            const travelMs = dst.t.getTime() - srcMs;
            if (travelMs > FLOW_MAX_TRAVEL_MS) return { peak: src, status: "expired" }; // đỉnh trạm sau gần nhất đã quá 6 giờ
            j += 1;
            return {
                peak: src,
                status: "ok",
                match: { fromTime: srcMs, toTime: dst.t.getTime(), travelMs, fromDistance: src.distance, toDistance: dst.distance },
            };
        }
        return { peak: src, status: Date.now() - srcMs > FLOW_MAX_TRAVEL_MS ? "expired" : "pending" };
    });
}

// Phân tích 1 cặp trạm: mỗi đỉnh trạm nguồn là một "đợt lũ" kèm trạng thái.
function analyzeFlowPair(pairKey) {
    const pair = FLOW_PAIRS[pairKey];
    const fromConnected = isStationConnected(pair.from);
    const toConnected = isStationConnected(pair.to);
    const fromPts = fromConnected ? sortedValidHistory(state.stations[pair.from].history) : [];
    const toPts = toConnected ? sortedValidHistory(state.stations[pair.to].history) : [];
    const fromPeaks = detectFloodPeaks(fromPts);
    const events = toConnected
        ? matchFloodPeakEvents(fromPeaks, detectFloodPeaks(toPts))
        : fromPeaks.map((peak) => ({ peak, status: "pending" }));
    return { fromConnected, toConnected, events };
}

function flowSpeedKmh(travelMs, distanceKm) {
    const hours = travelMs / 3600000;
    return hours > 0 && Number.isFinite(distanceKm) ? distanceKm / hours : null;
}

function formatFlowSpeed(travelMs, distanceKm) {
    const v = flowSpeedKmh(travelMs, distanceKm);
    return v != null && Number.isFinite(v) ? `${formatVN(v)} km/h` : "--";
}

function formatSignedRise(rise) {
    return Number.isFinite(rise) ? `${rise >= 0 ? "+" : ""}${formatVN(rise)} m` : "--";
}

function formatDateOnly(date) {
    const d = String(date.getDate()).padStart(2, "0");
    const mo = String(date.getMonth() + 1).padStart(2, "0");
    return `${d}/${mo}/${date.getFullYear()}`;
}

function formatDurationMinutes(ms) {
    const totalMinutes = Math.round(ms / 60000);
    if (totalMinutes < 60) return `${totalMinutes} phút`;
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return m === 0 ? `${h} giờ` : `${h} giờ ${m} phút`;
}

function getPairDistanceKm(pairKey) {
    const pair = FLOW_PAIRS[pairKey];
    if (pair.distanceKey) return state.distances[pair.distanceKey];
    // "1-3" = tổng khoảng cách "1-2" + "2-3" (lũ truyền tuần tự qua Trạm 2)
    return state.distances["1-2"] + state.distances["2-3"];
}

// Tính mức nước dâng tại thời điểm hiện tại dựa trên d_ref mới nhất
function riseNow(stationId, distance) {
    return Number.isFinite(distance) ? computeRise(distance, state.stations[stationId].initialLevel) : NaN;
}

// Cập nhật nhật ký tốc độ truyền lũ lên Firebase cho các đợt lũ đã khớp đỉnh
function updateFlowSpeedLog() {
    if (!state.flowLogLoaded || !isAdminUser()) return;
    Object.keys(FLOW_PAIRS).forEach((pairKey) => {
        analyzeFlowPair(pairKey).events.forEach((ev) => {
            if (ev.status !== "ok") return;
            const key = String(ev.match.fromTime);
            const existing = state.flowLog[pairKey][key];
            if (existing && (existing.deleted || existing.toTime === ev.match.toTime)) return;
            const pendingKey = `${pairKey}/${key}/${ev.match.toTime}`;
            if (state.flowLogPending[pendingKey]) return;
            saveFlowSpeedResult(pairKey, key, ev.match, pendingKey);
        });
    });
}

function saveFlowSpeedResult(pairKey, key, match, pendingKey) {
    const candidate = {
        fromTime: match.fromTime,
        toTime: match.toTime,
        travelMs: match.travelMs,
        fromDistance: Number(match.fromDistance.toFixed(3)),
        toDistance: Number(match.toDistance.toFixed(3)),
        distanceKm: Number(getPairDistanceKm(pairKey).toFixed(3)), // khoảng cách lúc ghi nhận (tham khảo)
        recordedAt: Date.now(),
        deleted: false,
    };
    state.flowLogPending[pendingKey] = true;
    runTransaction(ref(database, `WebSettings/FlowSpeedPeakLog/${pairKey}/${key}`), (stored) => {
        if (stored && (stored.deleted || Number(stored.toTime) === candidate.toTime)) return undefined; // đã xóa / không đổi -> huỷ
        return candidate;
    })
        .then((result) => {
            if (result.committed) console.log(`[Tốc độ truyền lũ ${pairKey}] Lưu kết quả đợt lũ ${key}:`, candidate);
        })
        .catch((error) => console.error(`Lỗi khi lưu kết quả tốc độ truyền lũ (${pairKey}):`, error))
        .finally(() => {
            delete state.flowLogPending[pendingKey];
        });
}

function parseFlowLog(raw) {
    const out = {};
    Object.entries(raw || {}).forEach(([key, r]) => {
        if (!r) return;
        const fromTime = Number(r.fromTime);
        const toTime = Number(r.toTime);
        const travelMs = Number(r.travelMs);
        if (![fromTime, toTime, travelMs].every(Number.isFinite) || travelMs <= 0 || toTime <= fromTime) return;
        out[key] = {
            key,
            fromTime,
            toTime,
            travelMs,
            fromDistance: Number(r.fromDistance),
            toDistance: Number(r.toDistance),
            recordedAt: Number(r.recordedAt) || null,
            deleted: r.deleted === true,
        };
    });
    return out;
}

function activeFlowResults(pairKey) {
    return Object.values(state.flowLog[pairKey]).filter((r) => !r.deleted);
}

function fastestFlowResult(pairKey) {
    return activeFlowResults(pairKey).reduce((best, r) => (!best || r.travelMs < best.travelMs ? r : best), null);
}

// Xóa (đánh dấu ẩn) kết quả tốc độ truyền lũ nhanh nhất hiện tại
function deleteFastestFlowResult(pairKey) {
    if (!isAdminUser()) return;
    const r = fastestFlowResult(pairKey);
    if (!r) return;
    const pair = FLOW_PAIRS[pairKey];
    const ok = window.confirm(
        `Xóa kết quả ${formatFlowSpeed(r.travelMs, getPairDistanceKm(pairKey))} ` +
            `(${STATION_META[pair.from].name} → ${STATION_META[pair.to].name}, ${formatClockDateTime(new Date(r.fromTime))})?\n` +
            "Kết quả đã xóa sẽ không được hệ thống tự tính lại."
    );
    if (!ok) return;
    r.deleted = true; // cập nhật ngay trên giao diện, Firebase sẽ đồng bộ lại qua onValue
    renderFlowSpeedPanel();
    update(ref(database, `WebSettings/FlowSpeedPeakLog/${pairKey}/${r.key}`), { deleted: true, deletedAt: Date.now() })
        .then(() => console.log(`[Tốc độ truyền lũ ${pairKey}] Đã xóa kết quả đợt lũ ${r.key}.`))
        .catch((error) => handleWriteError(`Lỗi khi xóa kết quả tốc độ truyền lũ (${pairKey})`, error));
}

// Tính tốc độ truyền lũ theo đợt lũ gần nhất cho cặp trạm đang chọn
function computeFlowSpeedNow(pairKey) {
    const a = analyzeFlowPair(pairKey);
    const okEvents = a.events.filter((ev) => ev.status === "ok");
    state.flowManualResults[pairKey] = {
        computedAt: Date.now(),
        fromConnected: a.fromConnected,
        toConnected: a.toConnected,
        lastEvent: a.events.length ? a.events[a.events.length - 1] : null,
        lastOk: okEvents.length ? okEvents[okEvents.length - 1] : null,
    };
    updateFlowSpeedLog();
}

function renderFlowRoute(pair, fromTime, fromDistance, toTime, toDistance) {
    const fromMeta = STATION_META[pair.from];
    const toMeta = STATION_META[pair.to];
    return `
        <div class="flow-result-route">
            <div class="flow-result-station">
                <span>
                    Đỉnh lũ ${fromMeta.name}: <strong>${formatSignedRise(riseNow(pair.from, fromDistance))}</strong>
                    <span class="flow-result-station-time">${formatClockDateTime(new Date(fromTime))}</span>
                </span>
            </div>
            <span class="flow-result-arrow" aria-hidden="true">→</span>
            <div class="flow-result-station">
                <span>
                    Đỉnh lũ ${toMeta.name}: <strong>${formatSignedRise(riseNow(pair.to, toDistance))}</strong>
                    <span class="flow-result-station-time">${formatClockDateTime(new Date(toTime))}</span>
                </span>
            </div>
        </div>`;
}

function flowEventNote(ev, pair) {
    const fromMeta = STATION_META[pair.from];
    const toMeta = STATION_META[pair.to];
    const peakText = `Đỉnh lũ ${fromMeta.name} lúc ${formatClockDateTime(ev.peak.t)} (h = ${formatSignedRise(
        riseNow(pair.from, ev.peak.distance)
    )})`;
    const maxH = FLOW_MAX_TRAVEL_MS / 3600000;
    const minCm = (PEAK_MIN_PROMINENCE_M * 100).toFixed(0);
    switch (ev.status) {
        case "pending":
            return `${peakText}: đang chờ đỉnh lũ tại ${toMeta.name} (đỉnh được chốt khi h hạ ít nhất ${minCm} cm sau giá trị cao nhất).`;
        case "expired":
            return `${peakText}: ${toMeta.name} không có đỉnh lũ nào trong vòng ${maxH} giờ sau đó, đợt này không có kết quả.`;
        default:
            return "";
    }
}

function renderFlowSpeedPanel() {
    const pairKey = state.activeFlowPair;
    const pair = FLOW_PAIRS[pairKey];
    const distanceKm = getPairDistanceKm(pairKey);
    const fromMeta = STATION_META[pair.from];
    const resultEl = document.getElementById("flowResult");

    // Khối 1: tốc độ truyền lũ nhanh nhất đã ghi nhận (chưa bị xóa)
    const fastest = fastestFlowResult(pairKey);
    const savedCount = activeFlowResults(pairKey).length;
    let recordHtml;
    if (fastest) {
        recordHtml = `
            <div class="flow-record-card">
                <div class="flow-record-head">
                    <span class="flow-record-title">🏆 Tốc độ truyền lũ nhanh nhất</span>
                    <span class="flow-record-date">Ghi nhận ngày ${formatDateOnly(new Date(fastest.toTime))}</span>
                </div>
                <p class="flow-record-value">${formatFlowSpeed(fastest.travelMs, distanceKm)}</p>
                <div class="flow-result-metrics flow-result-metrics--2">
                    <div class="flow-result-metric">
                        <span class="flow-result-metric-label">🕒 Thời gian truyền</span>
                        <p class="flow-result-metric-value">${formatDurationMinutes(fastest.travelMs)}</p>
                    </div>
                    <div class="flow-result-metric">
                        <span class="flow-result-metric-label">📏 Khoảng cách</span>
                        <p class="flow-result-metric-value">${formatVN(distanceKm, 1)} km</p>
                    </div>
                </div>
                ${renderFlowRoute(pair, fastest.fromTime, fastest.fromDistance, fastest.toTime, fastest.toDistance)}
                <div class="flow-record-actions">
                    <span class="flow-record-count">Đang lưu ${savedCount} kết quả cho cặp trạm này</span>
                    ${isAdminUser() ? `<button type="button" class="btn btn-outline flow-delete-btn" data-action="delete-fastest">🗑 Xóa kết quả này</button>` : ""}
                </div>
            </div>`;
    } else {
        recordHtml = `
            <div class="flow-record-card is-empty">
                <div class="flow-record-head">
                    <span class="flow-record-title">🏆 Tốc độ truyền lũ nhanh nhất</span>
                </div>
                <p class="flow-result-note">Chưa có dữ liệu</p>
            </div>`;
    }

    // Khối 2: kết quả tính thủ công theo đợt lũ gần nhất (khi người dùng bấm nút)
    let manualHtml = "";
    const manual = state.flowManualResults[pairKey];
    if (manual) {
        let body;
        if (!manual.fromConnected || !manual.toConnected) {
            body = `<p class="flow-result-note">Cần cả hai trạm (${fromMeta.name}, ${STATION_META[pair.to].name}) có dữ liệu thật để tính tốc độ truyền lũ.</p>`;
        } else if (!manual.lastEvent) {
            body = `<p class="flow-result-note">${fromMeta.name} chưa có đỉnh lũ nào được chốt trong dữ liệu đang có (h phải hạ ít nhất ${(
                PEAK_MIN_PROMINENCE_M * 100
            ).toFixed(0)} cm sau giá trị cao nhất).</p>`;
        } else {
            body = "";
            const m = manual.lastOk ? manual.lastOk.match : null;
            if (m) {
                const logged = state.flowLog[pairKey][String(m.fromTime)];
                const isFastest = fastest && fastest.fromTime === m.fromTime;
                body += `
                    <div class="flow-result-metrics">
                        <div class="flow-result-metric">
                            <span class="flow-result-metric-label">🕒 Thời gian truyền</span>
                            <p class="flow-result-metric-value">${formatDurationMinutes(m.travelMs)}</p>
                        </div>
                        <div class="flow-result-metric">
                            <span class="flow-result-metric-label">🚀 Tốc độ</span>
                            <p class="flow-result-metric-value">${formatFlowSpeed(m.travelMs, distanceKm)}</p>
                        </div>
                        <div class="flow-result-metric">
                            <span class="flow-result-metric-label">📏 Khoảng cách</span>
                            <p class="flow-result-metric-value">${formatVN(distanceKm, 1)} km</p>
                        </div>
                    </div>
                    ${renderFlowRoute(pair, m.fromTime, m.fromDistance, m.toTime, m.toDistance)}
                    ${isFastest ? `<span class="flow-result-badge is-done">🏆 Đây cũng là tốc độ nhanh nhất đã ghi nhận</span>` : ""}
                    ${logged && logged.deleted ? `<span class="flow-result-badge">🗑 Kết quả này đã bị xóa khỏi danh sách</span>` : ""}`;
            }
            if (manual.lastEvent.status !== "ok") {
                body += `<p class="flow-result-note">${flowEventNote(manual.lastEvent, pair)}</p>`;
            }
        }
        manualHtml = `
            <div class="flow-manual">
                <p class="flow-manual-title">Kết quả tính lúc ${formatClockDateTime(new Date(manual.computedAt))} (đợt lũ gần nhất)</p>
                ${body}
            </div>`;
    }

    resultEl.innerHTML = recordHtml + manualHtml;
}

function formatClockDateTime(date) {
    const hh = String(date.getHours()).padStart(2, "0");
    const mi = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    const mo = String(date.getMonth() + 1).padStart(2, "0");
    const y = date.getFullYear();
    return `${hh}:${mi}:${ss} ${d}/${mo}/${y}`;
}

// ------------------------------------------------------------
// SỰ KIỆN GIAO DIỆN - ƯỚC TÍNH TỐC ĐỘ TRUYỀN LŨ
// ------------------------------------------------------------
const editDistancesBtn = document.getElementById("editDistancesBtn");
const flowDistanceReadonly = document.getElementById("flowDistanceReadonly");
const distanceEditor = document.getElementById("distanceEditor");
const distanceInput12 = document.getElementById("distanceInput-1-2");
const distanceInput23 = document.getElementById("distanceInput-2-3");
const saveDistancesBtn = document.getElementById("saveDistancesBtn");
const flowPairTabs = document.querySelectorAll(".flow-pair-tab");
const computeFlowSpeedBtn = document.getElementById("computeFlowSpeedBtn");

computeFlowSpeedBtn.addEventListener("click", () => {
    computeFlowSpeedNow(state.activeFlowPair);
    renderFlowSpeedPanel();
});

// Ủy quyền sự kiện cho nút "Xóa kết quả này" được render động trong #flowResult
document.getElementById("flowResult").addEventListener("click", (event) => {
    if (event.target.closest('[data-action="delete-fastest"]')) deleteFastestFlowResult(state.activeFlowPair);
});

// Đồng bộ giá trị 2 ô nhập khoảng cách với state.distances
function syncDistanceInputs() {
    distanceInput12.value = formatVN(state.distances["1-2"], 1);
    distanceInput23.value = formatVN(state.distances["2-3"], 1);
    if (flowDistanceReadonly) {
        flowDistanceReadonly.textContent = `Trạm 1→2: ${formatVN(state.distances["1-2"], 1)} km · Trạm 2→3: ${formatVN(state.distances["2-3"], 1)} km`;
    }
}

editDistancesBtn.addEventListener("click", () => {
    if (!isAdminUser()) return;
    const isHidden = distanceEditor.hidden;
    distanceEditor.hidden = !isHidden;
    if (isHidden) {
        syncDistanceInputs();
    }
});

saveDistancesBtn.addEventListener("click", () => {
    if (!isAdminUser()) return;
    const d12 = parseVNNumber(distanceInput12.value);
    const d23 = parseVNNumber(distanceInput23.value);
    if (!Number.isFinite(d12) || d12 <= 0 || !Number.isFinite(d23) || d23 <= 0) {
        alert("Vui lòng nhập khoảng cách hợp lệ (lớn hơn 0) cho cả hai cặp trạm.");
        return;
    }
    set(distancesRef, { "1-2": d12, "2-3": d23 })
        .then(() => {
            state.distances = { "1-2": d12, "2-3": d23 };
            syncDistanceInputs();
            flashSaved(saveDistancesBtn);
            renderFlowSpeedPanel();
        })
        .catch((error) => handleWriteError("Lỗi khi lưu khoảng cách giữa các trạm", error));
});

flowPairTabs.forEach((btn) => {
    btn.addEventListener("click", () => {
        state.activeFlowPair = btn.dataset.pair;
        flowPairTabs.forEach((b) => {
            const active = b === btn;
            b.classList.toggle("is-active", active);
            b.setAttribute("aria-pressed", active ? "true" : "false");
        });
        renderFlowSpeedPanel();
    });
});

// ------------------------------------------------------------
// GHI CẤU HÌNH TRẠM LÊN FIREBASE (Stations/<id>/Configuration)
// ------------------------------------------------------------
function buildConfigurationPayload(s, intervalSecOverride) {
    const levels = s.alertLevels;
    return {
        MeasureIntervalSec: Number.isFinite(intervalSecOverride) ? intervalSecOverride : s.measureIntervalSec,
        ThresholdDist1: roundDist(s.initialLevel - levels.level1),
        ThresholdDist2: roundDist(s.initialLevel - levels.level2),
        ThresholdDist3: roundDist(s.initialLevel - levels.level3),
    };
}

// Ghi nguyên bộ cấu hình. Trả về Promise<boolean>: true = đã ghi, false = bỏ qua vì không hợp lệ.
function writeConfiguration(stationId, intervalSecOverride) {
    const s = state.stations[stationId];
    const interval = Number.isFinite(intervalSecOverride) ? intervalSecOverride : s.measureIntervalSec;
    const check = validateConfigValues(interval, s.initialLevel, s.alertLevels);
    if (!check.ok) {
        console.warn(`[${stationId}] Không ghi Configuration vì cấu hình không hợp lệ: ${check.message}`);
        return Promise.resolve(false);
    }
    const payload = buildConfigurationPayload(s, interval);
    const { configuration } = stationRefs(stationId);
    return update(configuration, payload)
        .then(() => {
            console.log(`[${stationId}] Đã ghi Configuration:`, payload);
            return true;
        })
        .catch((error) => {
            console.error(`[${stationId}] Lỗi khi ghi Configuration:`, error);
            return false;
        });
}

function remoteConfigMatches(remote, want) {
    if (!remote) return false;
    const eq = (a, b) => Number.isFinite(a) && Math.abs(a - b) < 1e-6;
    return (
        eq(remote.intervalSec, want.MeasureIntervalSec) &&
        eq(remote.d1, want.ThresholdDist1) &&
        eq(remote.d2, want.ThresholdDist2) &&
        eq(remote.d3, want.ThresholdDist3)
    );
}

// Tự động đồng bộ Configuration khi trạm đã kết nối mà cấu hình Firebase bị thiếu hoặc lệch
function ensureConfiguration(stationId) {
    if (!isAdminUser()) return;
    const s = state.stations[stationId];
    if (!s.configLoaded || !s.webSettingsInitialized || !s.hasReceivedData || s.configWritePending) return;
    if (!validateStationConfig(s).ok) return;
    if (remoteConfigMatches(s.remoteConfig, buildConfigurationPayload(s))) return;
    s.configWritePending = true;
    writeConfiguration(stationId).finally(() => {
        s.configWritePending = false;
    });
}

function pushDefaultWebSettings(stationId, webSettingsRef) {
    if (!isAdminUser()) return;
    const defaults = {
        InitialLevel: DEFAULT_INITIAL_LEVEL,
        AlertLevels: { ...DEFAULT_ALERT_LEVELS },
    };
    set(webSettingsRef, defaults)
        .then(() => console.log(`Đã khởi tạo WebSettings/${stationId} mặc định:`, defaults))
        .catch((error) => console.error(`Lỗi khi khởi tạo WebSettings mặc định (${stationId}):`, error));
}

// ------------------------------------------------------------
// DỌN DẸP LỊCH SỬ ĐO TRÊN FIREBASE (giữ tối đa 7 ngày / 10.100 bản ghi)
// ------------------------------------------------------------
const PUSH_ID_CHARS = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
function pushIdPrefixForTime(ms) {
    let t = Math.floor(ms);
    const chars = new Array(8);
    for (let i = 7; i >= 0; i -= 1) {
        chars[i] = PUSH_ID_CHARS.charAt(t % 64);
        t = Math.floor(t / 64);
    }
    return chars.join("");
}

// Bỏ khỏi bộ nhớ trình duyệt các điểm quá 7 ngày và các điểm vượt CLIENT_HISTORY_LIMIT (cũ nhất trước).
function trimStationHistory(s) {
    const cutoff = serverNow() - RETENTION_MS;
    let drop = 0;
    while (drop < s.history.length && s.history[drop].t.getTime() < cutoff) drop += 1;
    if (s.history.length - drop > CLIENT_HISTORY_LIMIT) drop = s.history.length - CLIENT_HISTORY_LIMIT;
    if (drop > 0) s.history.splice(0, drop);
}

async function deleteMeasurementKeys(measurementRef, keys) {
    for (let i = 0; i < keys.length; i += PRUNE_BATCH) {
        const updates = {};
        keys.slice(i, i + PRUNE_BATCH).forEach((key) => {
            updates[key] = null;
        });
        await update(measurementRef, updates);
    }
}

// capKey (tùy chọn): khóa bản ghi thứ MAX_MEASUREMENTS + 1 tính từ mới nhất (xem trên); null = không xét trần.
async function pruneStationMeasurements(stationId, capKey = null) {
    const s = state.stations[stationId];
    if (!isAdminUser() || !serverTimeOffsetLoaded || s.isCleaningUp) return;
    s.isCleaningUp = true;
    const { measurement } = stationRefs(stationId);
    try {
        // Hết hạn (quá 7 ngày) và/hoặc vượt trần: xóa mọi khóa <= mốc xa hơn trong hai mốc.
        const expiryKey = pushIdPrefixForTime(serverNow() - RETENTION_MS);
        const cutoffKey = capKey !== null && capKey > expiryKey ? capKey : expiryKey;
        let removed = 0;
        for (let round = 0; round < PRUNE_MAX_ROUNDS; round += 1) {
            const snapshot = await get(query(measurement, orderByKey(), endAt(cutoffKey), limitToFirst(PRUNE_BATCH)));
            const data = snapshot.val();
            if (!data) break;
            const keys = Object.keys(data);
            await deleteMeasurementKeys(measurement, keys);
            removed += keys.length;
            if (keys.length < PRUNE_BATCH) break;
        }
        if (removed > 0) {
            console.log(`[${stationId}] Đã xóa ${removed} bản ghi Measurement (quá ${RETENTION_DAYS} ngày hoặc vượt trần ${MAX_MEASUREMENTS}).`);
        }
    } catch (error) {
        console.error(`[${stationId}] Lỗi khi dọn dẹp Measurement:`, error);
    } finally {
        s.isCleaningUp = false;
    }
}

// Dọn dẹp bản ghi quá hạn hoặc vượt trần khi mở trang (sau khi có giờ máy chủ)
function startupPrune(stationId) {
    const s = state.stations[stationId];
    if (!s.startupPrunePending || !serverTimeOffsetLoaded) return;
    const capKey = s.startupPruneCapKey;
    s.startupPrunePending = false;
    s.startupPruneCapKey = null;
    pruneStationMeasurements(stationId, capKey);
}

setInterval(() => {
    STATION_IDS.forEach((stationId) => {
        trimStationHistory(state.stations[stationId]);
        pruneStationMeasurements(stationId);
    });
}, PRUNE_INTERVAL_MS);

// ------------------------------------------------------------
// LẮNG NGHE FIREBASE (theo từng trạm)
// ------------------------------------------------------------
onValue(connectedRef, (snapshot) => {
    state.firebaseConnected = snapshot.val() === true;
    renderHeaderStatus();
});

onValue(serverTimeOffsetRef, (snapshot) => {
    const offset = Number(snapshot.val());
    serverTimeOffsetMs = Number.isFinite(offset) ? offset : 0;
    serverTimeOffsetLoaded = true;
    STATION_IDS.forEach(startupPrune); // việc dọn dẹp lúc mở trang đang chờ giờ máy chủ
    renderHeaderStatus();
});

onValue(distancesRef, (snapshot) => {
    const data = snapshot.val();
    if (!data) {
        // Xác nhận bằng get() trước khi ghi mặc định để tránh ghi đè nhầm khi vừa tải trang
        if (!state.distancesInitialized) {
            get(distancesRef).then((freshSnapshot) => {
                if (state.distancesInitialized) return;
                const freshData = freshSnapshot.val();
                if (freshData) {
                    state.distancesInitialized = true;
                    const d12 = Number(freshData["1-2"]);
                    const d23 = Number(freshData["2-3"]);
                    state.distances = {
                        "1-2": Number.isFinite(d12) ? d12 : DEFAULT_DISTANCES["1-2"],
                        "2-3": Number.isFinite(d23) ? d23 : DEFAULT_DISTANCES["2-3"],
                    };
                    syncDistanceInputs();
                    renderHomeIfActive();
                    return;
                }
                state.distancesInitialized = true;
                if (isAdminUser()) {
                    set(distancesRef, { ...DEFAULT_DISTANCES }).catch((error) =>
                        console.error("Lỗi khi khởi tạo khoảng cách mặc định giữa các trạm:", error)
                    );
                }
            });
        }
        return;
    }
    state.distancesInitialized = true;
    const d12 = Number(data["1-2"]);
    const d23 = Number(data["2-3"]);
    state.distances = {
        "1-2": Number.isFinite(d12) ? d12 : DEFAULT_DISTANCES["1-2"],
        "2-3": Number.isFinite(d23) ? d23 : DEFAULT_DISTANCES["2-3"],
    };
    syncDistanceInputs();
    renderHomeIfActive();
});

// Đồng bộ nhật ký tốc độ truyền lũ từ Firebase
onValue(flowLogRef, (snapshot) => {
    const data = snapshot.val() || {};
    Object.keys(FLOW_PAIRS).forEach((pairKey) => {
        state.flowLog[pairKey] = parseFlowLog(data[pairKey]);
    });
    state.flowLogLoaded = true;
    updateFlowSpeedLog();
    if (state.currentViewId === "home") renderFlowSpeedPanel();
});

// Lắng nghe các bản ghi Measurement mới được thêm sau khi tải trang (bao gồm dữ liệu gửi bù)
function listenNewMeasurements(stationId, measurementRef, lastKey) {
    const q = lastKey
        ? query(measurementRef, orderByKey(), startAfter(lastKey))
        : query(measurementRef, orderByKey());
    onChildAdded(q, (child) => {
        const rec = child.val() || {};
        const t = measurementTimeFromRecord(rec.Timestamp, rec.ServerTs, rec.AgeSec);
        const distance = Number(rec.WaterLevel);
        const valid = !!t && isPlausibleMeasurementTime(t) && Number.isFinite(distance) && distance >= 0;
        if (!valid) return;

        const s = state.stations[stationId];
        if (s.history.some((p) => p.t.getTime() === t.getTime())) return; // tránh trùng điểm đã nhận qua FloodSystem

        const newPoint = { t, distance, rise: computeRise(distance, s.initialLevel) };
        s.history.push(newPoint);
        s.history.sort((a, b) => a.t.getTime() - b.t.getTime());
        trimStationHistory(s);

        if (state.currentViewId === stationId) {
            renderChartForStation(stationId);
            renderPredictionForStation(stationId);
        }
        renderHomeIfActive();
    });
}

STATION_IDS.forEach((stationId) => {
    const { flood, measurement, configuration, webSettings } = stationRefs(stationId);

    // Đồng bộ cấu hình trạm từ Firebase về giao diện
    onValue(configuration, (snapshot) => {
        const s = state.stations[stationId];
        const data = snapshot.val() || {};
        let sec = Number(data.MeasureIntervalSec);
        if (Number.isFinite(sec) && sec >= MIN_MEASURE_INTERVAL_SEC && sec <= MAX_MEASURE_INTERVAL_SEC) {
            sec = Math.round(sec);
        } else {
            // Hỗ trợ đọc lại khóa cũ MeasureIntervalMin nếu chưa có MeasureIntervalSec
            const legacyMin = Number(data.MeasureIntervalMin);
            sec =
                data.MeasureIntervalSec === undefined && Number.isInteger(legacyMin) && legacyMin >= 1 &&
                legacyMin * 60 <= MAX_MEASURE_INTERVAL_SEC
                    ? legacyMin * 60
                    : DEFAULT_MEASURE_INTERVAL_SEC;
        }
        // Nới ngưỡng kiểm tra mất kết nối tạm thời khi người dùng vừa đổi chu kỳ đo
        if (s.configLoaded && sec !== s.measureIntervalSec) {
            s.prevMeasureIntervalSec = s.measureIntervalSec;
            const longest = Math.max(s.measureIntervalSec, Number.isFinite(s.deviceIntervalSec) ? s.deviceIntervalSec : 0);
            s.intervalGraceUntil = Date.now() + longest * 1000 + 60 * 1000;
        }
        s.configLoaded = true;
        s.measureIntervalSec = sec;
        s.remoteConfig = {
            intervalSec: Number(data.MeasureIntervalSec),
            d1: Number(data.ThresholdDist1),
            d2: Number(data.ThresholdDist2),
            d3: Number(data.ThresholdDist3),
        };
        renderMeasureIntervalControls(stationId);
        if (state.currentViewId === stationId) renderChartForStation(stationId);
        renderHomeIfActive();
        ensureConfiguration(stationId);
    });

    onValue(flood, (snapshot) => {
        const data = snapshot.val();
        const s = state.stations[stationId];

        if (!data) {
            s.distance = null;
            s.outOfRange = false;
            s.lastUpdateRaw = null;
            if (state.currentViewId === stationId) renderStation(stationId);
            renderHeaderStatus();
            renderHomeIfActive();
            return;
        }

        const justConnected = !s.hasReceivedData;
        s.hasReceivedData = true;

        // Chỉ cập nhật mốc nhận mới khi thiết bị thực sự gửi gói tin mới (Seq/LastUpdate/UpdatedAt đổi)
        const updatedAt = Number(data.UpdatedAt);
        s.deviceUpdatedAt = Number.isFinite(updatedAt) ? updatedAt : null;
        const stamp = `${data.Seq ?? ""}|${data.LastUpdate ?? ""}|${data.UpdatedAt ?? ""}`;
        const isNewDevicePublish = stamp !== s.deviceStamp;
        s.deviceStamp = stamp;
        if (isNewDevicePublish) {
            const reported = Number(data.IntervalSec);
            if (Number.isFinite(reported) && reported > 0) {
                s.prevDeviceIntervalSec = s.deviceIntervalSec;
                s.deviceIntervalSec = reported;
            }
        }
        if (isNewDevicePublish && !justConnected) {
            s.lastReceivedAt = Date.now();
        }

        const distance = Number(data.WaterLevel);
        const outOfRange = isOutOfRange(distance);
        const changed = justConnected || s.distance === null || distance !== s.distance || outOfRange !== s.outOfRange;

        s.distance = distance;
        s.outOfRange = outOfRange;
        // Nếu ESP32 chưa có giờ thực (LastUpdate = "N/A"), suy ra từ UpdatedAt - AgeSec để hiển thị
        const deviceTime = parseVNDateTimeToDate(data.LastUpdate);
        const derivedTime = deviceTime ? null : measurementTimeFromRecord(null, data.UpdatedAt, data.AgeSec);
        s.lastUpdateRaw = deviceTime
            ? data.LastUpdate
            : derivedTime
                ? formatCsvTimestamp(derivedTime)
                : data.LastUpdate || null;

        if (!outOfRange) {
            const measuredAt = deviceTime;
            if (measuredAt && !isPlausibleMeasurementTime(measuredAt)) {
                console.warn(
                    `[${stationId}] Bỏ qua điểm đo có mốc thời gian ở tương lai so với đồng hồ hiện tại ` +
                        `(LastUpdate="${s.lastUpdateRaw}") - khả năng cao đồng hồ ESP32 (RTC/NTP) chưa đồng bộ đúng.`
                );
            } else if (measuredAt) {
                const measuredAtMs = measuredAt.getTime();
                const alreadyRecorded = s.history.some((p) => p.t.getTime() === measuredAtMs);
                if (!alreadyRecorded) {
                    const newPoint = { t: measuredAt, distance, rise: computeRise(distance, s.initialLevel) };
                    s.history.push(newPoint);
                    s.history.sort((a, b) => a.t.getTime() - b.t.getTime());
                    trimStationHistory(s);
                }
            }
        }

        void changed;

        if (state.currentViewId === stationId) {
            renderStation(stationId);
            renderChartForStation(stationId);
            renderPredictionForStation(stationId);
        }
        renderHeaderStatus();
        renderHomeIfActive();
        if (justConnected) ensureConfiguration(stationId);
    });

    onValue(webSettings, (snapshot) => {
        const data = snapshot.val();
        const s = state.stations[stationId];

        if (!data) {
            // Xác nhận bằng get() trước khi ghi mặc định để tránh ghi đè nhầm khi vừa tải trang
            if (!s.webSettingsInitialized) {
                get(webSettings).then((freshSnapshot) => {
                    if (s.webSettingsInitialized) return;
                    const freshData = freshSnapshot.val();
                    if (freshData) {
                        s.webSettingsInitialized = true;
                        const initialLevel = Number(freshData.InitialLevel);
                        s.initialLevel = Number.isFinite(initialLevel) ? initialLevel : DEFAULT_INITIAL_LEVEL;
                        const lv = freshData.AlertLevels || {};
                        s.alertLevels = {
                            level1: Number.isFinite(Number(lv.level1)) ? Number(lv.level1) : DEFAULT_ALERT_LEVELS.level1,
                            level2: Number.isFinite(Number(lv.level2)) ? Number(lv.level2) : DEFAULT_ALERT_LEVELS.level2,
                            level3: Number.isFinite(Number(lv.level3)) ? Number(lv.level3) : DEFAULT_ALERT_LEVELS.level3,
                        };
                        recomputeHistoryRise(stationId);
                        if (state.currentViewId === stationId) {
                            renderStation(stationId);
                            renderChartForStation(stationId);
                            renderPredictionForStation(stationId);
                        }
                        renderHomeIfActive();
                        ensureConfiguration(stationId);
                        return;
                    }
                    s.webSettingsInitialized = true;
                    pushDefaultWebSettings(stationId, webSettings);
                    ensureConfiguration(stationId);
                });
            }
            return;
        }
        s.webSettingsInitialized = true;

        const initialLevel = Number(data.InitialLevel);
        s.initialLevel = Number.isFinite(initialLevel) ? initialLevel : DEFAULT_INITIAL_LEVEL;

        const lv = data.AlertLevels || {};
        s.alertLevels = {
            level1: Number.isFinite(Number(lv.level1)) ? Number(lv.level1) : DEFAULT_ALERT_LEVELS.level1,
            level2: Number.isFinite(Number(lv.level2)) ? Number(lv.level2) : DEFAULT_ALERT_LEVELS.level2,
            level3: Number.isFinite(Number(lv.level3)) ? Number(lv.level3) : DEFAULT_ALERT_LEVELS.level3,
        };

        recomputeHistoryRise(stationId);

        if (state.currentViewId === stationId) {
            renderStation(stationId);
            renderChartForStation(stationId);
            renderPredictionForStation(stationId);
        }
        renderHomeIfActive();
        ensureConfiguration(stationId);
    });

    // Nạp lịch sử Measurement gần nhất khi mở trang, sau đó lắng nghe thêm bản ghi mới
    get(query(measurement, orderByKey(), limitToLast(MAX_MEASUREMENTS + 1)))
        .then((snapshot) => {
            const data = snapshot.val();
            const keys = data ? Object.keys(data).sort() : [];
            listenNewMeasurements(stationId, measurement, keys.length ? keys[keys.length - 1] : null);
            if (!data) return;
            const s = state.stations[stationId];

            const records = keys.map((key) => {
                const rec = data[key] || {};
                const t = measurementTimeFromRecord(rec.Timestamp, rec.ServerTs, rec.AgeSec);
                const distance = Number(rec.WaterLevel);
                const valid = t !== null && isPlausibleMeasurementTime(t) && Number.isFinite(distance) && distance >= 0;
                return { key, t, distance, valid };
            });

            s.startupPruneCapKey = keys.length > MAX_MEASUREMENTS ? keys[0] : null;
            s.startupPrunePending = true;
            startupPrune(stationId);

            const cutoff = serverNow() - RETENTION_MS;
            const points = records
                .filter((r) => r.valid && r.t.getTime() >= cutoff)
                .slice(-CLIENT_HISTORY_LIMIT)
                .map((r) => ({ t: r.t, distance: r.distance, rise: computeRise(r.distance, s.initialLevel) }));

            // Gộp các điểm chưa có trong s.history để tránh trùng với dữ liệu realtime vừa nhận
            const existingTimes = new Set(s.history.map((p) => p.t.getTime()));
            const newPoints = points.filter((p) => !existingTimes.has(p.t.getTime()));
            s.history = newPoints.concat(s.history);
            s.history.sort((a, b) => a.t.getTime() - b.t.getTime());
            trimStationHistory(s);
            if (state.currentViewId === stationId) {
                if (s.outOfRange) renderStation(stationId);
                renderChartForStation(stationId);
                renderPredictionForStation(stationId);
            }
            renderHomeIfActive();
        })
        .catch((error) => console.error(`[${stationId}] Lỗi khi tải lịch sử Measurement:`, error));
});

// Kiểm tra định kỳ độ mới của dữ liệu để tự chuyển "Mất kết nối" ngay
// cả khi không có sự kiện Firebase mới nào xảy ra.
setInterval(() => {
    renderHeaderStatus();
    if (state.currentViewId !== "home" && isStationConnected(state.currentViewId)) {
        renderStation(state.currentViewId);
    }
    if (state.currentViewId === "home") {
        renderOverviewCards();
        renderStationStatusTable();
    }
}, 1000);

// ------------------------------------------------------------
// ĐĂNG NHẬP / ĐĂNG XUẤT QUẢN TRỊ VIÊN (Google Sign-In)
// ------------------------------------------------------------
const authBadge = document.getElementById("authBadge");
const authLoginBtn = document.getElementById("authLoginBtn");
const authLogoutBtn = document.getElementById("authLogoutBtn");

function renderAuthUI() {
    const signedIn = Boolean(state.authUser);
    const admin = isAdminUser();

    authBadge.classList.remove("is-admin", "is-denied");
    if (admin) {
        const label = state.authUser.email || state.authUser.displayName || "Quản trị viên";
        authBadge.textContent = `🛡️ Quản trị: ${label}`;
        authBadge.classList.add("is-admin");
    } else if (signedIn) {
        authBadge.textContent = `👁️ Chỉ xem (${state.authUser.email || "không có quyền sửa"})`;
        authBadge.classList.add("is-denied");
    } else {
        authBadge.textContent = "👁️ Chế độ chỉ xem";
    }

    authLoginBtn.hidden = signedIn;
    authLogoutBtn.hidden = !signedIn;

    editDistancesBtn.hidden = !admin;
    flowDistanceReadonly.hidden = admin;
    if (!admin) distanceEditor.hidden = true;
    syncDistanceInputs();
}

authLoginBtn.addEventListener("click", () => {
    signInWithPopup(auth, googleProvider).catch((error) => {
        if (error && error.code === "auth/popup-closed-by-user") return;
        console.error("Lỗi đăng nhập Google:", error);
        if (error && error.code === "auth/unauthorized-domain") {
            alert("Tên miền hiện tại chưa được cấp phép trong Firebase Authentication (Authorized domains).");
        } else if (error && error.code === "auth/operation-not-allowed") {
            alert("Chưa bật phương thức đăng nhập Google trong Firebase Console → Authentication → Sign-in method.");
        } else {
            alert(`Không thể đăng nhập: ${error?.message || error?.code || "Lỗi không xác định"}`);
        }
    });
});

authLogoutBtn.addEventListener("click", () => {
    signOut(auth).catch((error) => console.error("Lỗi đăng xuất:", error));
});

onAuthStateChanged(auth, (user) => {
    state.authUser = user
        ? { uid: user.uid, email: user.email || "", displayName: user.displayName || "" }
        : null;
    renderAuthUI();
    STATION_IDS.forEach((stationId) => renderStation(stationId));
    renderFlowSpeedPanel();
    if (isAdminUser()) {
        STATION_IDS.forEach((stationId) => {
            ensureConfiguration(stationId);
            pruneStationMeasurements(stationId);
        });
        updateFlowSpeedLog();
    }
});

// ------------------------------------------------------------
// KHỞI ĐỘNG
// ------------------------------------------------------------
console.log("Firebase đã kết nối thành công! (script.js - Giai đoạn 4: Đa trạm + Trang chủ)");
renderAuthUI();
STATION_IDS.forEach((stationId) => renderStation(stationId));
renderHeaderStatus();
renderHome();