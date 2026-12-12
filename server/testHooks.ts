// The gate for everything test-only: the /api/test/* routes and the scripted
// Claude stub. On only when e2e starts the server with E2E_TESTING=1, and
// never in production, whatever else is set.
export function testHooksEnabled(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): boolean {
  return env.E2E_TESTING === '1' && env.NODE_ENV !== 'production';
}
