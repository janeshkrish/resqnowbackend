import { DEFAULT_PLATFORM_PRICING_CONFIG, getPlatformPricingConfig, listSubscriptionPlans } from "./platformPricing.js";
import { getServicePrices as loadServicePrices } from "./servicePrices.js";

// The help chat. It answers from what the app really does and from the technicians' real prices (T-22):
// no price, time or place is written here, because a made-up one is a promise nobody keeps.

const SUPPORT_PHONE = String(process.env.SUPPORT_PHONE || "+91 95665 10080").trim();
const CALL_US = `call us on ${SUPPORT_PHONE}`;

// Words a customer uses -> the service in the price list. Checked in this order.
const SERVICES = [
    { id: "towing", name: "Towing", words: /\b(tow|tows|towed|towing|breakdown|broke down|broken down|accident)\b/ },
    { id: "flat-tire", name: "Flat tyre help", words: /\b(puncture|punctured|punctures|tyres?|tires?|flat)\b/ },
    { id: "battery", name: "Battery jump-start", words: /\b(battery|jump ?start|jump-start|won'?t start|not starting)\b/ },
    { id: "fuel", name: "Fuel delivery", words: /\b(fuel|petrol|diesel)\b/ },
    { id: "lockout", name: "Lockout help", words: /\b(locked|lockout|lock out|keys?)\b/ },
    { id: "winching", name: "Winching", words: /\b(winch|winching|stuck|ditch|mud)\b/ },
    { id: "ev-charging", name: "EV charging", words: /\b(ev charging|charging|charger|recharge)\b/ },
    { id: "mechanical", name: "Mechanic help", words: /\b(mechanic|mechanical|engine|brakes?|repair)\b/ },
];
const VEHICLES = [
    { id: "bike", name: "bikes", words: /\b(bikes?|motorcycles?|motorbikes?|scooters?|scooty|two[ -]?wheelers?)\b/ },
    { id: "commercial", name: "commercial vehicles", words: /\b(trucks?|lorry|lorries|bus|buses|vans?|commercial)\b/ },
    { id: "ev", name: "electric vehicles", words: /\b(ev|evs|electric)\b/ },
    { id: "car", name: "cars", words: /\b(cars?|suv|sedan|hatchback|jeep)\b/ },
];
const CAR_AND_BIKE = VEHICLES.filter(({ id }) => id === "car" || id === "bike").reverse();

const rupees = (amount) => `₹${Math.round(amount).toLocaleString("en-IN")}`;
const said = (text, pattern) => pattern.test(text);

export function createChatbot({
    getServicePrices = loadServicePrices,
    getPricingConfig = getPlatformPricingConfig,
    onError = (error) => console.warn("[Chatbot] Prices are not available:", error?.message || error),
} = {}) {
    /** "from" prices by service for one vehicle, the same ones the home screen shows; empty when unknown. */
    async function pricesFor(vehicle) {
        try {
            const { services } = await getServicePrices({ vehicle });
            return new Map(services.filter((row) => row.startingPrice > 0).map((row) => [row.service, row.startingPrice]));
        } catch (error) {
            onError(error);
            return new Map();
        }
    }

    async function aboutService(service, vehicle) {
        const asked = vehicle ? [vehicle] : CAR_AND_BIKE;
        const found = [];
        for (const one of asked) {
            const price = (await pricesFor(one.id)).get(service.id);
            if (price) found.push(`${rupees(price)} for ${one.name}`);
        }
        const price = found.length ? `${service.name} starts from ${found.join(" and ")}, fees included.` : `Yes, we do ${service.name.toLowerCase()}.`;
        return `${price} Choose the service on the home screen and set your location: you see the price for your vehicle before you send the request.`;
    }

    async function priceList(vehicle) {
        const one = vehicle || CAR_AND_BIKE[0];
        const prices = await pricesFor(one.id);
        const lines = SERVICES.filter(({ id }) => prices.has(id)).map(({ id, name }) => `- ${name}: from ${rupees(prices.get(id))}`);
        if (!lines.length) return "The price depends on the service, your vehicle and the distance. Choose a service on the home screen and you see the price before you send the request.";
        return `Prices for ${one.name}, fees included:\n${lines.join("\n")}\n\nThe distance can change the price. You see it before you send the request.`;
    }

    async function plans() {
        let config = DEFAULT_PLATFORM_PRICING_CONFIG;
        try { config = await getPricingConfig(); } catch (error) { onError(error); }
        const lines = listSubscriptionPlans(config)
            .sort((a, b) => Number(a.display_order || 0) - Number(b.display_order || 0))
            .filter((plan) => Number(plan.amount) > 0)
            .map((plan) => `- ${plan.name}: ${rupees(Number(plan.amount))} a ${plan.period || "month"}`);
        return lines.length
            ? `Our plans now:\n${lines.join("\n")}\n\nYou can also use ResQNow without a plan and pay for each request.`
            : "You don't need a plan. You pay only for the help you ask for.";
    }

    return {
        /** { text, link? }: link is a page of the app that belongs to the answer. */
        async processMessage(_sessionId, message) {
            const text = String(message || "").toLowerCase().replace(/[’‘]/g, "'");
            if (!text.trim()) return { text: "I didn't catch that. Could you please repeat?" };

            const service = SERVICES.find(({ words }) => said(text, words));
            const vehicle = VEHICLES.find(({ words }) => said(text, words));

            // What someone wants to do with a request they already made comes before what we sell.
            if (said(text, /\b(cancel|cancels|cancelled|canceled|cancelling|cancellation)\b/)) {
                return {
                    text: `To cancel a request: open Activity, tap the request, then tap "Cancel request". Once your technician is on the way you can no longer cancel in the app: ${CALL_US}.`,
                    link: "/my-requests",
                };
            }
            if (said(text, /\b(refunds?|refunded|money back|paid twice|charged twice)\b/)) {
                return { text: `For a refund, ${CALL_US} and keep your request number ready. We check the payment with you. A refund goes back the way you paid.` };
            }
            if (said(text, /\b(track|tracking|status|how long|eta|arrive|arriving|reached)\b|\bwhere('s| is| are)? (my|the) (technician|mechanic|driver|tow|help|request)|\bwhen will\b/)) {
                return { text: "Open Activity and tap your request. When a technician has accepted it, you see them on the map with their arrival time.", link: "/my-requests" };
            }
            if (said(text, /\b(human|agent|person|helpline|customer care|support|phone number|contact|call you|talk to|complaint|emergency)\b/)) {
                return { text: `To talk to a person, ${CALL_US}. In an emergency, call 112 first.` };
            }
            if (said(text, /\b(subscriptions?|plans?|memberships?|pay-as-you-go)\b/)) return { text: await plans() };
            if (service) return { text: await aboutService(service, vehicle) };
            if (said(text, /\b(prices?|pricing|costs?|fees?|charges?|rates?|how much)\b/)) return { text: await priceList(vehicle) };
            if (said(text, /\b(available|availability|where|location|city|cities|area|areas|near me|nearby)\b/)) {
                return { text: "It depends on the technicians near you. Choose a service on the home screen and set your location: the app looks for someone who can reach you." };
            }
            if (said(text, /\b(terms|policy|policies|privacy)\b/)) return { text: "You find the Terms of Service and the Privacy Policy in Account." };
            if (vehicle || said(text, /\b(services?|offer|provide|help with|what can you do)\b/)) {
                return { text: `We help on the road with:\n${SERVICES.map(({ name }) => `- ${name}`).join("\n")}\n\nChoose one on the home screen to start, or ask me about its price.` };
            }
            if (said(text, /\b(who are you|bot|robot|are you real)\b/)) return { text: `I am the ResQNow assistant, a computer program. To talk to a person, ${CALL_US}.` };
            if (said(text, /\b(hi|hello|hey|greetings|start|yo|vanakkam|namaste)\b/)) {
                return { text: "Hello! Welcome to ResQNow. You can ask me about a service, its price, tracking a request or cancelling one." };
            }
            return { text: `I'm not sure I understood that. You can ask about towing, prices, tracking or cancelling a request. To talk to a person, ${CALL_US}.` };
        },
    };
}

export const chatbotService = createChatbot();
