#include <Arduino.h>
#include <Wire.h>
#include <LittleFS.h>
#include <unity.h>
#include <ArduinoJson.h>
#include <time.h>
#include <HTTPClient.h>

#include "config.h"
#include "sensor_manager.h"
#include "math_engine.h"
#include "anomaly_detector.h"
#include "storage_manager.h"
#include "wifi_client.h"

#include "soc/soc.h"
#include "soc/rtc_cntl_reg.h"

// --- Hotspot & Server Configuration ---
const char* HOTSPOT_SSID = "Ubuntu-ESP-Net";
const char* HOTSPOT_PASSWORD = "password123";
const char* TARGET_SERVER_URL = "http://10.42.0.1:5000/api/v1/telemetry/batch";
// sudo nmcli device wifi hotspot ifname wlo1 ssid Ubuntu-ESP-Net password "password123"
// to turn laptop hotspot

static const int SAMPLE_COUNT = 20;
static const unsigned long SAMPLE_INTERVAL_MS = 1000;
static const int VIBRATION_SAMPLES = 50;

SensorManager sensorManager;
MathEngine mathEngine;
AnomalyDetector mlEngine;
StorageManager storageManager;
WiFiUplink wifiUplink;

void setUp(void) {}
void tearDown(void) {}

void test_poll_infer_store_and_verify(void)
{
    // 1. Connect to Wi-Fi and Sync Time
    Serial.println("\n--- CONNECTING TO WIFI & SYNCING TIME ---");
    TEST_ASSERT_TRUE_MESSAGE(wifiUplink.begin(HOTSPOT_SSID, HOTSPOT_PASSWORD), "WiFi connection failed");
    
    configTime(19800, 0, "pool.ntp.org"); // 19800 seconds = IST (GMT+5:30)
    struct tm timeinfo;
    unsigned long ntp_start = millis();
    bool ntp_synced = false;

    while (millis() - ntp_start < 3000) {
        if (getLocalTime(&timeinfo, 200)) {
            ntp_synced = true;
            break;
        }
        Serial.print(".");
        delay(100);
    }
    Serial.println();

    if (!ntp_synced) {
        Serial.println("NTP sync skipped (no internet on local hotspot). Using fallback timestamp.");
    }
    Serial.println(" Time Synchronized!");

    // 2. Initialize Storage & Erase Old Data
    TEST_ASSERT_TRUE_MESSAGE(storageManager.begin(), "StorageManager initialization failed");
    storageManager.commitSync(); 

    // 3. Initialize Hardware & ML
    Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
    TEST_ASSERT_TRUE_MESSAGE(sensorManager.begin(PIN_LIS3DH_INT), "Sensor initialization failed");
    TEST_ASSERT_TRUE_MESSAGE(mlEngine.begin(), "Anomaly detector initialization failed");

    float temp_init, hum_init;
    if (sensorManager.readClimate(temp_init, hum_init)) {
        mathEngine.updateGradient(temp_init, millis());
    }

    Serial.println("\n--- COLLECTING 20 READINGS ---");

    // 4. Polling Loop
    for (int i = 0; i < SAMPLE_COUNT; i++)
    {
        float temp, hum;
        TEST_ASSERT_TRUE_MESSAGE(sensorManager.readClimate(temp, hum), "SHT4x reading failed");

        uint32_t current_millis = millis();
        time_t current_unix_time;
        time(&current_unix_time); // Grab the real-world UNIX epoch

        float grad = mathEngine.updateGradient(temp, current_millis);
        float vib_rms = sensorManager.readVibrationBurstRMS(VIBRATION_SAMPLES);
        float dew = mathEngine.calculateDewPoint(temp, hum);
        float current_mkt = mathEngine.updateMKT(temp, current_millis);

        MLInference inf_result;
        bool ml_status = mlEngine.evaluateConditions(temp, grad, hum, vib_rms, dew, inf_result);
        TEST_ASSERT_TRUE_MESSAGE(ml_status, "ML evaluation failed");

        uint8_t alert_bitmask = 0;
        if (inf_result.anomaly_flag) {
            alert_bitmask |= (1 << 0);
        }
        if (temp > THRESHOLD_TEMP_MAX_C || temp < THRESHOLD_TEMP_MIN_C) {
            alert_bitmask |= (1 << 1);
        }

        CompactLogRecord record;
        memset(&record, 0, sizeof(CompactLogRecord));
        record.timestamp = (uint32_t)current_unix_time; 
        record.temperature = temp;
        record.humidity = hum;
        record.vibration_rms = vib_rms;
        record.mkt = current_mkt;
        record.alerts = alert_bitmask;

        TEST_ASSERT_TRUE_MESSAGE(storageManager.saveRecord(*(const struct CompactLogRecord *)&record), "Failed to save record");
        Serial.printf("Sample %d/20 stored. (Temp: %.2fC, Alerts: 0x%02X)\n", i + 1, temp, alert_bitmask);

        if (i < SAMPLE_COUNT - 1) delay(SAMPLE_INTERVAL_MS);
    }

    Serial.println("\n--- VERIFYING STORED DATA FROM LITTLEFS ---");

    CompactLogRecord read_buffer[SAMPLE_COUNT];
    size_t retrieved_count = 0;

    TEST_ASSERT_TRUE_MESSAGE(storageManager.readBatch((struct CompactLogRecord *)read_buffer, SAMPLE_COUNT, retrieved_count), "Read batch failed");
    TEST_ASSERT_EQUAL_INT_MESSAGE(SAMPLE_COUNT, retrieved_count, "Did not retrieve exactly 20 records");

    // 5. Initialize JSON Document for Cloud Schema
    JsonDocument doc;
    doc["node_id"] = "ESP32_NODE_001";
    doc["trip_id"] = "TRIP_4920A";
    
    time_t sync_unix_time;
    time(&sync_unix_time);
    doc["sync_timestamp"] = (uint32_t)sync_unix_time; // Set to actual time instead of millis()
    
    doc["record_count"] = retrieved_count;
    JsonArray recordsArray = doc["records"].to<JsonArray>();

    for (size_t i = 0; i < retrieved_count; i++)
    {
        JsonObject recordObj = recordsArray.add<JsonObject>();
        recordObj["timestamp"] = read_buffer[i].timestamp;
        recordObj["temperature"] = serialized(String(read_buffer[i].temperature, 2));
        recordObj["humidity"] = serialized(String(read_buffer[i].humidity, 2));
        recordObj["vibration_rms"] = serialized(String(read_buffer[i].vibration_rms, 4));
        recordObj["mkt"] = serialized(String(read_buffer[i].mkt, 2));
        recordObj["alerts"] = read_buffer[i].alerts;
    }

    Serial.println("\n--- RECONSTRUCTED CLOUD JSON PAYLOAD ---");
    String outputJson;
    serializeJson(doc, outputJson);
    Serial.println(outputJson);

    // 6. Transmit the raw JSON string via HTTP POST
    Serial.println("\n--- TRANSMITTING TO LAPTOP VIA WIFI ---");
    HTTPClient http;
    http.begin(TARGET_SERVER_URL);
    http.addHeader("Content-Type", "application/json");
    
    int httpResponseCode = http.POST(outputJson);
    
    if (httpResponseCode > 0) {
        Serial.printf("HTTP POST Success, Response Code: %d\n", httpResponseCode);
        Serial.println("Server Reply: " + http.getString());
    } else {
        Serial.printf("HTTP POST Failed, Error: %s\n", http.errorToString(httpResponseCode).c_str());
    }
    
    http.end();
    TEST_ASSERT_TRUE_MESSAGE(httpResponseCode == 200 || httpResponseCode == 201, "Server rejected the payload or connection failed");
}

void setup()
{
    WRITE_PERI_REG(RTC_CNTL_BROWN_OUT_REG, 0);
    Serial.begin(115200);
    delay(2000); 
    
    Serial.println("\n--- STARTING TEST ---");
    
    UNITY_BEGIN();
    RUN_TEST(test_poll_infer_store_and_verify);
    UNITY_END();
}

void loop() {}