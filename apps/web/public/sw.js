// The service worker of the web app: it lets the app open without a connection, and shows system notifications. What
// the API answers is never kept.
const CACHE = "vitask";
/** The one page of the app, whatever its address. */
const PAGE = "/";
const isPage = ({ mode }, path) => mode === "navigate" && /^\/(dashboard)?\/?$/.test(path);
const isFile = (path) =>
  /^\/(assets|icons)\/|^\/(theme\.js|favicon\.ico|app\.webmanifest)$/.test(path);

/** Keeps the page. A new version of it needs other files, so those of the last one go first. */
async function keepPage(response) {
  const cache = await caches.open(CACHE);
  const kept = await cache.match(PAGE);
  const html = await response.clone().text();
  if (kept && (await kept.text()) === html) return html;
  await caches.delete(CACHE);
  await (await caches.open(CACHE)).put(PAGE, response);
  return html;
}

/** From the network, so that the app is never out of date, and from the cache only without a connection. */
async function answer(request, key, keep) {
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const kept = await caches.match(key);
    if (kept) return kept;
    throw error;
  }
  if (response.ok) await keep(response.clone());
  return response;
}

addEventListener("install", (event) => {
  // The page that installs this was loaded without it, so its files are fetched again to keep them.
  const install = async () => {
    const html = await keepPage(await fetch(PAGE));
    const files = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(([, path]) => path);
    await (await caches.open(CACHE)).addAll(files.filter(isFile));
    await skipWaiting();
  };
  event.waitUntil(install());
});

addEventListener("activate", (event) => event.waitUntil(clients.claim()));

addEventListener("fetch", (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (request.method !== "GET" || origin !== location.origin) return;
  if (isPage(request, pathname)) event.respondWith(answer(request, PAGE, keepPage));
  else if (isFile(pathname))
    event.respondWith(
      answer(request, request, async (response) =>
        (await caches.open(CACHE)).put(request, response),
      ),
    );
});

const windows = () => clients.matchAll({ type: "window", includeUncontrolled: true });

// Every open tab sends what the user should see; the same `tag` makes it one notification.
addEventListener("message", (event) => {
  const { title, body, tag } = event.data;
  const show = async () => {
    // Whoever looks at the app sees it there.
    if ((await windows()).some(({ focused }) => focused)) return;
    await registration.showNotification(title, { body, tag, icon: "/icons/192.png" });
  };
  event.waitUntil(show());
});

addEventListener("notificationclick", (event) => {
  event.notification.close();
  const open = async () => {
    const [first] = await windows();
    return first ? first.focus() : clients.openWindow("/dashboard");
  };
  event.waitUntil(open());
});
