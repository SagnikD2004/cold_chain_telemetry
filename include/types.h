#pragma once
#include <stdint.h> 

enum class SystemOperatingState : uint8_t {
    STATE_STABLE_CRUISE = 0, 
    STATE_NORMAL_TRANSIT,    
    STATE_ACTIVE_EXCURSION,  
    STATE_DOOR_BREACH        
};

struct TelemetryMetrics {
    float temperature;       
    float humidity;          
    float dew_point;         
    float vibration_rms;     
    float temp_gradient;     
};

struct Diagnostics {
    uint8_t battery_pct;        
    float battery_voltage;      
    SystemOperatingState state; 
};

struct MLInference {
    float reconstruction_mse; 
    bool anomaly_flag;        
    uint8_t anomaly_feature;
};

struct Alerts {
    bool is_urgent;      
    bool temp_breach;    
    bool shock_detected; 
    bool door_open;      // Added for reed switch
};

struct TelemetryPacket {
    char node_id[33];         
    char trip_id[33];         
    uint32_t timestamp;       
    TelemetryMetrics metrics; 
    Diagnostics diagnostics;  
    MLInference ml_inference; 
    Alerts alerts;            
    uint8_t interrupt_flags;  // Added to map to binary payload
};

#pragma pack(push, 1) 

// SECTION 1: BATCH ENVELOPE / HEADER (Sent once per Wi-Fi transmission)[cite: 1]
struct BatchHeader {
    char     node_id[16];           
    char     trip_id[16];           
    uint32_t sync_timestamp;        
    uint16_t record_count;          
    uint16_t ble_alert_count;       
    uint16_t shock_event_count;     
    uint16_t door_open_count;
    uint8_t  battery_pct;           
    uint8_t  latched_status;        
};

// SECTION 2: COMPACT LOG RECORD (Appended per sample interval)[cite: 1]
struct CompactLogRecord {
    uint32_t timestamp;
    int16_t  temperature;
    uint16_t humidity;
    int16_t  dew_point;
    int16_t  temp_gradient;
    uint16_t vibration_rms;
    uint8_t  alert_flags;
    uint8_t  interrupt_flags;
};

struct BLEPayload {
    uint16_t company_id;     
    int16_t temp_x100;       
    uint16_t hum_x100;       
    uint16_t vibe_rms_x1000; 
    uint8_t battery_pct;     
    uint8_t alert_flags;     
    uint8_t seq_counter;     
};
#pragma pack(pop) 