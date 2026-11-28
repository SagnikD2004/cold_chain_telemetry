#include "wifi_client.h"
#include "storage_manager.h"
#include <WiFi.h>
#include <HTTPClient.h>
#include <LittleFS.h>
#include <sys/time.h>
#include "soc/soc.h"
#include "soc/rtc_cntl_reg.h"
#include <ESPmDNS.h>

#pragma pack(push, 1)
struct BatchTxPayload
{
    BatchHeader header;
    CompactLogRecord records[500];
};
#pragma pack(pop)

std::atomic<uint16_t> g_ble_alert_counter{0};
std::atomic<uint16_t> g_shock_interrupt_counter{0};
std::atomic<uint16_t> g_door_open_counter{0};
std::atomic<uint8_t> g_latched_breach{0};

bool WiFiUplink::syncTimeFromGateway(const char *ssid, const char *pass, const char *time_url)
{
    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    delay(200);

    WiFi.persistent(false);
    WiFi.setAutoReconnect(false);
    WiFi.mode(WIFI_STA);
    WiFi.begin(ssid, pass);
    WiFi.setTxPower(WIFI_POWER_8_5dBm);
    unsigned long start = millis();
    while (WiFi.status() != WL_CONNECTED && (millis() - start < 15000))
    {
        delay(250);
    }

    if (WiFi.status() != WL_CONNECTED)
    {
        Serial.printf("[TIME] WiFi connect failed (status %d)\n", WiFi.status());
        WiFi.disconnect(true);
        WiFi.mode(WIFI_OFF);
        return false;
    }

    HTTPClient http;
    http.begin(time_url);
    http.setTimeout(5000);
    int code = http.GET();

    bool synced = false;
    if (code == 200)
    {
        time_t epoch = strtoul(http.getString().c_str(), nullptr, 10);
        if (epoch > 1700000000)
        {
            struct timeval tv = {.tv_sec = epoch, .tv_usec = 0};
            settimeofday(&tv, nullptr);
            Serial.printf("[TIME] Synced Unix epoch: %lu\n", (unsigned long)epoch);
            synced = true;
        }
    }
    else
    {
        Serial.printf("[TIME] GET failed (HTTP %d)\n", code);
    }

    http.end();
    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    return synced;
}

bool attemptBatchSyncUplink(
    const char *ssid,
    const char *pass,
    const char *target_url,
    const char *node_id,
    const char *trip_id,
    StorageManager &storage)
{
    static BatchTxPayload tx_buf; // ~8 KB in .bss, zero heap allocation
    constexpr size_t MAX_BATCH = sizeof(tx_buf.records) / sizeof(tx_buf.records[0]);

    size_t count = 0;
    if (!storage.readBatch(tx_buf.records, MAX_BATCH, count) || count == 0)
    {
        return false;
    }

    Serial.printf("[WIFI] Starting batch sync (%u records)...\n", count);

    WiFi.mode(WIFI_STA);
    WiFi.setTxPower(WIFI_POWER_8_5dBm);
    WiFi.begin(ssid, pass);

    unsigned long start_attempt = millis();
    while (WiFi.status() != WL_CONNECTED && (millis() - start_attempt < 15000))
    {
        delay(200);
    }

    if (WiFi.status() != WL_CONNECTED)
    {
        WiFi.disconnect(true);
        WiFi.mode(WIFI_OFF);
        return false;
    }

    // MDNS.begin("esp32-node");
    // IPAddress serverIP = MDNS.queryHost("sagnik-Linux");
    // MDNS.end();

    String resolved_url = "http://47.30.55.67:8000/api/telemetry";
    
    memset(&tx_buf.header, 0, sizeof(BatchHeader));
    strncpy(tx_buf.header.node_id, node_id, sizeof(tx_buf.header.node_id) - 1);
    strncpy(tx_buf.header.trip_id, trip_id, sizeof(tx_buf.header.trip_id) - 1);

    time_t now;
    time(&now);

    uint16_t sent_ble = g_ble_alert_counter.load();
    uint16_t sent_shock = g_shock_interrupt_counter.load();
    uint16_t sent_door = g_door_open_counter.load();

    tx_buf.header.ble_alert_count = sent_ble;
    tx_buf.header.shock_event_count = sent_shock;
    tx_buf.header.door_open_count = sent_door;
    tx_buf.header.latched_status = g_latched_breach.load();
    tx_buf.header.sync_timestamp = (uint32_t)now;
    tx_buf.header.record_count = (uint16_t)count;
    tx_buf.header.ble_alert_count = sent_ble;
    tx_buf.header.shock_event_count = sent_shock;
    tx_buf.header.door_open_count = sent_door;
    tx_buf.header.battery_pct = 95;
    tx_buf.header.latched_status = g_latched_breach;

    size_t total_payload_len = sizeof(BatchHeader) + (count * sizeof(CompactLogRecord));

    HTTPClient http;
    http.begin(resolved_url);
    http.addHeader("Content-Type", "application/octet-stream");

    Serial.printf("[DEBUG] WiFi status=%d, LocalIP=%s\n", WiFi.status(), WiFi.localIP().toString().c_str());
    Serial.printf("[DEBUG] POST URL=%s\n", resolved_url.c_str()); // or target_url

    int httpCode = http.POST(reinterpret_cast<uint8_t *>(&tx_buf), total_payload_len);

    bool acknowledged = (httpCode == 200 || httpCode == 201);
    if (acknowledged)
    {
        storage.commitBatch(count);
        g_ble_alert_counter.fetch_sub(sent_ble);
        g_shock_interrupt_counter.fetch_sub(sent_shock);
        g_door_open_counter.fetch_sub(sent_door);
    }

    Serial.printf("[WIFI] Sync %s (HTTP %d, %u records)\n", acknowledged ? "OK" : "FAIL", httpCode, count);

    if (time(nullptr) < 1700000000) // Only re-sync if clock is still unset (or remove `if` to always correct drift)
    {
        HTTPClient timeHttp;
        timeHttp.begin("http://10.238.213.166:8000/api/time");
        timeHttp.setTimeout(3000);
        if (timeHttp.GET() == 200)
        {
            time_t epoch = strtoul(timeHttp.getString().c_str(), nullptr, 10);
            if (epoch > 1700000000)
            {
                struct timeval tv = {.tv_sec = epoch, .tv_usec = 0};
                settimeofday(&tv, nullptr);
                Serial.printf("[TIME] Synced Unix epoch: %lu\n", (unsigned long)epoch);
            }
        }
        timeHttp.end();
    }

    http.end();
    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    return acknowledged;
}