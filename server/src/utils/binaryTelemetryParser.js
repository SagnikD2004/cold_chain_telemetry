const HEADER_SIZE = 46;
const RECORD_SIZE = 16;

/**
 * Parse an ESP32 binary telemetry batch payload (`BatchHeader` + N `CompactLogRecord` entries).
 * Matches `include/types.h` `#pragma pack(push, 1)` layout.
 */
function parseTelemetryBatch(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_SIZE) {
    const err = new Error("Payload too small for BatchHeader");
    err.statusCode = 400;
    throw err;
  }

  const header = {
    node_id: buf.toString("utf8", 0, 16).replace(/\0.*$/g, "").trim(),
    trip_id: buf.toString("utf8", 16, 32).replace(/\0.*$/g, "").trim(),
    sync_timestamp: buf.readUInt32LE(32),
    record_count: buf.readUInt16LE(36),
    ble_alert_count: buf.readUInt16LE(38),
    shock_event_count: buf.readUInt16LE(40),
    door_open_count: buf.readUInt16LE(42),
    battery_pct: buf.readUInt8(44),
    latched_status: buf.readUInt8(45),
  };

  if (!header.node_id) {
    const err = new Error("BatchHeader missing node_id");
    err.statusCode = 400;
    throw err;
  }

  const expectedLen = HEADER_SIZE + header.record_count * RECORD_SIZE;
  if (buf.length < expectedLen) {
    const err = new Error(
      `Incomplete batch payload (expected ${expectedLen} bytes, received ${buf.length})`,
    );
    err.statusCode = 400;
    throw err;
  }

  const records = [];
  let offset = HEADER_SIZE;

  for (let i = 0; i < header.record_count; i++) {
    const rawTs = buf.readUInt32LE(offset);
    const alertFlags = buf.readUInt8(offset + 14);
    const interruptFlags = buf.readUInt8(offset + 15);

    // If ESP32 RTC was not synced yet (< 2023-11-14), use server receipt time offset by index
    const recordedAt =
      rawTs >= 1700000000
        ? new Date(rawTs * 1000)
        : new Date(Date.now() - (header.record_count - 1 - i) * 1000);

    records.push({
      timestamp: rawTs,
      recorded_at: recordedAt.toISOString(),
      temperature_c: buf.readInt16LE(offset + 4) / 100,
      humidity_pct: buf.readUInt16LE(offset + 6) / 100,
      dew_point_c: buf.readInt16LE(offset + 8) / 100,
      temp_gradient_c_s: buf.readInt16LE(offset + 10) / 100,
      vibration_rms: buf.readUInt16LE(offset + 12) / 1000,
      alert_flags: alertFlags,
      ml_anomaly_flag: Boolean(alertFlags & 0x04),
      interrupt_flags: interruptFlags,
      seq_counter: i,
    });

    offset += RECORD_SIZE;
  }

  return { header, records };
}

module.exports = {
  HEADER_SIZE,
  RECORD_SIZE,
  parseTelemetryBatch,
};
