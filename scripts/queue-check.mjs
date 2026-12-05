// Checks the input queue on its own: what a reopened viewer sends for a closed one stuck behind a slow request. Usage: npm test.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
const root = fileURLToPath(new URL("..", import.meta.url));
const out = `${root}node_modules/.cache/queue-check`;
mkdirSync(out, { recursive: true });
await build({ entryPoints: [`${root}client/input-queue.ts`], bundle: true, format: "esm", platform: "node", outfile: `${out}/input-queue.mjs`, logLevel: "error" });
const { createInputQueue } = await import(pathToFileURL(`${out}/input-queue.mjs`).href);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("releases taken over from a stuck viewer keep the display they were pressed on", async () => {
  const calls = [];
  let stuck;
  const target = (display, slow) => ({
    display,
    call: async (request) => {
      calls.push({ display: request.display, events: request.events.map((event) => `${event.type}${event.down === undefined ? "" : event.down ? "+" : "-"}`) });
      if (slow) await new Promise((resolve) => (stuck = resolve));
      return {};
    },
    onError() {},
    onPointerDisplay() {},
  });
  const first = createInputQueue("A");
  first.update(target(2, false));
  first.send({ type: "down", button: "left", x: 0.5, y: 0.5 });
  await sleep(10);
  first.update(target(2, true));
  first.send({ type: "text", text: "stuck" });
  await sleep(10);
  first.send({ type: "up", button: "left", x: 0.5, y: 0.5 });
  first.close();
  const second = createInputQueue("A");
  second.update(target(1, false));
  second.send({ type: "key", keyCode: 4, down: true });
  await sleep(5300);
  assert.deepEqual(calls, [
    { display: 2, events: ["down"] },
    { display: 2, events: ["text"] },
    { display: 2, events: ["up"] },
    { display: 1, events: ["key+"] },
  ]);
  stuck();
  await sleep(20);
  assert.equal(calls.length, 4);
});

/** Two viewers of host A: the first stuck behind a slow request and closed, the second opened after it. */
function stuckThenReopened() {
  const calls = [];
  let stuck;
  const target = (display, slow) => ({
    display,
    call: async (request) => {
      calls.push({ display: request.display, events: request.events.map((event) => `${event.type}${event.keyCode ?? ""}${event.down === undefined ? "" : event.down ? "+" : "-"}`) });
      if (slow) await new Promise((resolve) => (stuck = resolve));
      return {};
    },
    onError() {},
    onPointerDisplay() {},
  });
  const first = createInputQueue("A");
  const second = createInputQueue("A");
  return { calls, first, second, target, release: () => stuck() };
}

test("a release the closed viewer sends after the take-over goes out through the reopened one", async () => {
  const { calls, first, second, target, release } = stuckThenReopened();
  first.update(target(2, false));
  first.send({ type: "key", keyCode: 7, down: true });
  await sleep(10);
  first.update(target(2, true));
  first.send({ type: "text", text: "stuck" });
  await sleep(10);
  first.close();
  second.update(target(1, false));
  second.send({ type: "key", keyCode: 9, down: true });
  await sleep(5300);
  // The closed viewer lets go of its key only now.
  first.send({ type: "key", keyCode: 7, down: false });
  await sleep(20);
  // Sent now by the reopened viewer, with the closed viewer's display, not after the stuck request.
  const expected = [
    { display: 2, events: ["key7+"] },
    { display: 2, events: ["text"] },
    { display: 1, events: ["key9+"] },
    { display: 2, events: ["key7-"] },
  ];
  assert.deepEqual(calls, expected);
  release();
  await sleep(20);
  assert.deepEqual(calls, expected);
});

test("a late release from the closed viewer is dropped once the reopened one has pressed that key itself", async () => {
  const { calls, first, second, target, release } = stuckThenReopened();
  first.update(target(2, false));
  first.send({ type: "key", keyCode: 7, down: true });
  await sleep(10);
  first.update(target(2, true));
  first.send({ type: "text", text: "stuck" });
  await sleep(10);
  first.close();
  second.update(target(1, false));
  second.send({ type: "key", keyCode: 7, down: true });
  await sleep(5300);
  first.send({ type: "key", keyCode: 7, down: false });
  await sleep(20);
  release();
  await sleep(20);
  assert.deepEqual(calls, [
    { display: 2, events: ["key7+"] },
    { display: 2, events: ["text"] },
    { display: 1, events: ["key7+"] },
  ]);
  // The reopened viewer releases the key itself.
  second.send({ type: "key", keyCode: 7, down: false });
  await sleep(20);
  assert.deepEqual(calls.at(-1), { display: 1, events: ["key7-"] });
});

test("a late release from the closed viewer is dropped once the reopened one has pressed and released that button", async () => {
  const { calls, first, second, target, release } = stuckThenReopened();
  first.update(target(2, false));
  first.send({ type: "down", button: "left", x: 0.2, y: 0.2 });
  await sleep(10);
  first.update(target(2, true));
  first.send({ type: "text", text: "stuck" });
  await sleep(10);
  first.close();
  second.update(target(1, false));
  second.send({ type: "down", button: "left", x: 0.8, y: 0.8 });
  second.send({ type: "up", button: "left", x: 0.8, y: 0.8 });
  await sleep(5300);
  first.send({ type: "up", button: "left", x: 0.2, y: 0.2 });
  await sleep(20);
  release();
  await sleep(20);
  assert.deepEqual(calls, [
    { display: 2, events: ["down"] },
    { display: 2, events: ["text"] },
    { display: 1, events: ["down", "up"] },
  ]);
});

for (const [name, press, release2, held, used] of [
  ["clicked that button", { type: "click", button: "left", x: 0.8, y: 0.8 }, { type: "up", button: "left", x: 0.2, y: 0.2 }, "down", "click"],
  ["tapped that key", { type: "key", keyCode: 0 }, { type: "key", keyCode: 0, down: false }, "key0+", "key0"],
]) {
  test(`a late release from the closed viewer is dropped once the reopened one has ${name}`, async () => {
    const { calls, first, second, target, release } = stuckThenReopened();
    first.update(target(2, false));
    first.send(release2.type === "up" ? { type: "down", button: "left", x: 0.2, y: 0.2 } : { ...release2, down: true });
    await sleep(10);
    first.update(target(2, true));
    first.send({ type: "text", text: "stuck" });
    await sleep(10);
    first.close();
    second.update(target(1, false));
    second.send(press);
    await sleep(5300);
    first.send(release2);
    await sleep(20);
    release();
    await sleep(20);
    assert.deepEqual(calls, [
      { display: 2, events: [held] },
      { display: 2, events: ["text"] },
      { display: 1, events: [used] },
    ]);
  });
}

test("a taken-over release that fails is reported", async () => {
  const errors = [];
  let stuck;
  const first = createInputQueue("A");
  const second = createInputQueue("A");
  first.update({ display: 2, call: async (request) => { if (request.events[0].type === "text") await new Promise((resolve) => (stuck = resolve)); return {}; }, onError() {}, onPointerDisplay() {} });
  first.send({ type: "key", keyCode: 7, down: true });
  await sleep(10);
  first.send({ type: "text", text: "stuck" });
  await sleep(10);
  first.send({ type: "key", keyCode: 7, down: false });
  first.close();
  second.update({ display: 1, call: async (request) => { if (request.events.some((event) => event.down === false)) throw new Error("paused"); return {}; }, onError: (message) => errors.push(message), onPointerDisplay() {} });
  second.send({ type: "key", keyCode: 9, down: true });
  await sleep(5300);
  assert.ok(errors.includes("paused"), JSON.stringify(errors));
  stuck();
});
