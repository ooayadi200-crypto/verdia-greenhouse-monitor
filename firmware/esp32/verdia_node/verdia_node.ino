/*
 * Verdia sensor node - ESP32 integration example
 * ------------------------------------------------
 * Reads air temperature + relative humidity (SHT31, I2C) and soil moisture (capacitive probe,
 * analogue), and publishes them to the Verdia platform over MQTT with TLS. If MQTT is not
 * reachable it falls back to the HTTPS ingestion endpoint. Battery voltage and Wi-Fi signal
 * strength are reported with every message.
 *
 * STATUS: reference example. It follows the platform's wire protocol exactly (the same payload
 * is exercised by the automated tests and the simulator), but this sketch itself has NOT been
 * run on physical hardware by the platform's author. Verify on your own board before field use.
 *
 * Hardware, libraries and wiring: see ../README.md
 * Configuration: copy secrets.example.h to secrets.h and fill it in. Never commit secrets.h.
 */
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <PubSubClient.h>      // Nick O'Leary
#include <ArduinoJson.h>       // Benoit Blanchon, v7
#include <Adafruit_SHT31.h>
#include <time.h>
#include "secrets.h"

// ── Pins and calibration ────────────────────────────────────────────────────
const int PIN_SOIL = 34;          // ADC1 channel (ADC2 cannot be used while Wi-Fi is on)
const int PIN_BATTERY = 35;       // battery through a 1:2 voltage divider
const int SOIL_RAW_DRY = 2900;    // ADC reading in dry air  - measure with YOUR probe
const int SOIL_RAW_WET = 1250;    // ADC reading in water    - measure with YOUR probe
const float BATTERY_DIVIDER = 2.0;
const float BATTERY_EMPTY_V = 3.30, BATTERY_FULL_V = 4.20;   // single Li-ion cell

// Must match "Sends data every (seconds)" configured for this node in the platform.
const unsigned long REPORT_INTERVAL_S = 60;

WiFiClientSecure tls;
PubSubClient mqtt(tls);
Adafruit_SHT31 sht31;
String topicTelemetry, topicStatus;
unsigned long lastReportMs = 0;

// A small ring buffer keeps readings taken while offline; they are sent later with their
// original timestamps. The platform stores them as history without treating them as current.
struct Reading { time_t ts; float temperature, humidity, soil; };
const int BUFFER_SIZE = 48;
Reading backlog[BUFFER_SIZE];
int backlogCount = 0;

void connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Wi-Fi");
  for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) { delay(500); Serial.print("."); }
  Serial.println(WiFi.status() == WL_CONNECTED ? " connected" : " FAILED");
}

// TLS certificate validation needs the real time; measurements are timestamped with it too.
bool syncClock() {
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  for (int i = 0; i < 30; i++) { if (time(nullptr) > 1700000000) return true; delay(500); }
  return false;
}

bool connectMqtt() {
  if (mqtt.connected()) return true;
  // Device ID as user name, device key as password. Last-will marks an unclean disconnect.
  bool ok = mqtt.connect(DEVICE_ID, DEVICE_ID, DEVICE_KEY, topicStatus.c_str(), 1, false, "{\"status\":\"lost\"}");
  if (!ok) { Serial.printf("MQTT connect failed, state %d\n", mqtt.state()); return false; }
  mqtt.publish(topicStatus.c_str(), "{\"status\":\"online\"}");
  return true;
}

float readSoilPercent() {
  long sum = 0;
  for (int i = 0; i < 16; i++) { sum += analogRead(PIN_SOIL); delay(5); }
  float pct = 100.0f * (SOIL_RAW_DRY - (sum / 16.0f)) / (SOIL_RAW_DRY - SOIL_RAW_WET);
  return constrain(pct, 0.0f, 100.0f);
}

float readBatteryPercent() {
  float volts = analogReadMilliVolts(PIN_BATTERY) / 1000.0f * BATTERY_DIVIDER;
  return constrain(100.0f * (volts - BATTERY_EMPTY_V) / (BATTERY_FULL_V - BATTERY_EMPTY_V), 0.0f, 100.0f);
}

// Builds the JSON body shared by MQTT and REST:
// {"ts":1765400000,"readings":[{"metric":"air_temperature","value":23.4}, ...],"battery":87,"rssi":-61,"firmware":"1.0.0"}
String buildPayload(const Reading& r, bool withDiagnostics) {
  JsonDocument doc;
  doc["ts"] = (long)r.ts;                         // epoch seconds (UTC)
  JsonArray readings = doc["readings"].to<JsonArray>();
  // A failed sensor read is simply left out. Never send a placeholder such as 0 or -127:
  // the platform would have to reject it, and a real zero would be indistinguishable.
  if (!isnan(r.temperature)) { JsonObject o = readings.add<JsonObject>(); o["metric"] = "air_temperature"; o["value"] = r.temperature; }
  if (!isnan(r.humidity))    { JsonObject o = readings.add<JsonObject>(); o["metric"] = "humidity";        o["value"] = r.humidity; }
  if (!isnan(r.soil))        { JsonObject o = readings.add<JsonObject>(); o["metric"] = "soil_moisture";   o["value"] = r.soil; }
  if (withDiagnostics) {
    doc["battery"] = readBatteryPercent();
    doc["rssi"] = WiFi.RSSI();
    doc["firmware"] = "1.0.0";
  }
  String out;
  serializeJson(doc, out);
  return out;
}

bool sendMqtt(const String& payload) {
  return connectMqtt() && mqtt.publish(topicTelemetry.c_str(), payload.c_str());
}

bool sendRest(const String& payload) {
  HTTPClient http;
  if (!http.begin(tls, String(API_BASE_URL) + "/api/v1/ingest")) return false;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Id", DEVICE_ID);
  http.addHeader("X-Device-Key", DEVICE_KEY);
  int code = http.POST(payload);
  http.end();
  Serial.printf("REST ingest -> HTTP %d\n", code);
  return code == 202 || code == 422;   // 422 = received, but every reading was rejected as invalid
}

bool send(const Reading& r, bool withDiagnostics) {
  String payload = buildPayload(r, withDiagnostics);
  return sendMqtt(payload) || sendRest(payload);
}

void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  if (!sht31.begin(0x44)) Serial.println("SHT31 not found - check wiring (SDA 21, SCL 22)");
  topicTelemetry = String("gh/") + DEVICE_ID + "/telemetry";
  topicStatus = String("gh/") + DEVICE_ID + "/status";

  tls.setCACert(ROOT_CA_PEM);          // validates the server certificate; do not use setInsecure() in the field
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(768);
  mqtt.setKeepAlive(60);

  connectWifi();
  if (!syncClock()) Serial.println("Clock not synchronised yet - readings are held until it is");
}

void loop() {
  mqtt.loop();
  if (millis() - lastReportMs < REPORT_INTERVAL_S * 1000UL && lastReportMs != 0) { delay(50); return; }
  lastReportMs = millis();

  time_t now = time(nullptr);
  if (now < 1700000000) { syncClock(); return; }        // no trustworthy timestamp: do not report

  Reading r = { now, sht31.readTemperature(), sht31.readHumidity(), readSoilPercent() };
  connectWifi();

  bool online = WiFi.status() == WL_CONNECTED;
  // Oldest first, so readings arrive in order.
  while (online && backlogCount > 0) {
    if (!send(backlog[0], false)) { online = false; break; }
    memmove(&backlog[0], &backlog[1], sizeof(Reading) * (--backlogCount));
  }
  if (!online || !send(r, true)) {
    if (backlogCount == BUFFER_SIZE) memmove(&backlog[0], &backlog[1], sizeof(Reading) * (--backlogCount));  // drop the oldest
    backlog[backlogCount++] = r;
    Serial.printf("Offline - %d reading(s) buffered\n", backlogCount);
  }
}
