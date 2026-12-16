// Browser side of web push (docs/notifications.md). Every function here runs
// only in the browser.

const SERVICE_WORKER = '/push-sw.js';

export type PushSupport = 'supported' | 'needs-install' | 'unsupported';

/** iOS and iPadOS only offer push to sites added to the Home Screen. */
export function getPushSupport(): PushSupport {
  if (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  ) {
    return 'supported';
  }
  const isIos =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    // iPadOS reports itself as a Mac, but no Mac has a touch screen.
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  return isIos ? 'needs-install' : 'unsupported';
}

export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function encodeBase64Url(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

const OWNER_KEY = 'lc-push-user';

/**
 * Who turned push on in this browser. Browsers replace subscriptions now and
 * then; this is how we know to register the new one, and not to when someone
 * else has signed in on the same computer.
 */
export function rememberPushOwner(appUserId: string | null) {
  try {
    if (appUserId) localStorage.setItem(OWNER_KEY, appUserId);
    else localStorage.removeItem(OWNER_KEY);
  } catch {
    // Without storage, a replaced subscription has to be turned on again.
  }
}

export function isPushOwner(appUserId: string) {
  try {
    return localStorage.getItem(OWNER_KEY) === appUserId;
  } catch {
    return false;
  }
}

export async function getSubscription(): Promise<PushSubscription | null> {
  const registration =
    await navigator.serviceWorker.getRegistration(SERVICE_WORKER);
  return (await registration?.pushManager.getSubscription()) ?? null;
}

export function usesKey(subscription: PushSubscription, publicKey: string) {
  const key = subscription.options.applicationServerKey;
  return key !== null && encodeBase64Url(key) === publicKey;
}

/** Call after permission was granted. Replaces one made with an older key. */
export async function subscribe(publicKey: string) {
  await navigator.serviceWorker.register(SERVICE_WORKER);
  const registration = await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  if (existing && !usesKey(existing, publicKey)) await existing.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decodeBase64Url(publicKey),
  });
  const p256dh = subscription.getKey('p256dh');
  const auth = subscription.getKey('auth');
  if (!p256dh || !auth) throw new Error('Push subscription has no keys');
  return {
    endpoint: subscription.endpoint,
    p256dh: encodeBase64Url(p256dh),
    auth: encodeBase64Url(auth),
  };
}
