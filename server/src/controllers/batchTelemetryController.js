const HEADER_SIZE = 46;
const RECORD_SIZE = 16;

function ingestTelemetryBatch(req, res) {
  const buf = req.body;

  if (!Buffer.isBuffer(buf) || buf.length < HEADER_SIZE) {
    return res.status(400).json({ error: "Payload too small for BatchHeader" });
  }

  // 1. Parse 46-byte BatchHeader
  const header = {
    node_id: buf.toString("utf8", 0, 16).replace(/\0/g, ""),
    trip_id: buf.toString("utf8", 16, 32).replace(/\0/g, ""),
    sync_timestamp: buf.readUInt32LE(32),
    record_count: buf.readUInt16LE(36),
    ble_alert_count: buf.readUInt16LE(38),
    shock_event_count: buf.readUInt16LE(40),
    door_open_count: buf.readUInt16LE(42),
    battery_pct: buf.readUInt8(44),
    latched_status: buf.readUInt8(45),
  };

  const expectedLen = HEADER_SIZE + header.record_count * RECORD_SIZE;
  if (buf.length < expectedLen) {
    return res.status(400).json({
      error: "Incomplete batch payload",
      expected_bytes: expectedLen,
      received_bytes: buf.length,
    });
  }

  // 2. Parse N x 16-byte CompactLogRecord entries
  const records = [];
  let offset = HEADER_SIZE;

  for (let i = 0; i < header.record_count; i++) {
    const alertFlags = buf.readUInt8(offset + 14);
    const interruptFlags = buf.readUInt8(offset + 15);

    records.push({
      timestamp: buf.readUInt32LE(offset),
      temperature_c: buf.readInt16LE(offset + 4) / 100,
      humidity_pct: buf.readUInt16LE(offset + 6) / 100,
      dew_point_c: buf.readInt16LE(offset + 8) / 100,
      temp_gradient_c_s: buf.readInt16LE(offset + 10) / 100,
      vibration_rms_g: buf.readUInt16LE(offset + 12) / 1000,
      alert_flags: alertFlags,
      alerts: {
        temp_breach: Boolean(alertFlags & 0x01),
        shock_detected: Boolean(alertFlags & 0x02),
        ml_anomaly: Boolean(alertFlags & 0x04),
        door_open: Boolean(alertFlags & 0x08),
        ml_excursion_type: (alertFlags >> 4) & 0x0f,
      },
      interrupt_flags: interruptFlags,
      interrupts: {
        door_isr: Boolean(interruptFlags & 0x08),
      },
    });

    offset += RECORD_SIZE;
  }

  const payload = { header, records };

  console.log(
    `[BATCH] ${header.node_id} (${header.trip_id}) | ${records.length} records | ` +
      `Shocks: ${header.shock_event_count}, Doors: ${header.door_open_count}, ` +
      `BLE: ${header.ble_alert_count}, Latched: ${header.latched_status}`
  );
  console.log(JSON.stringify(payload, null, 2));

  // Return 200 so ESP32 commits the batch and subtracts counters
  res.status(200).json({ status: "ok", received_records: records.length });
}

module.exports = { ingestTelemetryBatch };
