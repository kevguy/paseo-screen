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
