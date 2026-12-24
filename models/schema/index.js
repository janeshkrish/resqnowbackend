import * as identity from "./identity.js";
import * as technicians from "./technicians.js";
import * as requests from "./requests.js";
import * as commerce from "./commerce.js";
import * as catalog from "./catalog.js";
import * as content from "./content.js";
import * as admin from "./admin.js";
import * as fuel from "./fuel.js";
import * as appAnalytics from "./appAnalytics.js";
import * as recovery from "./recovery.js";
import * as pageVisit from "./pageVisit.js";
import * as coverage from "./coverage.js";
import * as passwordHelp from "./passwordHelp.js";
import * as joinRequests from "./joinRequests.js";
import * as voiceLearning from "./voiceLearning.js";
import * as fleetTrips from "./fleetTrips.js";
import * as website from "./website.js";

export const TABLES = Object.freeze({
  ...identity,
  ...technicians,
  ...requests,
  ...commerce,
  ...catalog,
  ...content,
  ...admin,
  ...fuel,
  ...appAnalytics,
  ...recovery,
  ...pageVisit,
  ...coverage,
  ...passwordHelp,
  ...joinRequests,
  ...voiceLearning,
  ...fleetTrips,
  ...website,
});
