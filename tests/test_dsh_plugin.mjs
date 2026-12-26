import assert from 'node:assert/strict';
import * as plugin from '../packages/dsh-plugin/index.js';

// DSH 0.4 loads named exports; a default-only wrapper would drop `inject` and
// the Host would read webServer before it is available.
assert.equal(plugin.default, undefined);
assert.equal(typeof plugin.apply, 'function');
assert.deepEqual(plugin.inject, ['webServer']);

const routes = new Map();
let cleanup;
const ctx = {
  webServer: {
    register(route) {
      assert.ok(!routes.has(`${route.kind} ${route.path}`), `duplicate route ${route.path}`);
      routes.set(`${route.kind} ${route.path}`, route);
      return () => routes.delete(`${route.kind} ${route.path}`);
    },
  },
  effect(effect) {
    cleanup = effect();
    return cleanup;
  },
};

plugin.apply(ctx, {});
const expected = [
  'exact /omicsds/api/health',
  'exact /omicsds/api/catalog',
  'exact /omicsds/api/library/create',
  'exact /omicsds/api/library/register',
];
assert.deepEqual([...routes.keys()].sort(), expected.sort());
for (const route of routes.values()) {
  assert.equal(typeof route.handler, 'function');
  assert.equal(route.auth, undefined, 'routes keep the DSH default authenticated policy');
}
assert.equal(typeof cleanup, 'function');
cleanup();
assert.equal(routes.size, 0);

assert.throws(() => plugin.apply({ effect(fn) { fn(); } }, {}), /webServer service is unavailable/);
console.log(`omicsds DSH host smoke ok: ${expected.length} routes`);
