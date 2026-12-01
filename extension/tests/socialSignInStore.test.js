const assert = require("node:assert/strict");
const { test } = require("node:test");
const { addUnconfirmed, pruneUnconfirmed, sameObservation } = require("../shared/social-sign-in.js");

const now = 1_800_000_000_000;
const host = "shop.example";
const observation = { provider: "google", firstSeen: now - 1, lastSeen: now };

test("observations expire exactly 90 days after lastSeen", () => {
  const records = { [host]: observation };
  const expiry = now + 90 * 24 * 60 * 60 * 1000;
  assert.deepEqual(pruneUnconfirmed(records, expiry - 1)[host], observation);
  assert.equal(pruneUnconfirmed(records, expiry)[host], undefined);
});

test("pruning retains observations after the clock moves backward", () => {
  const records = {
    [host]: { provider: "google", firstSeen: now - 1, lastSeen: now + 1 },
    "other.example": { provider: "x", firstSeen: now + 2, lastSeen: now + 3 },
  };
  assert.deepEqual(pruneUnconfirmed(records, now), {
    [host]: observation,
    "other.example": { provider: "x", firstSeen: now, lastSeen: now },
  });
  assert.equal(records["other.example"].lastSeen, now + 3);
});

test("only the 200 newest hosts survive, breaking lastSeen ties by host", () => {
  let records = {};
  for (let i = 200; i >= 1; i--) {
    records[`host${String(i).padStart(3, "0")}.example`] = observation;
  }
  records = addUnconfirmed(records, "host000.example", "apple", now);
  assert.equal(Object.keys(records).length, 200);
  assert.equal(records["host000.example"], undefined);
  assert.deepEqual(records["host001.example"], observation);

  records = addUnconfirmed(records, "new.example", "x", now + 1);
  assert.equal(Object.keys(records).length, 200);
  assert.equal(records["host001.example"], undefined);
  assert.deepEqual(Object.keys(records["new.example"]).sort(), ["firstSeen", "lastSeen", "provider"]);
});

test("pruning rejects invalid hosts, providers and timestamps and keeps only observation fields", () => {
  const records = {
    [host]: { ...observation, url: "https://shop.example/login", username: "someone" },
    "https://example.com": observation,
    "example.com/path": observation,
    "example.com:123": observation,
    "alice@example.com": observation,
    "EXAMPLE.COM": observation,
    "bad host": observation,
    "bad-provider.example": { ...observation, provider: "Twitter" },
    "bad-first.example": { ...observation, firstSeen: Infinity },
    "bad-last.example": { ...observation, lastSeen: NaN },
    "out-of-order.example": { ...observation, firstSeen: now, lastSeen: now - 1 },
  };
  assert.deepEqual(pruneUnconfirmed(records, now), { [host]: observation });
  assert.deepEqual(addUnconfirmed(records, "example.com/path", "google", now), { [host]: observation });
  assert.deepEqual(addUnconfirmed(records, "example.com", "twitter", now), { [host]: observation });
});

test("repeat advances lastSeen without changing firstSeen and replacement resets both", () => {
  const records = { [host]: observation };
  const repeated = addUnconfirmed(records, host, "google", now + 1);
  assert.deepEqual(repeated[host], { provider: "google", firstSeen: now - 1, lastSeen: now + 1 });
  const replaced = addUnconfirmed(repeated, host, "github", now + 2);
  assert.deepEqual(replaced[host], { provider: "github", firstSeen: now + 2, lastSeen: now + 2 });
  assert.deepEqual(records[host], observation);
});

test("observation equality compares the provider and both timestamps", () => {
  assert.equal(sameObservation(observation, { ...observation }), true);
  assert.equal(sameObservation(observation, { ...observation, provider: "apple" }), false);
  assert.equal(sameObservation(observation, { ...observation, firstSeen: now }), false);
  assert.equal(sameObservation(observation, { ...observation, lastSeen: now + 1 }), false);
  assert.equal(sameObservation(observation, undefined), false);
});
