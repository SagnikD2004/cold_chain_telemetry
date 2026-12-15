#include <Arduino.h>
#include "types.h"
#include "config.h"
#include "secrets.h"
#include "wifi_client.h"
#include "storage_manager.h"
#include "ble_beacon.h"

constexpr uint8_t ML_CAUSE_FEATURE_MASK = 0x07;
constexpr uint8_t ML_CAUSE_FEATURE_SHIFT = 4;

extern QueueHandle_t telemetryQueue;
extern StorageManager storageManager;
extern BLEBeacon bleBeacon;

extern bool attemptBatchSyncUplink(const char *, const char *, const char *, const char *, const char *, StorageManager &);

void core0_comms_task(void *pvParameters)
{
    uint8_t seq_counter = 0;
    uint32_t last_sync_time = millis();

    while (true)
    {
        TelemetryPacket packet;
        bool packet_received = false;

        if (xQueueReceive(telemetryQueue, &packet, pdMS_TO_TICKS(1000)) == pdTRUE)
        {
            packet_received = true;

            BLEPayload ble_frame;
            ble_frame.company_id = BLE_COMPANY_ID;
            ble_frame.temp_x100 = (int16_t)(packet.metrics.temperature * 100);
            ble_frame.hum_x100 = (uint16_t)(packet.metrics.humidity * 100);
            ble_frame.vibe_rms_x1000 = (uint16_t)(packet.metrics.vibration_rms * 1000);
            ble_frame.battery_pct = packet.diagnostics.battery_pct;

            uint8_t alert_mask = 0;
            if (packet.alerts.temp_breach)
                alert_mask |= (1 << 0);
            if (packet.alerts.shock_detected)
                alert_mask |= (1 << 1);
            if (packet.ml_inference.anomaly_flag)
                alert_mask |= (1 << 2);
            if (packet.alerts.door_open)
                alert_mask |= (1 << 3);
            ble_frame.alert_flags = alert_mask;
            ble_frame.seq_counter = seq_counter++;

            bleBeacon.updateAdvertisement(ble_frame);

            if (alert_mask > 0)
            {
                bleBeacon.start();
                g_ble_alert_counter.fetch_add(1);
            }
            else
            {
                bleBeacon.stop();
            }

            CompactLogRecord compact;
            compact.timestamp = packet.timestamp;
            compact.temperature = (int16_t)(packet.metrics.temperature * 100);
            compact.humidity = (uint16_t)(packet.metrics.humidity * 100);
            compact.dew_point = (int16_t)(packet.metrics.dew_point * 100);
            compact.temp_gradient = (int16_t)(packet.metrics.temp_gradient * 100);
            compact.vibration_rms = (uint16_t)(packet.metrics.vibration_rms * 1000);
            uint8_t telemetry_alert_mask = alert_mask;
            if (packet.ml_inference.anomaly_flag)
            {
                telemetry_alert_mask |=
                    (packet.ml_inference.anomaly_feature & ML_CAUSE_FEATURE_MASK)
                    << ML_CAUSE_FEATURE_SHIFT;
            }
            compact.alert_flags = telemetry_alert_mask;
            compact.interrupt_flags = packet.interrupt_flags;

            storageManager.saveRecord(compact);
        }

        if ((millis() - last_sync_time) >= 120000)
        {
            const char *n_id = packet_received ? packet.node_id : DEVICE_NODE_ID;
            const char *t_id = packet_received ? packet.trip_id : DEFAULT_TRIP_ID;

            attemptBatchSyncUplink(WIFI_SSID, WIFI_PASSWORD, API_BATCH_URL, n_id, t_id, storageManager);

            last_sync_time = millis();
        }
    }
}