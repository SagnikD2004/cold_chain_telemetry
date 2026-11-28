#include <Arduino.h>
#include <Wire.h>
#include "esp_pm.h"
#include "esp_sleep.h"
#include "config.h"
#include "secrets.h"
#include "types.h"
#include "sensor_manager.h"
#include "math_engine.h"
#include "anomaly_detector.h"
#include "storage_manager.h"
#include "wifi_client.h"
#include "ble_beacon.h"

void core1_sensing_task(void *pvParameters);
void core0_comms_task(void *pvParameters);

SensorManager sensorManager;
MathEngine mathEngine;
AnomalyDetector mlEngine;
StorageManager storageManager;
BLEBeacon bleBeacon;

QueueHandle_t telemetryQueue;
SemaphoreHandle_t wakeSemaphore;

volatile bool shock_interrupt_triggered = false;
volatile bool door_interrupt_triggered = false;

void IRAM_ATTR lis3dh_shock_isr() {
    static TickType_t last_tick = 0;
    TickType_t now = xTaskGetTickCountFromISR();
    if ((now - last_tick) < pdMS_TO_TICKS(1000)) return;
    last_tick = now;
    shock_interrupt_triggered = true;
    BaseType_t xHigherPriorityTaskWoken = pdFALSE;
    xSemaphoreGiveFromISR(wakeSemaphore, &xHigherPriorityTaskWoken);
    if (xHigherPriorityTaskWoken == pdTRUE) {
        portYIELD_FROM_ISR();
    }
}

void IRAM_ATTR door_isr() {
    static TickType_t last_tick = 0;
    TickType_t now = xTaskGetTickCountFromISR();
    if ((now - last_tick) < pdMS_TO_TICKS(1000)) return;
    last_tick = now;
    door_interrupt_triggered = true;
    BaseType_t xHigherPriorityTaskWoken = pdFALSE;
    xSemaphoreGiveFromISR(wakeSemaphore, &xHigherPriorityTaskWoken);
    if (xHigherPriorityTaskWoken == pdTRUE) {
        portYIELD_FROM_ISR();
    }
}

void setup() {
    Serial.begin(115200);
    delay(500);
    
    telemetryQueue = xQueueCreate(30, sizeof(TelemetryPacket));
    wakeSemaphore = xSemaphoreCreateBinary();

    Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
    Wire.setTimeOut(100);

    sensorManager.begin(PIN_LIS3DH_INT, DOOR_PIN);
    storageManager.begin();
    bleBeacon.begin();
    mlEngine.begin();

    pinMode(PIN_LIS3DH_INT, INPUT_PULLDOWN);
    attachInterrupt(digitalPinToInterrupt(PIN_LIS3DH_INT), lis3dh_shock_isr, RISING);
    
    pinMode(DOOR_PIN, INPUT_PULLUP);
    attachInterrupt(digitalPinToInterrupt(DOOR_PIN), door_isr, FALLING);
    
    sensorManager.configureShockInterrupt(THRESHOLD_SHOCK_PEAK_G);
    sensorManager.clearInterrupt();
    gpio_intr_enable((gpio_num_t)PIN_LIS3DH_INT);
    
    WiFiUplink::syncTimeFromGateway(WIFI_SSID, WIFI_PASSWORD, "http://10.238.213.166:8000/api/time");
    
    gpio_wakeup_enable((gpio_num_t)PIN_LIS3DH_INT, GPIO_INTR_HIGH_LEVEL);
    gpio_wakeup_enable((gpio_num_t)DOOR_PIN, GPIO_INTR_LOW_LEVEL); 
    esp_sleep_enable_gpio_wakeup();
    
    // #if CONFIG_PM_ENABLE
    // esp_pm_config_esp32_t pm_config = {
    //     .max_freq_mhz = 160,
    //     .min_freq_mhz = 40,
    //     .light_sleep_enable = true
    // };
    // esp_pm_configure(&pm_config);
    // #endif


    xTaskCreatePinnedToCore(core1_sensing_task, "Sensing_Core1", 8192, NULL, 2, NULL, 1);
    xTaskCreatePinnedToCore(core0_comms_task, "Comms_Core0", 16384, NULL, 1, NULL, 0);
}

void loop() {
    vTaskDelete(NULL);
}