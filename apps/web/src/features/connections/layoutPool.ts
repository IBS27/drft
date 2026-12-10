import type { Group, GroupJob } from "./cluster";
import type { Packing, Work } from "./layoutWork";
import type { Layout } from "./pack";

// The map is laid out off the page's thread, a few pieces at a time: each
// group is independent of the others, so a handful of workers share them
// out and the page stays free to scroll, type and leave. Packing the
// finished groups into the room goes the same way. Where a worker can't be
// made, the work is dynamically imported and run on this thread instead,
// keeping layout code out of the main-thread connections bundle.

type Task = { work: Work; done: (result: Group | Layout) => void; worker?: Worker };

// One core is left for the page itself.
const WORKERS = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
// Keep warm workers briefly between group layout, packing, and resizes so we
// don't tear down and cold-spawn a worker on consecutive phases.
const IDLE_TTL_MS = 8_000;

const waiting: Task[] = [];
const working = new Set<Task>();
const idle: Worker[] = [];
let unavailable = false;
let here: number | undefined;
let idleTimer: number | undefined;
let fallbackPerform: ((work: Work) => Group | Layout) | undefined;

function spawn(): Worker | null {
  try {
    return new Worker(new URL("./layout.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
}

function clearIdleTimer() {
  if (idleTimer !== undefined) {
    window.clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

function scheduleIdleCleanup() {
  clearIdleTimer();
  if (idle.length === 0) return;
  idleTimer = window.setTimeout(() => {
    idleTimer = undefined;
    if (waiting.length === 0 && working.size === 0) {
      for (const worker of idle.splice(0)) worker.terminate();
    }
  }, IDLE_TTL_MS);
}

// Without workers: dynamically load layoutWork only if needed.
function workHere() {
  if (here !== undefined) return;
  here = window.setTimeout(() => {
    here = undefined;
    const task = waiting.shift();
    if (!task) return;
    if (fallbackPerform) {
      task.done(fallbackPerform(task.work));
      workHere();
      return;
    }
    void import("./layoutWork").then((mod) => {
      fallbackPerform = mod.perform;
      task.done(fallbackPerform(task.work));
      workHere();
    });
  });
}

function giveUpOnWorkers() {
  unavailable = true;
  clearIdleTimer();
  for (const task of working) {
    task.worker?.terminate();
    waiting.unshift(task);
  }
  working.clear();
  for (const worker of idle.splice(0)) worker.terminate();
  workHere();
}

function next() {
  if (unavailable) return workHere();
  if (waiting.length > 0) clearIdleTimer();
  while (waiting.length > 0 && working.size < WORKERS) {
    const worker = idle.pop() ?? spawn();
    if (!worker) return giveUpOnWorkers();
    const task = waiting.shift() as Task;
    task.worker = worker;
    working.add(task);
    worker.onmessage = (event: MessageEvent<Group | Layout>) => {
      working.delete(task);
      idle.push(worker);
      task.done(event.data);
      next();
    };
    // The worker's script didn't load or run: nothing it holds will finish.
    worker.onerror = giveUpOnWorkers;
    worker.postMessage(task.work);
  }
  if (waiting.length === 0 && working.size === 0) {
    scheduleIdleCleanup();
  }
}

// Does one piece of work and hands the result to `done`. The returned
// function calls it off: work still waiting is dropped, work under way is
// stopped.
function run(task: Task): () => void {
  waiting.push(task);
  next();
  return () => {
    const queued = waiting.indexOf(task);
    if (queued !== -1) waiting.splice(queued, 1);
    if (working.delete(task)) task.worker?.terminate();
    // After the caller has called off everything it means to: a whole map
    // is called off piece by piece, and a freed worker mustn't pick up a
    // piece that is about to go too.
    queueMicrotask(next);
  };
}

export function layOutGroup(job: GroupJob, done: (group: Group) => void): () => void {
  return run({ work: { group: job }, done: (result) => done(result as Group) });
}

export function packGroups(packing: Packing, done: (layout: Layout) => void): () => void {
  return run({ work: { pack: packing }, done: (result) => done(result as Layout) });
}
