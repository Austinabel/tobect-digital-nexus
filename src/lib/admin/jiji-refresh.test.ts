import { test } from "node:test";
import assert from "node:assert/strict";
import { hasChanges, jijiChanges } from "./jiji-refresh";

const fields = [
  { key: "capacity", label: "Capacity" },
  { key: "condition", label: "Condition" },
];
const shop = { price: 250000, description: "A good battery.", brand: "Felicity", attributes: { capacity: "100 Ah" } };

test("a new Jiji price is offered", () => {
  const c = jijiChanges(shop, { price: "280000", description: "A good battery." }, fields);
  assert.deepEqual(c.price, { from: 250000, to: 280000 });
  assert.equal(c.description, undefined);
});

test("same price and text → nothing to change", () => {
  const c = jijiChanges(shop, { price: "250000", description: "  A good\nbattery. ", brand: "Other", attr_capacity: "200 Ah" }, fields);
  assert.equal(hasChanges(c), false);
});

test("a missing or zero Jiji price never clears the shop price", () => {
  assert.equal(jijiChanges(shop, { price: "" }, fields).price, undefined);
  assert.equal(jijiChanges(shop, { price: "0" }, fields).price, undefined);
});

test("details and brand only fill blanks; staff values are kept", () => {
  const c = jijiChanges({ ...shop, brand: null }, { attr_capacity: "200 Ah", attr_condition: "New", brand: "Felicity Solar" }, fields);
  assert.deepEqual(c.details, [{ key: "condition", label: "Condition", value: "New" }]);
  assert.equal(c.brand, "Felicity Solar");
});

test("a changed description is offered", () => {
  assert.equal(jijiChanges(shop, { description: "Now with 5 years warranty." }, fields).description, "Now with 5 years warranty.");
});
