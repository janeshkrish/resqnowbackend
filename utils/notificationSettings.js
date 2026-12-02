// The customer's "Alerts on this phone" switch (launch checklist #18).
//
// The switch is saved as notifications.trip_alerts and is on unless the customer turned
// it off. The older push_alerts value is not read: it was saved as false for everyone who
// ever opened Settings, without them choosing it, and nothing ever checked it.

const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** The settings column as an object, whether it arrives as JSON text or already parsed. */
export function parseSettingsValue(value) {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isPlainObject(value) ? value : {};
}

/** True unless the customer switched trip alerts off. */
export function tripAlertsOn(settingsValue) {
  const notifications = parseSettingsValue(settingsValue).notifications;
  return !(isPlainObject(notifications) && notifications.trip_alerts === false);
}
