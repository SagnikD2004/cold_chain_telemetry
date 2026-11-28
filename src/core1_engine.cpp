#include <Arduino.h>
#include "types.h"
#include "config.h"
#include "sensor_manager.h"
#include "math_engine.h"
#include "anomaly_detector.h"
#include "wifi_client.h"

extern SensorManager sensorManager;
extern MathEngine mathEngine;
extern AnomalyDetector mlEngine;
extern QueueHandle_t telemetryQueue;
extern SemaphoreHandle_t wakeSemaphore;

extern volatile bool shock_interrupt_triggered;
extern volatile bool door_interrupt_triggered;

void core1_sensing_task(void *pvParameters)
{
    TickType_t xFrequency = pdMS_TO_TICKS(INTERVAL_NOMINAL_MS);

    while (true)
    {
        bool shock_triggered = false;

        if (xSemaphoreTake(wakeSemaphore, xFrequency) == pdTRUE)
        {
            if (shock_interrupt_triggered)
            {
                Serial.printf("[%lu ms] [ISR-SHOCK] Triggered! PIN_LIS3DH_INT=%d\n",
                              millis(), digitalRead(PIN_LIS3DH_INT));
                shock_triggered = true;
                g_shock_interrupt_counter.fetch_add(1);
                shock_interrupt_triggered = false;

                vTaskDelay(pdMS_TO_TICKS(50)); // Let the tap vibration settle

                Serial.printf("[%lu ms] [ISR-SHOCK] Latch cleared. PIN_LIS3DH_INT=%d\n",
                              millis(), digitalRead(PIN_LIS3DH_INT));
            }
        }

        float temp, hum;
        if (!sensorManager.readClimate(temp, hum))
        {
            Serial.println("[I2C] Read failed (Error 263), resetting Wire bus...");
            Wire.end();
            vTaskDelay(pdMS_TO_TICKS(20));
            Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }

        uint32_t now_ms = millis();

        float rms = sensorManager.readVibrationBurstRMS(50);
        float dew = mathEngine.calculateDewPoint(temp, hum);
        float grad = mathEngine.updateGradient(temp, now_ms);

        TelemetryPacket packet = {};
        strncpy(packet.node_id, DEVICE_NODE_ID, sizeof(packet.node_id));
        strncpy(packet.trip_id, DEFAULT_TRIP_ID, sizeof(packet.trip_id));

        time_t now;
        time(&now);
        packet.timestamp = (now > 100000) ? (uint32_t)now : (millis() / 1000);

        packet.metrics = {temp, hum, dew, rms, grad};
        packet.diagnostics = {
            100,
            4.2f,
            SystemOperatingState::STATE_NORMAL_TRANSIT};

        mlEngine.evaluateConditions(temp, grad, hum, rms, dew, packet.ml_inference);

        packet.alerts.temp_breach = (temp < THRESHOLD_TEMP_MIN_C || temp > THRESHOLD_TEMP_MAX_C);
        packet.alerts.shock_detected = shock_triggered || (rms > THRESHOLD_VIB_RMS_ALERT_G);

        packet.interrupt_flags = 0;

        if (door_interrupt_triggered || digitalRead(DOOR_PIN) == LOW)
        {
            packet.alerts.door_open = true;
            packet.interrupt_flags |= 0x08;
            g_door_open_counter.fetch_add(1);
            door_interrupt_triggered = false;
        }
        else
        {
            packet.alerts.door_open = false;
        }

        packet.alerts.is_urgent = packet.ml_inference.anomaly_flag ||
                                  packet.alerts.temp_breach ||
                                  packet.alerts.shock_detected ||
                                  packet.alerts.door_open;

        if (packet.alerts.is_urgent)
        {
            xFrequency = pdMS_TO_TICKS(INTERVAL_EXCURSION_MS);
            g_latched_breach.store(1);
            if (packet.alerts.door_open)
            {
                packet.diagnostics.state = SystemOperatingState::STATE_DOOR_BREACH;
            }
            else
            {
                packet.diagnostics.state = SystemOperatingState::STATE_ACTIVE_EXCURSION;
            }
        }
        else
        {
            xFrequency = pdMS_TO_TICKS(INTERVAL_NOMINAL_MS);
            packet.diagnostics.state = SystemOperatingState::STATE_NORMAL_TRANSIT;
        }

        // Serial.println("[CORE1] Packet queued, returning to wait");
        xQueueSend(telemetryQueue, &packet, 0);
    }
}