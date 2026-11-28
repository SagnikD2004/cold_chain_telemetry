#include <Arduino.h>
#include <unity.h>

void test_basic_math() {
    TEST_ASSERT_EQUAL(4, 2 + 2);
}

void setup() {
    // Wait for board to stabilize after reset
    delay(2000);

    UNITY_BEGIN();
    RUN_TEST(test_basic_math);
    UNITY_END();
}

void loop() {
    // Empty loop required by Arduino framework
}