import assert from "node:assert/strict";
import test from "node:test";

import { idSearch, shortId } from "../models/identifiers.js";
import { invoiceNumber } from "../services/invoiceService.js";

const id = "0896f096-49af-598c-9c58-336d51b12a81";

test("people see the first 6 characters of a UUID, and older numbers as they are", () => {
  assert.equal(shortId(id), "0896F0");
  assert.equal(shortId(5502), "5502");
  assert.equal(shortId(null), "");
});

test("admin search accepts the short code, the whole ID or an older number", () => {
  assert.equal(idSearch("#0896F0"), "0896f0%");
  assert.equal(idSearch(id.toUpperCase()), id);
  assert.equal(idSearch("5502"), 5502);
  for (const other of ["Asha", "", "9876543210abc", "%"]) assert.equal(idSearch(other), "no-id");
});

test("an invoice number is longer than the short code, so two never match", () => {
  assert.equal(invoiceNumber(id), "0896F09649AF");
  assert.equal(invoiceNumber(12), "12");
});
