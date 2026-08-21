/* ==========================================================================
   Smart Library Seating Allocation System - ESP32 Firmware
   --------------------------------------------------------------------------
   Hardware:
     - ESP32 dev board
     - MFRC522 RFID/NFC reader (SPI)
     - 16x2 I2C LCD (PCF8574 backpack, addr 0x27 or 0x3F)
     - 1x push button (group mode toggle)

   Wiring (default):
     MFRC522      ESP32
     SDA/SS   ->  GPIO 5
     SCK      ->  GPIO 18
     MOSI     ->  GPIO 23
     MISO     ->  GPIO 19
     RST      ->  GPIO 27
     3.3V     ->  3.3V   (MFRC522 is NOT 5V tolerant)
     GND      ->  GND

     I2C LCD      ESP32
     SDA      ->  GPIO 21
     SCL      ->  GPIO 22
     VCC      ->  5V
     GND      ->  GND

     Push button  ESP32
     One leg  ->  GPIO 4
     Other leg -> GND        (uses internal pull-up, no resistor needed)

   Libraries required (Arduino Library Manager):
     - MFRC522            by GithubCommunity
     - LiquidCrystal I2C   by Frank de Brabander (or "LiquidCrystal_I2C")
     - ArduinoJson         by Benoit Blanchon (v6.x)
   ========================================================================== */

#include <WiFi.h>
#include <HTTPClient.h>
#include <SPI.h>
#include <MFRC522.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <ArduinoJson.h>

// ---------------------------------------------------------------------------
// CONFIG - edit these for your network / server
// ---------------------------------------------------------------------------
const char* WIFI_SSID     = "Realme P3 Ultra ";
const char* WIFI_PASSWORD = "ando14960";
const char* SERVER_BASE   = "http://10.207.208.224:5000";   // Flask backend IP:port

// ---------------------------------------------------------------------------
// PINS
// ---------------------------------------------------------------------------
#define SS_PIN      5
#define RST_PIN     27
#define BUTTON_PIN  4
#define LCD_ADDR    0x27
#define LCD_COLS    16
#define LCD_ROWS    2

MFRC522 mfrc522(SS_PIN, RST_PIN);
LiquidCrystal_I2C lcd(LCD_ADDR, LCD_COLS, LCD_ROWS);

// ---------------------------------------------------------------------------
// STATE
// ---------------------------------------------------------------------------
bool groupMode = false;
const int MAX_GROUP_SIZE = 10;
String groupBuffer[MAX_GROUP_SIZE];
int groupCount = 0;

bool lastButtonReading = HIGH;
bool debouncedButtonState = HIGH;
unsigned long lastDebounceTime = 0;
const unsigned long DEBOUNCE_DELAY_MS = 50;

unsigned long lastResultShownAt = 0;
bool showingResult = false;
const unsigned long RESULT_DISPLAY_MS = 2500;

// ---------------------------------------------------------------------------
// SETUP
// ---------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  pinMode(BUTTON_PIN, INPUT_PULLUP);

  Wire.begin(21, 22);
  lcd.init();
  lcd.backlight();
  lcdPrint("Smart Library", "Booting...");

  SPI.begin();
  mfrc522.PCD_Init();

  connectWiFi();
  lcdPrint("Ready to scan", "Tap your card");
}

// ---------------------------------------------------------------------------
// MAIN LOOP
// ---------------------------------------------------------------------------
void loop() {
  handleButton();
  revertDisplayIfResultExpired();

  if (!mfrc522.PICC_IsNewCardPresent() || !mfrc522.PICC_ReadCardSerial()) {
    return;
  }

  String uid = readUidAsString();
  mfrc522.PICC_HaltA();
  mfrc522.PCD_StopCrypto1();

  if (groupMode) {
    addToGroupBuffer(uid);
  } else {
    handleSingleScan(uid);
  }
}

// ---------------------------------------------------------------------------
// WIFI
// ---------------------------------------------------------------------------
void connectWiFi() {
  lcdPrint("Connecting WiFi", WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
    delay(300);
    Serial.print(".");
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nWiFi connected: " + WiFi.localIP().toString());
    lcdPrint("WiFi Connected", WiFi.localIP().toString());
    delay(1200);
  } else {
    Serial.println("\nWiFi FAILED - retrying in background");
    lcdPrint("WiFi failed!", "Check settings");
    delay(1500);
  }
}

// ---------------------------------------------------------------------------
// RFID
// ---------------------------------------------------------------------------
String readUidAsString() {
  String uid = "";
  for (byte i = 0; i < mfrc522.uid.size; i++) {
    if (mfrc522.uid.uidByte[i] < 0x10) uid += "0";
    uid += String(mfrc522.uid.uidByte[i], HEX);
  }
  uid.toUpperCase();
  return uid;
}

// ---------------------------------------------------------------------------
// SINGLE SCAN (normal mode) -> POST /api/scan
// ---------------------------------------------------------------------------
void handleSingleScan(String uid) {
  lcdPrint("Reading card...", "");

  if (WiFi.status() != WL_CONNECTED) {
    lcdShowResult("No WiFi!", "Try again");
    return;
  }

  StaticJsonDocument<128> body;
  body["uid"] = uid;
  String payload;
  serializeJson(body, payload);

  StaticJsonDocument<256> response;
  int httpCode = postJson("/api/scan", payload, response);

  if (httpCode == 200) {
    String action = response["action"] | "";
    String name = response["name"] | "";
    if (action == "scan_in") {
      String seat = response["seat"] | "";
      lcdShowResult("Welcome " + shortName(name), "Seat: " + seat);
    } else if (action == "scan_out") {
      int mins = response["duration_minutes"] | 0;
      lcdShowResult("Bye " + shortName(name), "Time: " + String(mins) + " min");
    } else {
      lcdShowResult("Unexpected reply", "");
    }
  } else if (httpCode == 404) {
    // Unregistered card - the backend has already remembered this tap so
    // the admin panel's "Scan a new card" flow can pick it up automatically.
    lcdShowResult("New card!", "See admin panel");
  } else if (httpCode == 409) {
    String msg = response["message"] | "Seat full";
    lcdShowResult("Dept seats full", msg.substring(0, 16));
  } else {
    lcdShowResult("Server error", "Code: " + String(httpCode));
  }
}

// ---------------------------------------------------------------------------
// GROUP MODE
// ---------------------------------------------------------------------------
void handleButton() {
  bool reading = digitalRead(BUTTON_PIN);

  if (reading != lastButtonReading) {
    lastDebounceTime = millis();
  }

  if ((millis() - lastDebounceTime) > DEBOUNCE_DELAY_MS) {
    if (reading != debouncedButtonState) {
      debouncedButtonState = reading;
      if (debouncedButtonState == LOW) {   // button pressed (active low)
        onButtonPressed();
      }
    }
  }
  lastButtonReading = reading;
}

void onButtonPressed() {
  if (!groupMode) {
    // Enter group mode
    groupMode = true;
    groupCount = 0;
    lcdPrint("GROUP MODE ON", "Scan cards now");
  } else {
    // Exit group mode -> submit whatever was buffered
    groupMode = false;
    if (groupCount > 0) {
      submitGroup();
    } else {
      lcdPrint("Group cancelled", "0 cards scanned");
      delay(1500);
      lcdPrint("Ready to scan", "Tap your card");
    }
  }
}

void addToGroupBuffer(String uid) {
  for (int i = 0; i < groupCount; i++) {
    if (groupBuffer[i] == uid) {
      lcdPrint("Already added", "Count: " + String(groupCount));
      return;
    }
  }
  if (groupCount >= MAX_GROUP_SIZE) {
    lcdPrint("Group full!", "Max " + String(MAX_GROUP_SIZE) + " cards");
    return;
  }
  groupBuffer[groupCount] = uid;
  groupCount++;
  lcdPrint("Card added #" + String(groupCount), "Press btn=submit");
}

void submitGroup() {
  lcdPrint("Submitting...", String(groupCount) + " cards");

  StaticJsonDocument<512> body;
  JsonArray uids = body.createNestedArray("uids");
  for (int i = 0; i < groupCount; i++) uids.add(groupBuffer[i]);
  String payload;
  serializeJson(body, payload);

  StaticJsonDocument<1024> response;
  int httpCode = postJson("/api/group/submit", payload, response);

  if (httpCode == 200) {
    JsonArray assignments = response["assignments"].as<JsonArray>();
    int n = assignments.size();
    String line2 = "";
    for (JsonVariant a : assignments) {
      String seat = a["seat"] | "";
      line2 += seat + " ";
    }
    lcdShowResult("Group seated: " + String(n), line2);
  } else {
    String msg = response["message"] | "Allocation failed";
    lcdShowResult("Group failed", msg.substring(0, 16));
  }

  groupCount = 0;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
int postJson(String path, String jsonPayload, JsonDocument& responseDoc) {
  HTTPClient http;
  http.begin(String(SERVER_BASE) + path);
  http.addHeader("Content-Type", "application/json");
  int httpCode = http.POST(jsonPayload);

  if (httpCode > 0) {
    String responseBody = http.getString();
    deserializeJson(responseDoc, responseBody);
  } else {
    Serial.println("HTTP POST failed: " + http.errorToString(httpCode));
  }
  http.end();
  return httpCode;
}

// ---------------------------------------------------------------------------
// LCD HELPERS
// ---------------------------------------------------------------------------
void lcdPrint(String line1, String line2) {
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print(line1.substring(0, LCD_COLS));
  lcd.setCursor(0, 1);
  lcd.print(line2.substring(0, min((int)line2.length(), LCD_COLS)));
}

void lcdShowResult(String line1, String line2) {
  lcdPrint(line1, line2);
  showingResult = true;
  lastResultShownAt = millis();
}

void revertDisplayIfResultExpired() {
  if (showingResult && millis() - lastResultShownAt > RESULT_DISPLAY_MS) {
    showingResult = false;
    if (groupMode) {
      lcdPrint("GROUP MODE ON", "Count: " + String(groupCount));
    } else {
      lcdPrint("Ready to scan", "Tap your card");
    }
  }
}

String shortName(String name) {
  // Keep the LCD line under 16 chars: "Welcome " is 8 chars, leaving 8 for the name
  int maxLen = LCD_COLS - 8;
  if (name.length() > maxLen) return name.substring(0, maxLen);
  return name;
}
