// Copy this file to secrets.h and fill in your own values. secrets.h is git-ignored.
#pragma once

#define WIFI_SSID      "your-wifi-name"
#define WIFI_PASSWORD  "your-wifi-password"

// From the platform: Sensors > Register a sensor node. The key is shown only once.
#define DEVICE_ID      "gh-xxxxxxxx"
#define DEVICE_KEY     "vd_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

// Your deployment. MQTT over TLS listens on 8883; the REST fallback uses the same host over HTTPS.
#define MQTT_HOST      "verdia.example.com"
#define MQTT_PORT      8883
#define API_BASE_URL   "https://verdia.example.com"

// PEM of the root certificate authority that signed your server certificate (for Let's Encrypt:
// ISRG Root X1). Paste the full certificate between the markers.
static const char ROOT_CA_PEM[] PROGMEM = R"PEM(
-----BEGIN CERTIFICATE-----
...paste the root CA certificate here...
-----END CERTIFICATE-----
)PEM";
