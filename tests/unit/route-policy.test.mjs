import assert from "node:assert/strict";
import test from "node:test";
import { isRoutedBrand, resolveRoutePolicy, routeStatus } from "../../overlay/browser/components/brandbrowser/core/BrandRoutePolicy.mjs";

for (const type of ["openvpn", "wireguard"]) {
  test(type + " status follows the enforced route", () => {
    for (const status of ["failed", "blocked", "unavailable"]) {
      const optional = resolveRoutePolicy({ type, status, failClosed: false });
      assert.equal(optional.action, "direct");
      assert.equal(routeStatus(optional), "fallback");
      for (const failClosed of [true, undefined]) {
        const mandatory = resolveRoutePolicy({ type, status, failClosed });
        assert.equal(mandatory.action, "block");
        assert.equal(routeStatus(mandatory), "blocked");
      }
    }
    for (const failClosed of [true, false]) {
      for (const status of ["pending", "starting"]) {
        const waiting = resolveRoutePolicy({ type, status, failClosed });
        assert.equal(waiting.action, "block");
        assert.equal(waiting.mandatory, failClosed);
        assert.equal(routeStatus(waiting), "pending");
      }
      const ready = resolveRoutePolicy({ type, status: "running", failClosed });
      assert.equal(ready.action, "tunnel");
      assert.equal(routeStatus(ready), "connected");
    }
  });
}

test("routed brands have a non-direct route type", () => {
  for (const route of [null, undefined, {}, { type: "" }, { type: "direct" }]) {
    assert.equal(isRoutedBrand(route), false);
  }
  for (const type of ["http", "socks5", "wireguard", "openvpn"]) {
    assert.equal(isRoutedBrand({ type, failClosed: false }), true);
  }
});
