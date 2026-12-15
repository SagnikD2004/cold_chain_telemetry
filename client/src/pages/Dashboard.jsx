import { useCallback, useEffect, useState } from "react";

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
  const [windowIndex, setWindowIndex] = useState(1);
  const windowMinutes = chartWindows[windowIndex];
  const [tripRecords, setTripRecords] = useState([]);

  const [connected, setConnected] = useState(socket.connected);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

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
      setLoading(false);
      return;
    }

    try {
      setError("");

      const selectedDevice = devices.find(
        (device) => device.id === selectedDeviceId,
      );

      if (!selectedDevice) return;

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
  }, [selectedDeviceId, devices]);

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
  }, [selectedDeviceId, devices, loadDashboard]);

  // Fetch dashboard whenever the selected device changes
  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  // Dashboard summary data
  const trips = summary?.trips || {};
  const incidents = summary?.incidents || {};

  const recentIncidents = summary?.recent_incidents || [];

  const latest = telemetry[telemetry.length - 1];
  const sensorRows = telemetry.slice(-100).reverse();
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

            <h2>MKT and Vibration</h2>
          </div>
        </div>

        <div className="reading-grid">
          <div className="reading-card">
            <div className="reading-label">
              <Thermometer size={18} />
              Mean Kinetic Temperature (MKT)
            </div>

            <h3>{formatReading(latest?.mkt_c, 2, " °C")}</h3>

            <span className="reading-range">
              Last reading: {formatTime(latest?.recorded_at)}
            </span>
          </div>

          <div className="reading-card">
            <div className="reading-label">
              <Activity size={18} />
              Vibration
            </div>

            <h3>{formatReading(latest?.vibration_rms, 3, " g")}</h3>

            <span className="reading-range">
              Last reading: {formatTime(latest?.recorded_at)}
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
              </tr>
            </thead>

            <tbody>
              {sensorRows.map((reading) => {
                const hasAlert =
                  reading.ml_anomaly_flag || Number(reading.alert_flags) > 0;
                const status = reading.ml_anomaly_flag
                  ? "Anomaly"
                  : hasAlert
                    ? "Alert"
                    : "Normal";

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
                  </tr>
                );
              })}

              {sensorRows.length === 0 && (
                <tr>
                  <td colSpan="8" className="empty-state">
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
