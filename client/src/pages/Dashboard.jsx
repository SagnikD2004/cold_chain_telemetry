import { useCallback, useEffect, useRef, useState } from "react";

import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Package,
  RefreshCw,
  Thermometer,
  Wifi,
  WifiOff,
} from "lucide-react";

import {
  getDashboardSummary,
  getTelemetry,
  getShockInterrupts,
  getTrips,
  getDevices,
} from "../services/api";

import { socket } from "../services/socket";

import {
  Area,
  ComposedChart,
  Legend,
  Line,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

const chartWindows = [1, 5, 15];
const mktActivationEnergyOverGasConstant = 10000;
const SHOCK_ALERT_FLAG = 0x02;
const anomalyCauseShift = 4;
const anomalyCauseMask = 0x07;
const anomalyCauseLabels = {
  1: "Temperature",
  2: "Temperature trend",
  3: "Humidity",
  4: "Vibration",
  5: "Dew point",
};
const anomalyCauseFeatures = [
  { key: "temperature_c", label: anomalyCauseLabels[1] },
  { key: "temperature_gradient", label: anomalyCauseLabels[2] },
  { key: "humidity_pct", label: anomalyCauseLabels[3] },
  { key: "vibration_rms", label: anomalyCauseLabels[4] },
  { key: "dew_point_c", label: anomalyCauseLabels[5] },
];
const shortClock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// Format timestamps safely
const formatTime = (value) => {
  if (!value) return "--";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "--";

  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
};

const formatDateTime = (value) => {
  if (!value) return "--";

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "--" : date.toLocaleString();
};

const formatReading = (value, digits, unit = "") =>
  value == null ? "--" : `${Number(value).toFixed(digits)}${unit}`;

const calculateMkt = (readings) => {
  const temperaturesKelvin = readings
    .map((reading) =>
      reading.temperature_c == null
        ? Number.NaN
        : Number(reading.temperature_c) + 273.15,
    )
    .filter((temperature) => Number.isFinite(temperature) && temperature > 0);

  if (temperaturesKelvin.length === 0) {
    return { value: null, sampleCount: 0 };
  }

  const meanArrheniusFactor =
    temperaturesKelvin.reduce(
      (sum, temperature) =>
        sum +
        Math.exp(-mktActivationEnergyOverGasConstant / temperature),
      0,
    ) / temperaturesKelvin.length;
  const value =
    -mktActivationEnergyOverGasConstant / Math.log(meanArrheniusFactor) -
    273.15;

  return {
    value: Number.isFinite(value) ? value : null,
    sampleCount: temperaturesKelvin.length,
  };
};

const calculateVibrationDose = (readings) => {
  let cumulativeDose = 0;
  let intervalCount = 0;

  for (let index = 1; index < readings.length; index += 1) {
    const reading = readings[index];
    const previous = readings[index - 1];
    const rms = reading.vibration_rms == null
      ? Number.NaN
      : Number(reading.vibration_rms);
    const elapsedSeconds =
      (Date.parse(reading.recorded_at) -
        Date.parse(previous.recorded_at)) /
      1000;

    if (
      !Number.isFinite(rms) ||
      rms < 0 ||
      !Number.isFinite(elapsedSeconds) ||
      elapsedSeconds <= 0
    ) {
      continue;
    }

    cumulativeDose += rms ** 4 * elapsedSeconds;
    intervalCount += 1;
  }

  return {
    value: intervalCount > 0 ? cumulativeDose ** 0.25 : null,
    intervalCount,
  };
};

const getFeatureValue = (readings, index, featureKey) => {
  const reading = readings[index];

  if (featureKey !== "temperature_gradient") {
    const value = reading[featureKey];
    return value == null || !Number.isFinite(Number(value))
      ? null
      : Number(value);
  }

  const storedGradient = reading.temp_gradient_c_s ?? reading.temp_gradient_c;
  if (storedGradient != null && Number.isFinite(Number(storedGradient))) {
    return Number(storedGradient);
  }

  if (index === 0) return null;

  const previous = readings[index - 1];
  const elapsedMs =
    Date.parse(reading.recorded_at) - Date.parse(previous.recorded_at);
  const currentTemperature =
    reading.temperature_c == null ? Number.NaN : Number(reading.temperature_c);
  const previousTemperature =
    previous.temperature_c == null ? Number.NaN : Number(previous.temperature_c);

  if (
    !Number.isFinite(elapsedMs) ||
    elapsedMs <= 0 ||
    !Number.isFinite(currentTemperature) ||
    !Number.isFinite(previousTemperature)
  ) {
    return null;
  }

  return (currentTemperature - previousTemperature) / (elapsedMs / 1000);
};

const estimateAnomalyCause = (readings, anomalyIndex) => {
  const startIndex = Math.max(0, anomalyIndex - 100);
  const normalIndices = [];

  for (let index = startIndex; index < anomalyIndex; index += 1) {
    if (!readings[index].ml_anomaly_flag) {
      normalIndices.push(index);
    }
  }

  if (normalIndices.length < 3) return null;

  let strongestFeature = null;
  let strongestScore = 0;

  for (const feature of anomalyCauseFeatures) {
    const anomalyValue = getFeatureValue(readings, anomalyIndex, feature.key);
    const baseline = normalIndices
      .map((index) => getFeatureValue(readings, index, feature.key))
      .filter((value) => value != null);

    if (anomalyValue == null || baseline.length < 3) continue;

    const mean =
      baseline.reduce((sum, value) => sum + value, 0) / baseline.length;
    const variance =
      baseline.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
      baseline.length;
    const standardDeviation = Math.sqrt(variance);
    const score =
      standardDeviation === 0
        ? anomalyValue === mean
          ? 0
          : Number.POSITIVE_INFINITY
        : Math.abs(anomalyValue - mean) / standardDeviation;

    if (score > strongestScore) {
      strongestFeature = feature.label;
      strongestScore = score;
    }
  }

  return strongestFeature;
};

// Reusable statistic card
function StatCard({ title, value, subtitle, icon: Icon, variant = "" }) {
  return (
    <div className="stat-card">
      <div className={`stat-icon ${variant}`}>
        <Icon size={21} />
      </div>

      <div className="stat-content">
        <p>{title}</p>
        <h2>{value ?? 0}</h2>
        <span>{subtitle}</span>
      </div>
    </div>
  );
}

function Dashboard() {
  const [devices, setDevices] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");

  const [summary, setSummary] = useState(null);
  const [telemetry, setTelemetry] = useState([]);
  const [shockHistory, setShockHistory] = useState({
    nodeId: "",
    count: 0,
    events: [],
    error: "",
  });
  const [shockExpanded, setShockExpanded] = useState(false);
  const [windowIndex, setWindowIndex] = useState(1);
  const windowMinutes = chartWindows[windowIndex];
  const [tripRecords, setTripRecords] = useState([]);

  const [connected, setConnected] = useState(socket.connected);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const shockHistoryNodeRef = useRef("");

  const selectedNodeId = devices.find(
    (device) => device.id === selectedDeviceId,
  )?.node_id;

  const loadShockEvents = useCallback(async () => {
    if (!selectedNodeId) return;

    try {
      const response = await getShockInterrupts(selectedNodeId);
      setShockHistory({
        nodeId: selectedNodeId,
        count: response.count,
        events: response.events || [],
        error: "",
      });
    } catch (err) {
      console.error("Shock alert history loading error:", err);
      setShockHistory({
        nodeId: selectedNodeId,
        count: 0,
        events: [],
        error:
          err.response?.data?.message ||
          "Unable to load shock alert history.",
      });
    }
  }, [selectedNodeId]);

  const loadDevices = useCallback(async () => {
    try {
      const response = await getDevices();

      const deviceList = response.devices || [];

      setDevices(deviceList);

      setSelectedDeviceId((currentId) => {
        if (deviceList.some((device) => device.id === currentId)) {
          return currentId;
        }

        return deviceList[0]?.id || "";
      });
    } catch (err) {
      console.error("Device loading error:", err);
      setError("Unable to load registered devices.");
    }
  }, []);

  // Initial device fetch and periodic status refresh
  useEffect(() => {
    loadDevices();

    const deviceStatusInterval = setInterval(() => {
      loadDevices();
    }, 5000);

    return () => clearInterval(deviceStatusInterval);
  }, [loadDevices]);

  // Fetch dashboard data
  const loadDashboard = useCallback(async () => {
    if (!selectedDeviceId) {
      setSummary(null);
      setTelemetry([]);
      setTripRecords([]);
      shockHistoryNodeRef.current = "";
      setLoading(false);
      return;
    }

    try {
      setError("");

      const selectedDevice = devices.find(
        (device) => device.id === selectedDeviceId,
      );

      if (!selectedDevice) return;

      if (shockHistoryNodeRef.current !== selectedDevice.node_id) {
        shockHistoryNodeRef.current = selectedDevice.node_id;
        loadShockEvents();
      }

      const [summaryData, telemetryData, tripsData] = await Promise.all([
        getDashboardSummary(selectedDeviceId),
        getTelemetry(1000, selectedDevice.node_id),
        getTrips(selectedDeviceId),
      ]);

      setSummary(summaryData);

      setTripRecords(tripsData.trips || []);

      setTelemetry((telemetryData.telemetry || []).slice().reverse());
    } catch (err) {
      console.error("Dashboard loading error:", err);

      setError(
        err.response?.data?.message ||
          "Unable to load dashboard data. Check the backend connection.",
      );
    } finally {
      setLoading(false);
    }
  }, [selectedDeviceId, devices, loadShockEvents]);

  // Initial load and real-time Socket.IO listeners
  // Maintain Socket.IO connection
  useEffect(() => {
    const handleConnect = () => {
      setConnected(true);
    };

    const handleDisconnect = () => {
      setConnected(false);
    };

    socket.on("connect", handleConnect);
    socket.on("disconnect", handleDisconnect);

    if (!socket.connected) {
      socket.connect();
    }

    return () => {
      socket.off("connect", handleConnect);
      socket.off("disconnect", handleDisconnect);
    };
  }, []);

  // Listen for updates belonging to the selected device
  useEffect(() => {
    if (!selectedDeviceId || devices.length === 0) {
      return;
    }

    const selectedDevice = devices.find(
      (device) => device.id === selectedDeviceId,
    );

    if (!selectedDevice) {
      return;
    }

    const handleNewTelemetry = (data) => {
      const incoming = data?.telemetry;

      if (!incoming || incoming.node_id !== selectedDevice.node_id) {
        return;
      }

      setTelemetry((current) => {
        if (current.some((item) => item.id === incoming.id)) {
          return current;
        }

        return [...current, incoming]
          .sort(
            (a, b) =>
              Date.parse(a.recorded_at) - Date.parse(b.recorded_at),
          )
          .slice(-1000);
      });

      if ((Number(incoming.alert_flags) & SHOCK_ALERT_FLAG) !== 0) {
        loadShockEvents();
      }

      loadDashboard();
      loadDevices();
    };

    const handleNewIncident = () => {
      loadDashboard();
    };

    socket.on("telemetry:new", handleNewTelemetry);
    socket.on("incident:new", handleNewIncident);

    return () => {
      socket.off("telemetry:new", handleNewTelemetry);
      socket.off("incident:new", handleNewIncident);
    };
  }, [selectedDeviceId, devices, loadDashboard, loadShockEvents]);

  // Fetch dashboard whenever the selected device changes
  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  // Dashboard summary data
  const trips = summary?.trips || {};
  const incidents = summary?.incidents || {};

  const recentIncidents = summary?.recent_incidents || [];

  const hasCurrentShockHistory = shockHistory.nodeId === selectedNodeId;
  const shockCount = hasCurrentShockHistory ? shockHistory.count : 0;
  const shockEvents = hasCurrentShockHistory ? shockHistory.events : [];
  const shockError = hasCurrentShockHistory ? shockHistory.error : "";
  const shockLoading = Boolean(selectedNodeId) && !hasCurrentShockHistory;
  const latest = telemetry[telemetry.length - 1];
  const latestShockEvent = shockEvents[0];
  const sensorRows = telemetry.slice(-100).reverse();
  const mkt = calculateMkt(telemetry.slice(-100));
  const vibrationDose = calculateVibrationDose(telemetry.slice(-100));
  const windowEnd = Date.parse(latest?.recorded_at);
  const windowStart = windowEnd - windowMinutes * 60_000;
  const chartData = telemetry
    .map((item) => ({
      time: Date.parse(item.recorded_at),
      temperature: item.temperature_c == null ? null : Number(item.temperature_c),
      vibration: item.vibration_rms == null ? null : Number(item.vibration_rms),
    }))
    .filter((item) => item.time >= windowStart && item.time <= windowEnd);

  // Loading state
  if (loading) {
    return (
      <div className="loading-screen">
        <RefreshCw className="spin" size={24} />
        <p>Loading cold-chain dashboard...</p>
      </div>
    );
  }

  const selectedDevice = devices.find(
    (device) => device.id === selectedDeviceId,
  );
  return (
    <main className="dashboard">
      {/* Header */}

      <header className="topbar">
        <div>
          <p className="eyebrow">PHARMACEUTICAL LOGISTICS</p>

          <h1>Cold Chain Overview</h1>

          <p className="page-description">
            Monitor shipment conditions and operational alerts.
          </p>
        </div>

        <div className="topbar-actions">
          <div className="device-picker">
            <label htmlFor="device-select">Select Device</label>

            <select
              id="device-select"
              value={selectedDeviceId}
              disabled={devices.length === 0}
              onChange={(event) => {
                setLoading(true);
                setSelectedDeviceId(event.target.value);
              }}
            >
              {devices.length === 0 ? (
                <option value="">No registered devices</option>
              ) : (
                devices.map((device) => (
                  <option key={device.id} value={device.id}>
                    {device.device_name} ({device.node_id})
                  </option>
                ))
              )}
            </select>
          </div>

          <div
            className={`connection-pill ${
              selectedDevice?.status === "ONLINE" ? "online" : "offline"
            }`}
          >
            {selectedDevice?.status === "ONLINE" ? (
              <Wifi size={16} />
            ) : (
              <WifiOff size={16} />
            )}

            {selectedDevice?.status || "UNKNOWN"}
          </div>
        </div>
      </header>

      {/* Error message */}
      {error && (
        <div className="error-banner">
          <AlertTriangle size={18} />

          {error}

          <button onClick={loadDashboard}>Retry</button>
        </div>
      )}

      {/* Shipment statistics */}
      <section className="stats-grid">
        <StatCard
          title="Total Shipments"
          value={trips.total_trips}
          subtitle="All registered trips"
          icon={Package}
          variant="blue"
        />

        <StatCard
          title="Active Shipments"
          value={trips.active_trips}
          subtitle="Currently in transit"
          icon={Activity}
          variant="green"
        />

        <StatCard
          title="Completed"
          value={trips.completed_trips}
          subtitle="Completed trips"
          icon={CheckCircle2}
          variant="purple"
        />

        <StatCard
          title="Compromised"
          value={trips.compromised_trips}
          subtitle="Trips requiring review"
          icon={AlertTriangle}
          variant="red"
        />
      </section>

      {/* Live monitoring */}
      <section className="monitor-grid">
        <div className="panel telemetry-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">SENSOR MONITORING</p>

              <h2>Live Telemetry</h2>
            </div>

            <span className={`live-indicator ${connected ? "" : "offline"}`}>
              <span />
              {connected ? "LIVE" : "RECONNECTING"}
            </span>
          </div>

          <div className="reading-grid">
            {/* Temperature */}
            <div className="reading-card">
              <div className="reading-label">
                <Thermometer size={18} />
                Temperature
              </div>

              <h3>
                {latest?.temperature_c != null
                  ? `${Number(latest.temperature_c).toFixed(1)}°C`
                  : "--"}
              </h3>

              <span className="reading-range">Prototype range: 2–8°C</span>
            </div>

            {/* Vibration */}
            <div className="reading-card">
              <div className="reading-label">
                <Activity size={18} />
                Vibration
              </div>

              <h3>
                {latest?.vibration_rms != null
                  ? `${Number(latest.vibration_rms).toFixed(2)}g`
                  : "--"}
              </h3>

              <span className="reading-range">Prototype threshold: 2.5g</span>
            </div>
          </div>

          <div className="reading-footer">
            <Clock3 size={15} />
            Last reading: {formatTime(latest?.recorded_at)}
          </div>
        </div>

        {/* Incident summary */}
        <div className="panel incident-summary">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">ALERT MANAGEMENT</p>

              <h2>Incident Summary</h2>
            </div>

            <AlertTriangle size={21} />
          </div>

          <div className="incident-total">
            <strong>{incidents.active_incidents ?? 0}</strong>

            <span>Active incidents</span>
          </div>

          <div className="incident-breakdown">
            <div>
              <span className="severity-dot critical" />
              Critical
              <strong>{incidents.critical_incidents ?? 0}</strong>
            </div>

            <div>
              <span className="severity-dot high" />
              High
              <strong>{incidents.high_incidents ?? 0}</strong>
            </div>

            <div>
              <span className="severity-dot resolved" />
              Resolved
              <strong>{incidents.resolved_incidents ?? 0}</strong>
            </div>
          </div>
        </div>
      </section>

      {/* Shock interrupt history */}
      <section className="panel shock-interrupt-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">HISTORICAL TELEMETRY</p>

            <h2>Shock Interrupt History</h2>
          </div>

          <AlertTriangle size={21} />
        </div>

        <div className="shock-summary">
          <div>
            <span>Last recorded shock alert</span>
            <strong>
              {latestShockEvent
                ? formatDateTime(latestShockEvent.recorded_at)
                : shockLoading
                  ? "Loading..."
                  : shockError
                    ? "Unavailable"
                    : "No shock alerts recorded"}
            </strong>
          </div>

          <button
            type="button"
            className="shock-toggle"
            aria-expanded={shockExpanded}
            onClick={() => setShockExpanded((expanded) => !expanded)}
          >
            {shockExpanded ? "Show Less" : "Show More"}
          </button>
        </div>

        {shockError && (
          <div className="shock-error" role="alert">
            {shockError}
            <button type="button" onClick={loadShockEvents}>
              Retry
            </button>
          </div>
        )}

        {shockExpanded && (
          <div className="shock-history">
            <div className="shock-total">
              <span>Total recorded shock alerts</span>
              <strong>{shockCount}</strong>
            </div>

            {shockLoading ? (
              <div className="empty-state">Loading shock history...</div>
            ) : shockEvents.length > 0 ? (
              <ol className="shock-event-list">
                {shockEvents.map((event) => (
                  <li key={event.id}>
                    <time dateTime={event.recorded_at}>
                      {event.count} shock alert
                      {Number(event.count) === 1 ? "" : "s"} ·{" "}
                      {formatDateTime(event.recorded_at)}
                    </time>
                  </li>
                ))}
              </ol>
            ) : (
              <div className="empty-state">
                No shock alerts found in telemetry history.
              </div>
            )}
          </div>
        )}
      </section>

      {/* Sensor history */}
      <section className="panel chart-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">ENVIRONMENTAL HISTORY</p>

            <h2>Temperature and Vibration</h2>
          </div>

          <div className="chart-window" role="group" aria-label="Chart time frame">
            <span>Time frame</span>
            <div className="chart-stepper">
              <button type="button" aria-label="Decrease time frame" disabled={windowIndex === 0}
                onClick={() => setWindowIndex(i => Math.max(0, i - 1))}>−</button>
              <output aria-live="polite">{windowMinutes} min</output>
              <button type="button" aria-label="Increase time frame" disabled={windowIndex === chartWindows.length - 1}
                onClick={() => setWindowIndex(i => Math.min(chartWindows.length - 1, i + 1))}>+</button>
            </div>
          </div>
        </div>

        <div className="chart-container">
          {chartData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={chartData}>
                <defs>
                  <linearGradient
                    id="temperatureGradient"
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="0%" stopColor="#3b82f6" stopOpacity={0.25} />

                    <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
                  </linearGradient>
                </defs>

                <CartesianGrid vertical={false} strokeDasharray="3 5" stroke="#dce4ef" />

                <XAxis
                  dataKey="time"
                  type="number"
                  scale="time"
                  domain={[windowStart, windowEnd]}
                  ticks={Array.from({ length: 6 }, (_, i) => windowStart + i * (windowEnd - windowStart) / 5)}
                  tickFormatter={windowMinutes === 1 ? shortClock.format : formatTime}
                  tickLine={false}
                  minTickGap={22}
                  tick={{ fontSize: 12 }}
                  stroke="#94a3b8"
                />

                <YAxis
                  yAxisId="temperature"
                  unit="°C"
                  width={46}
                  tickLine={false}
                  axisLine={false}
                  domain={["auto", "auto"]}
                  tick={{ fontSize: 12 }}
                  stroke="#2563eb"
                />

                <YAxis yAxisId="vibration" orientation="right" unit="g" domain={[0, "auto"]}
                  width={54} tick={{ fontSize: 12 }} stroke="#0f766e" axisLine={false} tickLine={false} />
                <Tooltip labelFormatter={(time) => new Date(time).toLocaleString()} />
                <Legend iconType="plainline" wrapperStyle={{ fontSize: 12, paddingTop: 8 }} />

                {/* Prototype temperature limits */}
                <ReferenceLine
                  yAxisId="temperature"
                  y={2}
                  stroke="#16a34a"
                  strokeDasharray="5 5"
                  label={{
                    value: "Minimum 2°C",
                    position: "insideTopLeft",
                    fill: "#16a34a",
                    fontSize: 10,
                  }}
                />

                <ReferenceLine
                  yAxisId="temperature"
                  y={8}
                  stroke="#dc2626"
                  strokeDasharray="5 5"
                  label={{
                    value: "Maximum 8°C",
                    position: "insideTopLeft",
                    fill: "#dc2626",
                    fontSize: 10,
                  }}
                />

                <Area
                  yAxisId="temperature"
                  unit=" °C"
                  dot={chartData.length <= 12 ? { r: 2.5 } : false}
                  activeDot={{ r: 4 }}
                  isAnimationActive={false}
                  type="linear"
                  dataKey="temperature"
                  name="Temperature"
                  stroke="#3b82f6"
                  strokeWidth={2.5}
                  fill="url(#temperatureGradient)"
                  connectNulls={false}
                />
                <Line
                  yAxisId="vibration"
                  dataKey="vibration"
                  name="Vibration RMS"
                  unit=" g"
                  stroke="#0f766e"
                  strokeWidth={2}
                  dot={chartData.length <= 12 ? { r: 2.5 } : false}
                  activeDot={{ r: 4 }}
                  isAnimationActive={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          ) : (
            <div className="empty-state">No telemetry readings available.</div>
          )}
        </div>
      </section>

      {/* Recent incidents */}
      <section className="panel incidents-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">RECENT EVENTS</p>

            <h2>Recent Incidents</h2>
          </div>

          <span className="table-count">{recentIncidents.length} records</span>
        </div>

        <div className="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Incident</th>
                <th>Shipment</th>
                <th>Severity</th>
                <th>Status</th>
                <th>Time</th>
              </tr>
            </thead>

            <tbody>
              {recentIncidents.map((incident) => (
                <tr key={incident.id}>
                  <td>
                    <strong>{incident.incident_type}</strong>

                    <span className="table-description">
                      {incident.description}
                    </span>
                  </td>

                  <td>{incident.trip_code || `Trip #${incident.trip_id}`}</td>

                  <td>
                    <span
                      className={`severity-badge ${
                        incident.severity?.toLowerCase() || ""
                      }`}
                    >
                      {incident.severity || "N/A"}
                    </span>
                  </td>

                  <td>
                    <span className="status-text">
                      {incident.status || "N/A"}
                    </span>
                  </td>

                  <td>{formatTime(incident.created_at)}</td>
                </tr>
              ))}

              {recentIncidents.length === 0 && (
                <tr>
                  <td colSpan="5" className="empty-state">
                    No incidents found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Shipment details */}
      <section className="panel shipments-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">SHIPMENT MANAGEMENT</p>

            <h2>Shipment Details</h2>
          </div>

          <Package size={21} />
        </div>

        {tripRecords.length > 0 ? (
          <div className="shipment-list">
            {tripRecords.map((trip) => {
              const complianceClass =
                trip.compliance_status === "COMPLIANT"
                  ? "compliance-ok"
                  : trip.compliance_status === "EXCURSION_COMPROMISED"
                    ? "compliance-warning"
                    : "compliance-neutral";

              return (
                <div className="shipment-card" key={trip.id}>
                  <div className="shipment-header">
                    <div>
                      <span className="shipment-code">{trip.trip_code}</span>

                      <h3>{trip.shipment_name}</h3>
                    </div>

                    <span
                      className={`shipment-status ${
                        trip.lifecycle_status === "COMPLETED"
                          ? "completed"
                          : "active"
                      }`}
                    >
                      {trip.lifecycle_status || "UNKNOWN"}
                    </span>
                  </div>

                  <div className="shipment-route">
                    <div>
                      <span>ORIGIN</span>
                      <strong>{trip.origin || "N/A"}</strong>
                    </div>

                    <div className="route-line">→</div>

                    <div>
                      <span>DESTINATION</span>
                      <strong>{trip.destination || "N/A"}</strong>
                    </div>
                  </div>

                  <div className="shipment-meta">
                    <div>
                      <span>Assigned Device</span>

                      <strong>{trip.node_id || "N/A"}</strong>
                    </div>

                    <div>
                      <span>Compliance</span>

                      <strong className={complianceClass}>
                        {trip.compliance_status || "N/A"}
                      </strong>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty-state">No shipment records found.</div>
        )}
      </section>

      {/* Current MKT and vibration */}
      <section className="panel sensor-summary-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">CURRENT SENSOR VALUES</p>

            <h2>MKT and Vibration Dose</h2>
          </div>
        </div>

        <div className="reading-grid">
          <div className="reading-card">
            <div className="reading-label">
              <Thermometer size={18} />
              Mean Kinetic Temperature (MKT)
            </div>

            <h3>{formatReading(mkt.value, 2, " °C")}</h3>

            <span className="reading-range">
              Calculated from {mkt.sampleCount} of the latest 100 readings
            </span>
          </div>

          <div className="reading-card">
            <div className="reading-label">
              <Activity size={18} />
              Vibration Dose
            </div>

            <h3>{formatReading(vibrationDose.value, 3, " g·s^(1/4)")}</h3>

            <span className="reading-range">
              {vibrationDose.intervalCount > 0
                ? `Calculated from ${vibrationDose.intervalCount} intervals in the latest 100 readings`
                : "Waiting for at least two valid readings"}
            </span>
          </div>
        </div>
      </section>

      {/* Latest sensor readings */}
      <section className="panel incidents-panel sensor-history-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">LIVE SENSOR DATA</p>

            <h2>Latest Readings</h2>
          </div>

          <span className="table-count">
            Showing {sensorRows.length} of 100 readings
          </span>
        </div>

        <div className="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Recorded At</th>
                <th>Device</th>
                <th>Temperature</th>
                <th>Humidity</th>
                <th>Vibration</th>
                <th>Dew Point</th>
                <th>Battery</th>
                <th>Status</th>
                <th>Anomaly Cause</th>
              </tr>
            </thead>

            <tbody>
              {sensorRows.map((reading, displayIndex) => {
                const hasAlert =
                  reading.ml_anomaly_flag || Number(reading.alert_flags) > 0;
                const status = reading.ml_anomaly_flag
                  ? "Anomaly"
                  : hasAlert
                    ? "Alert"
                    : "Normal";
                const anomalyCauseCode =
                  (Number(reading.alert_flags || 0) >> anomalyCauseShift) &
                  anomalyCauseMask;
                const recordedCause = anomalyCauseLabels[anomalyCauseCode];
                const estimatedCause =
                  reading.ml_anomaly_flag && !recordedCause
                    ? estimateAnomalyCause(
                        telemetry,
                        telemetry.length - 1 - displayIndex,
                      )
                    : null;
                const anomalyCause = !reading.ml_anomaly_flag
                  ? "--"
                  : recordedCause ||
                    (estimatedCause
                      ? `Estimated: ${estimatedCause}`
                      : "Insufficient history");

                return (
                  <tr key={reading.id}>
                    <td>{formatDateTime(reading.recorded_at)}</td>
                    <td>{reading.node_id}</td>
                    <td>{formatReading(reading.temperature_c, 2, " °C")}</td>
                    <td>{formatReading(reading.humidity_pct, 1, " %")}</td>
                    <td>{formatReading(reading.vibration_rms, 3, " g")}</td>
                    <td>{formatReading(reading.dew_point_c, 2, " °C")}</td>
                    <td>{formatReading(reading.battery_pct, 0, " %")}</td>
                    <td>
                      <span
                        className={`sensor-status ${
                          hasAlert ? "alert" : "normal"
                        }`}
                      >
                        {status}
                      </span>
                    </td>
                    <td
                      title={
                        estimatedCause
                          ? "Estimated from the preceding normal readings"
                          : undefined
                      }
                    >
                      {anomalyCause}
                    </td>
                  </tr>
                );
              })}

              {sensorRows.length === 0 && (
                <tr>
                  <td colSpan="9" className="empty-state">
                    No sensor readings available for this device.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Footer */}
      <footer className="dashboard-footer">
        <span>Cold Chain Monitoring System</span>
        <span>Rule-based prototype monitoring</span>
      </footer>
    </main>
  );
}

export default Dashboard;
