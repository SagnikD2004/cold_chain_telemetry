const pool = require("../config/db");
const { getIO } = require("../config/socket");
const { evaluateTelemetry } = require("../services/alertService");
const { parseTelemetryBatch } = require("../utils/binaryTelemetryParser");

/**
 * Evaluate alert rules and emit Socket.IO updates for a newly persisted telemetry row.
 */
async function emitTelemetryAndIncidents(savedTelemetry) {
  let incidents = [];
  let alertProcessingError = false;

  try {
    incidents = await evaluateTelemetry(savedTelemetry);
  } catch (alertError) {
    alertProcessingError = true;
    console.error("Alert evaluation error:", alertError);
  }

  try {
    const io = getIO();

    io.emit("telemetry:new", {
      success: true,
      telemetry: savedTelemetry,
    });

    for (const incident of incidents) {
      io.emit("incident:new", {
        success: true,
        incident,
      });
    }
  } catch (socketError) {
    console.error("Socket.IO emission error:", socketError.message);
  }

  return { incidents, alertProcessingError };
}

/**
 * Resolve an ESP32 string/numeric trip identifier to a trips.id (or null if none exists).
 */
async function resolveTripDbId(client, deviceId, rawTripId) {
  if (rawTripId) {
    if (/^\d+$/.test(rawTripId)) {
      const byId = await client.query(
        "SELECT id FROM trips WHERE id = $1 AND device_id = $2",
        [Number(rawTripId), deviceId],
      );
      if (byId.rowCount > 0) return byId.rows[0].id;
    }

    const byCode = await client.query(
      "SELECT id FROM trips WHERE trip_code = $1 AND device_id = $2",
      [rawTripId, deviceId],
    );
    if (byCode.rowCount > 0) return byCode.rows[0].id;
  }

  const activeTrip = await client.query(
    `SELECT id FROM trips
     WHERE device_id = $1 AND lifecycle_status = 'IN_PROGRESS'
     ORDER BY start_time DESC NULLS LAST, id DESC
     LIMIT 1`,
    [deviceId],
  );
  return activeTrip.rowCount > 0 ? activeTrip.rows[0].id : null;
}

/**
 * Ingest an ESP32 binary batch payload (Content-Type: application/octet-stream).
 */
async function ingestBinaryBatch(req, res) {
  let parsed;
  try {
    parsed = parseTelemetryBatch(req.body);
  } catch (parseErr) {
    return res.status(parseErr.statusCode || 400).json({
      success: false,
      message: parseErr.message,
    });
  }

  const { header, records } = parsed;
  const client = await pool.connect();
  const insertedRows = [];

  try {
    await client.query("BEGIN");

    const deviceResult = await client.query(
      `INSERT INTO devices (node_id, device_name, battery_pct, last_seen_at, status)
       VALUES ($1, $1, $2, NOW(), 'ONLINE')
       ON CONFLICT (node_id) DO UPDATE
         SET battery_pct = EXCLUDED.battery_pct,
             last_seen_at = NOW(),
             status = 'ONLINE'
       RETURNING id`,
      [header.node_id, header.battery_pct],
    );
    const deviceId = deviceResult.rows[0].id;
    const resolvedTripId = await resolveTripDbId(client, deviceId, header.trip_id);

    if (records.length > 0) {
      const insertResult = await client.query(
        `INSERT INTO telemetry_logs (
          node_id,
          trip_id,
          recorded_at,
          temperature_c,
          humidity_pct,
          mkt_c,
          dew_point_c,
          vibration_rms,
          battery_pct,
          ml_mse,
          ml_anomaly_flag,
          alert_flags,
          seq_counter
        )
        SELECT
          $1::varchar(100),
          $2::bigint,
          r.recorded_at,
          r.temperature_c,
          r.humidity_pct,
          NULL,
          r.dew_point_c,
          r.vibration_rms,
          $3::smallint,
          NULL,
          r.ml_anomaly_flag,
          r.alert_flags,
          r.seq_counter
        FROM UNNEST(
          $4::timestamptz[],
          $5::numeric[],
          $6::numeric[],
          $7::numeric[],
          $8::numeric[],
          $9::boolean[],
          $10::smallint[],
          $11::smallint[]
        ) AS r(
          recorded_at,
          temperature_c,
          humidity_pct,
          dew_point_c,
          vibration_rms,
          ml_anomaly_flag,
          alert_flags,
          seq_counter
        )
        ON CONFLICT (node_id, trip_id, recorded_at) DO NOTHING
        RETURNING *`,
        [
          header.node_id,
          resolvedTripId,
          header.battery_pct,
          records.map((r) => r.recorded_at),
          records.map((r) => r.temperature_c),
          records.map((r) => r.humidity_pct),
          records.map((r) => r.dew_point_c),
          records.map((r) => r.vibration_rms),
          records.map((r) => r.ml_anomaly_flag),
          records.map((r) => r.alert_flags),
          records.map((r) => r.seq_counter),
        ],
      );
      insertedRows.push(...insertResult.rows);
    }

    await client.query("COMMIT");
  } catch (dbErr) {
    await client.query("ROLLBACK");
    console.error("Binary telemetry batch ingestion error:", dbErr);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  } finally {
    client.release();
  }

  console.log(
    `[BATCH] ${header.node_id} (${header.trip_id}) | ${records.length} received, ` +
      `${insertedRows.length} stored | Shocks: ${header.shock_event_count}, ` +
      `Doors: ${header.door_open_count}, BLE: ${header.ble_alert_count}, Latched: ${header.latched_status}`,
  );

  // Acknowledge ESP32 immediately after DB commit; evaluate alerts & emit sockets in background
  res.status(201).json({
    success: true,
    status: "ok",
    received_records: records.length,
    inserted_records: insertedRows.length,
  });

  Promise.allSettled(insertedRows.map((row) => emitTelemetryAndIncidents(row))).catch(
    (err) => console.error("Background alert/socket error:", err),
  );
}

// Receive a single JSON telemetry reading or an ESP32 binary batch
const ingestTelemetry = async (req, res) => {
  if (Buffer.isBuffer(req.body)) {
    return ingestBinaryBatch(req, res);
  }

  try {
    const {
      node_id,
      trip_id,
      temperature_c,
      vibration_rms,
      recorded_at,
      seq_counter,
    } = req.body;

    // Validate required fields
    if (
      !node_id ||
      temperature_c === undefined ||
      temperature_c === null ||
      vibration_rms === undefined ||
      vibration_rms === null
    ) {
      return res.status(400).json({
        success: false,
        message: "node_id, temperature_c and vibration_rms are required",
      });
    }

    // Validate numeric readings
    if (
      !Number.isFinite(Number(temperature_c)) ||
      !Number.isFinite(Number(vibration_rms)) ||
      Number(vibration_rms) < 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid temperature or vibration value",
      });
    }

    // Validate timestamp
    const timestamp = recorded_at || new Date().toISOString();

    if (Number.isNaN(Date.parse(timestamp))) {
      return res.status(400).json({
        success: false,
        message: "Invalid recorded_at timestamp",
      });
    }

    // Verify device exists
    const deviceResult = await pool.query(
      "SELECT id FROM devices WHERE node_id = $1",
      [node_id],
    );

    if (deviceResult.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Device not found",
      });
    }

    // Verify trip if supplied
    if (trip_id !== undefined && trip_id !== null) {
      const tripResult = await pool.query(
        "SELECT id FROM trips WHERE id = $1 AND device_id = $2",
        [trip_id, deviceResult.rows[0].id],
      );

      if (tripResult.rowCount === 0) {
        return res.status(400).json({
          success: false,
          message: "Trip does not exist or is not assigned to this device",
        });
      }
    }

    // Store telemetry
    const result = await pool.query(
      `INSERT INTO telemetry_logs (
        node_id,
        trip_id,
        recorded_at,
        temperature_c,
        humidity_pct,
        mkt_c,
        dew_point_c,
        vibration_rms,
        battery_pct,
        ml_mse,
        ml_anomaly_flag,
        seq_counter
      )
      VALUES (
        $1, $2, $3, $4, NULL, NULL, NULL, $5, NULL, NULL, FALSE, $6
      )
      RETURNING *`,
      [
        node_id,
        trip_id || null,
        timestamp,
        Number(temperature_c),
        Number(vibration_rms),
        seq_counter ?? null,
      ],
    );

    const savedTelemetry = result.rows[0];
    const { incidents, alertProcessingError } =
      await emitTelemetryAndIncidents(savedTelemetry);

    return res.status(201).json({
      success: true,
      message: "Telemetry recorded successfully",
      telemetry: savedTelemetry,
      incidents,
      alert_processing: alertProcessingError ? "FAILED" : "COMPLETED",
    });
  } catch (error) {
    console.error("Telemetry ingestion error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

// Get telemetry history
const getTelemetryHistory = async (req, res) => {
  try {
    const { node_id, trip_id, limit = 100 } = req.query;

    const parsedLimit = Number(limit);

    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > 1000
    ) {
      return res.status(400).json({
        success: false,
        message: "Limit must be an integer between 1 and 1000",
      });
    }

    const conditions = [];
    const values = [];

    if (node_id) {
      values.push(node_id);
      conditions.push(`node_id = $${values.length}`);
    }

    if (trip_id) {
      if (!/^[1-9]\d*$/.test(trip_id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid trip_id",
        });
      }

      values.push(trip_id);
      conditions.push(`trip_id = $${values.length}`);
    }

    values.push(parsedLimit);

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const result = await pool.query(
      `SELECT *
       FROM telemetry_logs
       ${whereClause}
       ORDER BY recorded_at DESC
       LIMIT $${values.length}`,
      values,
    );

    return res.json({
      success: true,
      count: result.rowCount,
      telemetry: result.rows,
    });
  } catch (error) {
    console.error("Fetch telemetry history error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

// Get historical shock detections for a device
const getShockInterrupts = async (req, res) => {
  try {
    const { node_id } = req.params;

    if (!node_id) {
      return res.status(400).json({
        success: false,
        message: "node_id is required",
      });
    }

    const [countResult, eventsResult] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS count
         FROM telemetry_logs
         WHERE node_id = $1 AND (alert_flags & 2) <> 0`,
        [node_id],
      ),
      pool.query(
        `SELECT id, recorded_at, 1 AS count
         FROM telemetry_logs
         WHERE node_id = $1 AND (alert_flags & 2) <> 0
         ORDER BY recorded_at DESC, id DESC`,
        [node_id],
      ),
    ]);

    return res.json({
      success: true,
      count: Number(countResult.rows[0].count),
      events: eventsResult.rows,
    });
  } catch (error) {
    console.error("Fetch shock interrupt history error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

// Get latest telemetry for a device
const getLatestTelemetry = async (req, res) => {
  try {
    const { node_id } = req.params;

    const result = await pool.query(
      `SELECT *
       FROM telemetry_logs
       WHERE node_id = $1
       ORDER BY recorded_at DESC, id DESC
       LIMIT 1`,
      [node_id],
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: "No telemetry found for this device",
      });
    }

    return res.json({
      success: true,
      telemetry: result.rows[0],
    });
  } catch (error) {
    console.error("Fetch latest telemetry error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

module.exports = {
  ingestTelemetry,
  getTelemetryHistory,
  getShockInterrupts,
  getLatestTelemetry,
};
