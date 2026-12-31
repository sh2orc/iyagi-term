type Scene = typeof import("./officeGraphScene");

/**
 * Loads the graph's 3D scene module once, and tries again after a load that failed.
 *
 * Chromium keeps a failed module fetch for the life of the page: the same `import()` is refused from then on without
 * asking the network, so the 3D picture stayed away until a reload. Its error ends with the address it could not
 * fetch, and the next try asks for that address under a new query, which the browser has not tried. WebKit names no
 * address and fetches the same one again by itself.
 *
 * shortcut: a file the module imports (three is its own file on the dev server) stays refused in both engines once it
 * failed, whatever the module's own address; that still takes a reload. Load it through here too if it comes to matter.
 */
export function sceneLoader(get: (address?: string) => Promise<Scene>) {
  let scene: Promise<Scene> | undefined, address: string | undefined, tries = 0;
  return () => scene ??= get(address).catch(error => {
    scene = undefined;
    try {
      const failed = new URL(String(error?.message).split(" ").pop()!);
      // Only this page's own file is asked for again: the text of an error is not an address to trust further.
      if (failed.origin === location.origin) {
        failed.searchParams.set("retry", String(++tries));
        address = failed.href;
      }
    } catch { /* no address in the message: the plain import is tried again */ }
    throw error;
  });
}

export const loadGraphScene = sceneLoader(address => address ? import(/* @vite-ignore */ address) : import("./officeGraphScene"));

/**
 * Asks for the scene module again while the graph stays open after a load that failed, so that a connection that
 * dropped for a moment does not leave the plain picture until someone closes and opens the graph. `loaded` runs once
 * the module is there; the returned function ends the asking (the graph was closed).
 *
 * Five tries over a minute. After them nothing runs by itself: the tries start over when the browser says the network
 * is back or the page is shown again (a laptop that slept, a phone back from another app). The next opening of the
 * graph is a try as before.
 * shortcut: a server that stays away for over a minute while the page stays shown and online goes unnoticed until
 * the graph is opened again, add a slow repeat if that comes to matter.
 */
export function retryScene(load: () => Promise<unknown>, loaded: () => void, delays = [2_000, 4_000, 8_000, 16_000, 30_000]) {
  let timer: ReturnType<typeof setTimeout> | undefined, tries = 0, ended = false, spent = false;
  const wait = () => {
    if (tries < delays.length) timer = setTimeout(() => load().then(() => { if (!ended) loaded(); }, () => { if (!ended) wait(); }), delays[tries++]);
    else spent = true;
  };
  // A sign that arrives while tries are still under way, or while nobody can see the page, starts nothing.
  const again = () => {
    if (!spent || document.hidden) return;
    spent = false;
    tries = 0;
    wait();
  };
  window.addEventListener("online", again);
  document.addEventListener("visibilitychange", again);
  wait();
  return () => {
    ended = true;
    clearTimeout(timer);
    window.removeEventListener("online", again);
    document.removeEventListener("visibilitychange", again);
  };
}
