# ESP32 sensor node example

`verdia_node/verdia_node.ino` is a reference firmware showing how a real device talks to the
platform. **It has not been run on physical hardware by the platform's author** (no hardware was
available during development). The protocol it implements is the one verified by the automated
tests and the simulator; validate the sketch on your own board before relying on it.

## Required hardware

| Part | Purpose | Notes |
|---|---|---|
| ESP32 development board (ESP32-WROOM-32 / DevKit v1) | Microcontroller with Wi-Fi | Any ESP32 with free ADC1 pins |
| SHT31 breakout (I2C, address 0x44) | Air temperature and relative humidity | Mount in a ventilated radiation shield, out of direct sun |
| Capacitive soil-moisture probe v1.2 (analogue, 3.3 V) | Soil moisture | Resistive probes corrode quickly; avoid them |
| Li-ion 18650 cell + protected charger/boost board | Power | Optional if mains powered |
| 2 x 100 kOhm resistors | Battery voltage divider to GPIO35 | The ESP32 ADC tolerates 3.3 V max |
| IP65 enclosure, cable glands | Protection | Greenhouses are humid and corrosive |

## Wiring

| Signal | ESP32 pin |
|---|---|
| SHT31 SDA / SCL | GPIO21 / GPIO22 |
| SHT31 VIN / GND | 3V3 / GND |
| Soil probe AOUT | GPIO34 (ADC1) |
| Battery + through 100k/100k divider (midpoint) | GPIO35 (ADC1) |

Use ADC1 pins only (GPIO32-39): ADC2 is unavailable while Wi-Fi is active.

## Arduino IDE setup

1. Boards Manager: install **esp32 by Espressif Systems** (core 3.x), select your board.
2. Library Manager: install **PubSubClient**, **ArduinoJson** (v7), **Adafruit SHT31 Library**.
3. In the platform: *Sensors > Register a sensor node*. Copy the **Device ID** and **Device key**
   (the key is shown once).
4. Copy `secrets.example.h` to `secrets.h` and fill in Wi-Fi, device ID/key, host names and the
   root CA certificate of your server.
5. Calibrate the soil probe: note the raw ADC value in dry air and in a glass of water and set
   `SOIL_RAW_DRY` / `SOIL_RAW_WET`.
6. Set `REPORT_INTERVAL_S` to the same value as the node's "Sends data every" setting in the
   platform (the platform uses it to detect a silent node).

## Protocol summary

**MQTT over TLS** (port 8883): user name = device ID, password = device key.

| Topic | Direction | Payload |
|---|---|---|
| `gh/<device-id>/telemetry` | publish | JSON telemetry (below) |
| `gh/<device-id>/status` | publish | heartbeat, any payload |

A device may only publish to its own two topics; anything else is refused.

**HTTPS** fallback: `POST /api/v1/ingest` with headers `X-Device-Id` and `X-Device-Key` and the
same JSON body. `202` = accepted; `422` = received but every reading was invalid; `401` = wrong
ID/key or node disabled.

```json
{
  "ts": 1765400000,
  "readings": [
    { "metric": "air_temperature", "value": 23.4 },
    { "metric": "humidity", "value": 61.0 },
    { "metric": "soil_moisture", "value": 48.5 }
  ],
  "battery": 87,
  "rssi": -61,
  "firmware": "1.0.0"
}
```

* `ts`: epoch seconds, epoch milliseconds or ISO 8601 (UTC). Optional; the server time is used
  when omitted. A reading may also carry its own `ts`.
* Supported `metric` keys: `air_temperature` (°C), `humidity` (%), `soil_temperature` (°C),
  `soil_moisture` (%), `co2` (ppm), `light` (lux), `par` (µmol/m²/s), `ec` (mS/cm), `ph`,
  `water_level` (%), `pressure` (hPa), `battery` (%), `rssi` (dBm).
* Send only what the node really measured. Re-sending the same reading is harmless (duplicates
  are ignored). Readings buffered while offline are stored as history and never raise
  "current condition" alerts.

## Local testing without TLS

For bench testing against a development server on your LAN, plain MQTT is available on port
18830 (`MQTT_TCP_ENABLED=true`, development only). Replace `WiFiClientSecure` by `WiFiClient` and
use `http://<pc-ip>:4100` as `API_BASE_URL`. Never deploy that way.
