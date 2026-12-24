import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";

// T-84: two different emails with one subject within ten seconds: the second one was never sent.

process.env.RESEND_API_KEY = "re_simulated";
process.env.EMAIL_FROM = "ResQNow <mail@example.test>";
const { transporter } = await import("../utils/mailer.js");
const sent = [];
let fails = false;
const mailer = mock.method(transporter, "sendMail", async (mail) => { if (fails) throw new Error("mail server is busy"); sent.push(mail); return { messageId: "m1" }; });
const quiet = ["log", "warn", "error"].map((level) => mock.method(console, level, () => {}));
const { sendMail } = await import("../services/mailer.js");
after(() => [mailer, ...quiet].forEach((m) => m.mock.restore()));
beforeEach(() => { sent.length = 0; fails = false; });

test("two bookings with the same subject both send their email", async () => {
  await sendMail({ to: "a@example.test", subject: "Your request is accepted", text: "Request 1" });
  await sendMail({ to: "a@example.test", subject: "Your request is accepted", text: "Request 2" });
  assert.deepEqual(sent.map((mail) => mail.text), ["Request 1", "Request 2"]);
});

test("the very same email twice is still sent once", async () => {
  const mail = { to: "b@example.test", subject: "Invoice", text: "Your invoice", attachments: [{ filename: "i.pdf", content: Buffer.from("one") }] };
  await sendMail(mail);
  await sendMail({ ...mail });
  assert.equal(sent.length, 1);
  await sendMail({ ...mail, attachments: [{ filename: "i.pdf", content: Buffer.from("two") }] });
  assert.equal(sent.length, 2, "another invoice in the attachment is another email");
});

test("an email that failed can be sent again at once", async () => {
  const mail = { to: "c@example.test", subject: "Code", text: "123456" };
  fails = true;
  await assert.rejects(sendMail(mail));
  fails = false;
  await sendMail(mail);
  assert.equal(sent.length, 1);
});
