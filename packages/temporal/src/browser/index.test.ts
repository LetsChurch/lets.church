import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('uses Kernel by default, and nothing without its key', async () => {
  vi.stubEnv('BROWSER_PROVIDER', undefined);
  vi.stubEnv('KERNEL_API_KEY', '');
  expect((await import('./index')).hostedBrowserProvider()).toBeNull();
  vi.resetModules();
  vi.stubEnv('KERNEL_API_KEY', 'key');
  const { hostedBrowserProvider } = await import('./index');
  expect(hostedBrowserProvider()?.id).toBe('kernel');
});

test('refuses an unknown provider', async () => {
  vi.stubEnv('BROWSER_PROVIDER', 'nope');
  await expect(import('./index')).rejects.toThrow();
});
