#pragma once
#include "types.h"
#include <stddef.h>
#include <atomic>

extern std::atomic<uint16_t> g_ble_alert_counter;
extern std::atomic<uint16_t> g_shock_interrupt_counter;
extern std::atomic<uint16_t> g_door_open_counter;
extern std::atomic<uint8_t>  g_latched_breach;

class WiFiUplink {
public:
    bool begin(const char* ssid, const char* password);
    bool isConnected();

    bool postRealtime(const TelemetryPacket& packet);
    
    bool postBatchSync(const CompactLogRecord* records, size_t count, const char* node_id, const char* trip_id);
    
    static bool syncTimeFromGateway(const char* ssid, const char* pass, const char* time_url);
};
