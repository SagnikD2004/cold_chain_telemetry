#include "storage_manager.h"
#include "config.h"
#include <LittleFS.h>

bool StorageManager::begin() {
    if (!LittleFS.begin(true)) return false;

    // Discard buffer if a crash or struct change left it unaligned
    if (LittleFS.exists(STORAGE_BUFFER_FILE)) {
        File f = LittleFS.open(STORAGE_BUFFER_FILE, FILE_READ);
        if (f) {
            size_t sz = f.size();
            f.close();
            if (sz % sizeof(CompactLogRecord) != 0) {
                LittleFS.remove(STORAGE_BUFFER_FILE);
            }
        }
    }
    return true;
}

bool StorageManager::saveRecord(const CompactLogRecord& record) {
    // Keep flash usage under 45% so commitBatch() always has room for .tmp
    if (LittleFS.usedBytes() + sizeof(CompactLogRecord) > (LittleFS.totalBytes() * 45) / 100) {
        return false;
    }

    File file = LittleFS.open(STORAGE_BUFFER_FILE, FILE_APPEND);
    if (!file) return false;
    
    size_t bytes_written = file.write((const uint8_t*)&record, sizeof(CompactLogRecord));
    file.close();
    return bytes_written == sizeof(CompactLogRecord);
}

bool StorageManager::readBatch(CompactLogRecord* buffer, size_t max_records, size_t& out_retrieved_count) {
    out_retrieved_count = 0;
    
    if (!LittleFS.exists(STORAGE_BUFFER_FILE)) return false;
    
    File file = LittleFS.open(STORAGE_BUFFER_FILE, FILE_READ);
    if (!file) return false;
    
    while (file.available() >= (int)sizeof(CompactLogRecord) && out_retrieved_count < max_records) {
        size_t bytes_read = file.read((uint8_t*)&buffer[out_retrieved_count], sizeof(CompactLogRecord));
        if (bytes_read != sizeof(CompactLogRecord)) {
            break;
        }
        out_retrieved_count++;
    }
    
    file.close();
    return out_retrieved_count > 0;
}

void StorageManager::commitSync() {
    if (LittleFS.exists(STORAGE_BUFFER_FILE)) {
        LittleFS.remove(STORAGE_BUFFER_FILE);
    }
}

bool StorageManager::commitBatch(size_t records_sent) {
    File src = LittleFS.open(STORAGE_BUFFER_FILE, FILE_READ);
    if (!src) return false;

    size_t bytes_to_skip = records_sent * sizeof(CompactLogRecord);
    if (bytes_to_skip >= src.size()) {
        src.close();
        return LittleFS.remove(STORAGE_BUFFER_FILE);
    }

    src.seek(bytes_to_skip);
    File tmp = LittleFS.open("/offline_sync.tmp", FILE_WRITE);
    if (!tmp) { src.close(); return false; }

    uint8_t buf[256];
    while (src.available()) {
        size_t n = src.read(buf, sizeof(buf));
        tmp.write(buf, n);
    }
    src.close();
    tmp.close();

    LittleFS.remove(STORAGE_BUFFER_FILE);
    return LittleFS.rename("/offline_sync.tmp", STORAGE_BUFFER_FILE);
}