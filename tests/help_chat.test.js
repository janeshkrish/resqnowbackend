import assert from "node:assert/strict";
import { test } from "node:test";
import { createChatbot } from "../services/ChatbotService.js";

// T-22: the help chat named prices, times and cities nobody had checked, a phone number that does not
// exist and a refund promise, and it could not say how to cancel.

const PRICES = { car: { towing: 1450, "flat-tire": 420 }, bike: { "flat-tire": 260 }, ev: {}, commercial: { towing: 2999.4 } };
const getServicePrices = async ({ vehicle }) => ({ services: ["towing", "flat-tire", "battery"].map((service) => ({ service, startingPrice: PRICES[vehicle][service] ?? null })) });
const chat = createChatbot({ getServicePrices, getPricingConfig: async () => ({ currency: "INR" }) });
const say = (text) => chat.processMessage("s", text);

test("prices are the technicians' real ones, for the vehicle asked about", async () => {
  assert.match((await say("How much to fix a puncture?")).text, /starts from ₹420 for cars and ₹260 for bikes/);
  assert.match((await say("flat tyre on my scooter")).text, /starts from ₹260 for bikes/);
  assert.match((await say("towing for a truck")).text, /₹2,999 for commercial vehicles/);
  const list = (await say("what are your prices for a car")).text;
  assert.match(list, /Towing: from ₹1,450/);
  assert.doesNotMatch(list, /Battery/, "nobody has a price for it");
});

test("without a real price it gives none", async () => {
  for (const question of ["my battery is dead", "ev charging price"]) assert.doesNotMatch((await say(question)).text, /₹|INR|\d+ ?min/);
  const down = createChatbot({ getServicePrices: async () => { throw new Error("database is busy"); }, onError() {} });
  const answer = (await down.processMessage("s", "towing cost")).text;
  assert.doesNotMatch(answer, /₹/);
  assert.match(answer, /home screen/);
});

test("cancelling, tracking and refunds come before what we sell", async () => {
  for (const question of ["cancel", "I want to cancel my towing request", "how do I cancel the flat tyre booking?"]) {
    const answer = await say(question);
    assert.match(answer.text, /Cancel request/);
    assert.equal(answer.link, "/my-requests");
  }
  for (const question of ["where is my technician", "Where's my tow truck", "track my request", "when will the mechanic arrive"]) assert.match((await say(question)).text, /on the map/, question);
  const refund = (await say("I want a refund for my towing")).text;
  assert.match(refund, /call us/);
  assert.doesNotMatch(refund, /days/);
});

test("the chat offers no paid plan while none is on sale", async () => {
  for (const question of ["plans", "do you have a membership?", "what does the subscription cost"]) {
    const { text } = await say(question);
    assert.match(text, /don't need a plan/, question);
    assert.doesNotMatch(text, /₹|SMART CARE|TOTAL CARE/, question);
  }
});

test("a greeting does not hide the question", async () => {
  assert.match((await say("Hello")).text, /Welcome to ResQNow/);
  assert.match((await say("hi, my car broke down")).text, /Towing/);
  assert.match((await say("Hey can I talk to a human")).text, /\+91 95665 10080/);
});

test("no made-up number, time, place or promise in any answer", async () => {
  const questions = ["hi", "services", "price", "where are you available", "which city", "plans", "terms", "are you a bot", "asdf", "", "bike", "refund policy", "fuel", "locked my keys in the car", "stuck in mud", "engine repair", "emergency"];
  for (const question of questions) {
    const { text } = await say(question);
    assert.ok(text.length > 10, question);
    assert.doesNotMatch(text, /1800|20-30|minutes|5-7|Bangalore|Chennai|commission|eliminate/i, `${question}: ${text}`);
  }
});
