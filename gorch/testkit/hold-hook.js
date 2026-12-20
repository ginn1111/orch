// Preloaded (`node --import`) into the watcher process by `world.poll()`.
// A real step keeps CAO's POST open for minutes, so gorch abandons the POST after `submitGraceMs` and follows the step by job id.
// Waiting out a wall-clock grace in a test is a race: the fake CAO does real work (git commits) inside the same POST, and a loaded
// machine can push that past any grace. Instead the fake marks a step it holds open with `x-fake-held` (sent with the headers),
// and this hook ends the submit grace at that moment, exactly as the timer would have, so the outcome never depends on timing.
const controllers = new WeakMap();
const NativeAbortController = globalThis.AbortController;
globalThis.AbortController = class extends NativeAbortController {
  constructor() {
    super();
    controllers.set(this.signal, this);
  }
};

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const res = await nativeFetch(url, init);
  if (res.headers.get('x-fake-held')) controllers.get(init?.signal)?.abort();
  return res;
};
