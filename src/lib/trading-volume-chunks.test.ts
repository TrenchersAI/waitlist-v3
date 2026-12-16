// Unit tests for the Trading volume month chunks and the query limiter
// (TRE-13355). Run: pnpm test   (tsx --test, Node's built-in runner; no DB)

import assert from "node:assert/strict";
import { test } from "node:test";

import { createLimiter, volumeChunks } from "./trading-volume-chunks";

const FLOOR = "2026-07-25";

test("splits floor..now into UTC months, the first one clipped to the floor", () => {
  const chunks = volumeChunks(FLOOR, new Date("2026-12-16T08:00:00Z"));
  assert.deepEqual(chunks, [
    { from: "2026-07-25", to: "2026-08-01", closed: true },
    { from: "2026-08-01", to: "2026-09-01", closed: true },
    { from: "2026-09-01", to: "2026-10-01", closed: true },
    { from: "2026-10-01", to: "2026-11-01", closed: true },
    { from: "2026-11-01", to: "2026-12-01", closed: true },
    { from: "2026-12-01", to: "2027-01-01", closed: false },
  ]);
});

test("chunks touch end to start, so no day is counted twice or skipped", () => {
  const chunks = volumeChunks(FLOOR, new Date("2027-03-09T12:00:00Z"));
  assert.equal(chunks[0].from, FLOOR);
  for (let i = 1; i < chunks.length; i += 1) {
    assert.equal(chunks[i].from, chunks[i - 1].to);
  }
});

test("a month stays open for one more day after it ends", () => {
  // A trade made at 23:59 on the last day can be confirmed just after
  // midnight. Saving the month for good at 00:00 would lose that trade.
  const firstOfMonth = volumeChunks(FLOOR, new Date("2026-12-01T10:00:00Z"));
  assert.deepEqual(firstOfMonth.slice(-2), [
    { from: "2026-11-01", to: "2026-12-01", closed: false },
    { from: "2026-12-01", to: "2027-01-01", closed: false },
  ]);

  const dayAfter = volumeChunks(FLOOR, new Date("2026-12-02T00:00:00Z"));
  assert.deepEqual(dayAfter.slice(-2), [
    { from: "2026-11-01", to: "2026-12-01", closed: true },
    { from: "2026-12-01", to: "2027-01-01", closed: false },
  ]);
});

test("rolls over the year", () => {
  const chunks = volumeChunks(FLOOR, new Date("2027-01-15T00:00:00Z"));
  assert.deepEqual(chunks.slice(-2), [
    { from: "2026-12-01", to: "2027-01-01", closed: true },
    { from: "2027-01-01", to: "2027-02-01", closed: false },
  ]);
});

test("uses UTC, not the server's local time, for the month edge", () => {
  // 23:30 UTC on Dec 31 is already Jan 1 in India. The DB days are UTC.
  const chunks = volumeChunks(FLOOR, new Date("2026-12-31T23:30:00Z"));
  assert.deepEqual(chunks.at(-1), {
    from: "2026-12-01",
    to: "2027-01-01",
    closed: false,
  });
});

test("gives one open chunk while still inside the floor's month", () => {
  assert.deepEqual(volumeChunks(FLOOR, new Date("2026-07-28T00:00:00Z")), [
    { from: "2026-07-25", to: "2026-08-01", closed: false },
  ]);
});

test("gives nothing before the floor", () => {
  assert.deepEqual(volumeChunks(FLOOR, new Date("2026-07-01T00:00:00Z")), []);
});

test("limiter runs at most N jobs at once and keeps their results in order", async () => {
  const limit = createLimiter(2);
  let running = 0;
  let peak = 0;
  const job = (n: number) =>
    limit(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running -= 1;
      return n * 10;
    });

  const results = await Promise.all([1, 2, 3, 4, 5].map(job));
  assert.deepEqual(results, [10, 20, 30, 40, 50]);
  assert.equal(peak, 2);
});

test("limiter keeps going after a job fails", async () => {
  const limit = createLimiter(1);
  const failed = limit(async () => {
    throw new Error("query failed");
  });
  const next = limit(async () => "ok");

  await assert.rejects(failed, /query failed/);
  assert.equal(await next, "ok");
});
