import type { ScreenInputEvent } from "../shared/rpc";

export interface InputTarget {
  call(request: { display?: number; events: ScreenInputEvent[] }): Promise<{ pointerDisplay?: number }>;
  display: number | undefined;
  onError(message: string | null): void;
  /** Called when a drag ends on a different display than the one being viewed. */
  onPointerDisplay(display: number): void;
}

/** How long a reopened viewer waits for the last releases of the closed one before it takes them over. */
const DRAIN_LIMIT_MS = 5000;
/** Events for one request, with the display they were meant for. */
type Batch = { display: number | undefined; events: ScreenInputEvent[] };
/** Takes a release that belongs to another viewer of the same host. */
type Adopt = (event: ScreenInputEvent, display: number | undefined) => void;
/** A closed queue that still has a request in flight or releases to send. */
interface Draining {
  done: Promise<void>;
  /**
   * Gives up the releases it has not sent yet, so the reopened viewer sends them first, and from then on passes it any
   * release the closed viewer still sends. Nothing more goes out from the closed queue.
   */
  handOff(adopt: Adopt): Batch[];
}
/** Closed queues still draining, by host. */
const draining = new Map<string, Draining>();

/** The button or key an event presses or releases; null for everything else, such as a whole tap or click. */
function holdKey(event: ScreenInputEvent): string | null {
  if (event.type === "down" || event.type === "up") return `button:${event.button}`;
  if (event.type === "key" && event.down !== undefined) return `key:${event.keyCode ?? event.char}`;
  return null;
}
const isPress = (event: ScreenInputEvent) => event.type === "down" || (event.type === "key" && event.down === true);
/** The button or key an event presses, held or as a whole click or tap; null for releases and everything else. */
function pressKey(event: ScreenInputEvent): string | null {
  if (event.type === "click") return `button:${event.button}`;
  if (event.type === "key" && event.down === undefined) return `key:${event.keyCode ?? event.char}`;
  return isPress(event) ? holdKey(event) : null;
}

/**
 * Queues one viewer's input for one host and sends it in order, one request at a time.
 * Consecutive moves collapse to the latest and consecutive scrolls add up, so a slow link never builds a backlog.
 *
 * Closing it (the viewer left or switched host) drops what has not been sent. Only releases of presses
 * the host was sent still go out, so nothing typed here arrives late and nothing stays held there.
 */
export function createInputQueue(hostId: string) {
  let target: InputTarget | null = null;
  let queue: ScreenInputEvent[] = [];
  let sending: Promise<void> | null = null;
  let closed = false;
  /** Presses sent to the host whose release has not been sent. */
  const held = new Set<string>();
  /** Every key or button this viewer has sent a press for, released or not. */
  const pressed = new Set<string>();
  /** Once closed: held presses whose release is not queued yet. */
  let owed = new Set<string>();
  /** Releases taken over from a closed viewer of this host, sent before this queue's own input. */
  let foreign: Batch[] = [];
  /** Set once a reopened viewer has taken this closed queue over: where its later releases go. */
  let adopter: Adopt | null = null;

  /** True for the one release a closed queue still owes the host for a press it was sent. */
  const takeOwed = (event: ScreenInputEvent) => {
    const key = holdKey(event);
    return key !== null && !isPress(event) && owed.delete(key);
  };

  async function run(): Promise<void> {
    // A viewer of the same host that just closed may still be sending releases; a press must not overtake them.
    const previous = draining.get(hostId);
    if (previous) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([previous.done.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), DRAIN_LIMIT_MS)))]);
      clearTimeout(timer);
      // Stuck behind a slow request: its unsent releases go out first on this queue, so none can land
      // after a new press. Only the request already in flight can still arrive late.
      if (!drained) foreign.unshift(...previous.handOff(adopt));
      // Done, or taken over: either way nothing waits for it again.
      if (draining.get(hostId) === previous) draining.delete(hostId);
    }
    while (target && (foreign.length > 0 || queue.length > 0)) {
      // Taken-over releases keep their own display: the host moves the pointer before a button release.
      const taken = foreign.shift();
      if (taken) {
        const current = target;
        await current.call(taken).catch((error) => {
          if (!closed) current.onError(error instanceof Error ? error.message : String(error));
        });
        continue;
      }
      // The RPC accepts at most 200 events per call. A batch also ends after a text event, so each
      // text chunk gets its own request and timeout (a Linux host may type it slowly).
      const firstText = queue.findIndex((event) => event.type === "text");
      const events = queue.splice(0, firstText >= 0 ? Math.min(firstText + 1, 200) : 200);
      for (const event of events) {
        const used = pressKey(event);
        if (used) pressed.add(used);
        const key = holdKey(event);
        if (key) isPress(event) ? held.add(key) : held.delete(key);
      }
      const { call, display } = target;
      try {
        const result = await call({ display, events });
        if (closed) continue;
        // A batch that went through means any earlier error (such as "paused") no longer applies.
        target.onError(null);
        const endedDrag = events.some((event) => event.type === "up");
        if (endedDrag && result.pointerDisplay !== undefined && result.pointerDisplay !== display) {
          target.onPointerDisplay(result.pointerDisplay);
        }
      } catch (error) {
        if (!closed) target.onError(error instanceof Error ? error.message : String(error));
      }
    }
  }

  /**
   * A release from a closed viewer of this host. Dropped once this viewer has pressed that key or button itself: held, released,
   * clicked or tapped: the host's state for it is now this viewer's, and a late button release would also move the pointer back.
   */
  function adopt(event: ScreenInputEvent, display: number | undefined): void {
    if (adopter) return adopter(event, display);
    const key = holdKey(event);
    if (key && pressed.has(key)) return;
    foreign.push({ display, events: [event] });
    flush();
  }

  function flush(): void {
    if (sending || (queue.length === 0 && foreign.length === 0)) return;
    const current = run().finally(() => {
      sending = null;
      if (draining.get(hostId)?.done === current) draining.delete(hostId);
      flush();
    });
    sending = current;
    if (closed) draining.set(hostId, drainer(current));
  }

  /** This closed queue as the reopened viewer sees it while it drains. */
  function drainer(done: Promise<void>): Draining {
    return {
      done,
      handOff(next) {
        adopter = next;
        const batches = queue.length > 0 ? [...foreign, { display: target?.display, events: queue }] : foreign;
        foreign = [];
        queue = [];
        return batches;
      },
    };
  }

  return {
    update(next: InputTarget): void {
      target = next;
    },
    send(event: ScreenInputEvent): void {
      const last = queue[queue.length - 1];
      if (closed) {
        if (!takeOwed(event)) return;
        if (adopter) return adopter(event, target?.display);
        queue.push(event);
      } else if (event.type === "move" && last?.type === "move") {
        queue[queue.length - 1] = event;
      } else if (event.type === "scroll" && last?.type === "scroll") {
        const clamp = (value: number) => Math.max(-10_000, Math.min(10_000, value));
        queue[queue.length - 1] = { ...event, dx: clamp(last.dx + event.dx), dy: clamp(last.dy + event.dy) };
      } else {
        queue.push(event);
      }
      flush();
    },
    open(): void {
      closed = false;
      adopter = null;
    },
    close(): void {
      if (closed) return;
      closed = true;
      owed = new Set(held);
      queue = queue.filter(takeOwed);
      if (sending) draining.set(hostId, drainer(sending));
    },
  };
}
