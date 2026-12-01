const uuid = "CHAR(36) CHARACTER SET ascii COLLATE ascii_bin";

// Where technicians are based, what is around them, and how long the road takes. None of these tables is
// read or written by sign-up, dispatch or live tracking, so nothing here can hold up a job.

// The shop. technicians.latitude/longitude follows the technician around once live tracking starts.
export const technician_bases = `CREATE TABLE IF NOT EXISTS technician_bases (
  id ${uuid} NOT NULL PRIMARY KEY,
  technician_id ${uuid} NOT NULL,
  latitude DECIMAL(10, 7) NOT NULL,
  longitude DECIMAL(10, 7) NOT NULL,
  source VARCHAR(24) NOT NULL,
  set_by VARCHAR(64) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_technician_bases_technician (technician_id)
)`;

export const coverage_districts = `CREATE TABLE IF NOT EXISTS coverage_districts (
  id ${uuid} NOT NULL PRIMARY KEY,
  osm_ref BIGINT NOT NULL,
  name VARCHAR(160) NOT NULL,
  state VARCHAR(160) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  outline JSON NULL,
  last_error VARCHAR(255) NULL,
  attempted_at DATETIME(3) NULL,
  imported_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_coverage_districts_osm (osm_ref)
)`;

export const coverage_places = `CREATE TABLE IF NOT EXISTS coverage_places (
  id ${uuid} NOT NULL PRIMARY KEY,
  osm_ref BIGINT NOT NULL,
  district_ref BIGINT NOT NULL,
  name VARCHAR(160) NOT NULL,
  kind VARCHAR(24) NOT NULL,
  latitude DECIMAL(10, 7) NOT NULL,
  longitude DECIMAL(10, 7) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_coverage_places_osm (osm_ref),
  INDEX idx_coverage_places_district (district_ref)
)`;

export const coverage_settings = `CREATE TABLE IF NOT EXISTS coverage_settings (
  id ${uuid} NOT NULL PRIMARY KEY,
  setting_key VARCHAR(64) NOT NULL,
  setting_value JSON NOT NULL,
  set_by VARCHAR(64) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_coverage_settings_key (setting_key)
)`;

// Road time from a technician's point to a place, with no traffic.
export const coverage_travel = `CREATE TABLE IF NOT EXISTS coverage_travel (
  id ${uuid} NOT NULL PRIMARY KEY,
  technician_id ${uuid} NOT NULL,
  place_ref BIGINT NOT NULL,
  origin_key VARCHAR(32) NOT NULL,
  seconds INT UNSIGNED NOT NULL,
  metres INT UNSIGNED NULL,
  measured_at DATETIME(3) NOT NULL,
  UNIQUE KEY uniq_coverage_travel_pair (technician_id, place_ref),
  INDEX idx_coverage_travel_technician (technician_id, origin_key)
)`;

// Live traffic as measured on real roads: how much longer than free-flowing, by district and hour (IST).
export const coverage_traffic = `CREATE TABLE IF NOT EXISTS coverage_traffic (
  id ${uuid} NOT NULL PRIMARY KEY,
  district_ref BIGINT NOT NULL,
  place_ref BIGINT NOT NULL,
  ist_day DATE NOT NULL,
  ist_hour TINYINT UNSIGNED NOT NULL,
  live_seconds INT UNSIGNED NOT NULL,
  free_seconds INT UNSIGNED NOT NULL,
  provider VARCHAR(24) NOT NULL,
  measured_at DATETIME(3) NOT NULL,
  INDEX idx_coverage_traffic_recent (district_ref, measured_at),
  INDEX idx_coverage_traffic_hour (district_ref, ist_hour, measured_at),
  INDEX idx_coverage_traffic_measured (measured_at)
)`;

// How many times a traffic service was asked today, so a restart does not start the day's allowance again.
export const coverage_traffic_usage = `CREATE TABLE IF NOT EXISTS coverage_traffic_usage (
  id ${uuid} NOT NULL PRIMARY KEY,
  ist_day DATE NOT NULL,
  rounds INT UNSIGNED NOT NULL DEFAULT 0,
  opened INT UNSIGNED NOT NULL DEFAULT 0,
  UNIQUE KEY uniq_coverage_traffic_usage_day (ist_day)
)`;

// People we are talking to. Everything here is what they told us; only Google's place ID is Google's.
export const technician_prospects = `CREATE TABLE IF NOT EXISTS technician_prospects (
  id ${uuid} NOT NULL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  shop VARCHAR(160) NULL,
  phone VARCHAR(50) NULL,
  phone_key VARCHAR(20) NULL,
  google_place_ref VARCHAR(255) NULL,
  place_ref BIGINT NULL,
  services JSON NULL,
  vehicles JSON NULL,
  tow_trucks JSON NULL,
  radius_km INT UNSIGNED NULL,
  goes_to_customer TINYINT(1) NULL,
  stage VARCHAR(16) NOT NULL DEFAULT 'new',
  next_call_at DATETIME(3) NULL,
  source VARCHAR(24) NOT NULL DEFAULT 'admin',
  owner VARCHAR(160) NULL,
  joined_technician_id ${uuid} NULL,
  closed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_technician_prospects_phone (phone_key),
  INDEX idx_technician_prospects_stage (stage, next_call_at),
  INDEX idx_technician_prospects_place (place_ref),
  INDEX idx_technician_prospects_google (google_place_ref)
)`;

export const technician_prospect_events = `CREATE TABLE IF NOT EXISTS technician_prospect_events (
  id ${uuid} NOT NULL PRIMARY KEY,
  prospect_id ${uuid} NOT NULL,
  outcome VARCHAR(24) NOT NULL,
  note VARCHAR(500) NULL,
  by_name VARCHAR(160) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_technician_prospect_events_prospect (prospect_id, created_at)
)`;
