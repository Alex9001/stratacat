/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrandDarkModeService:
    "resource:///modules/brandbrowser/BrandDarkModeService.sys.mjs",
});

export class BrandDarkModeParent extends JSWindowActorParent {
  async receiveMessage({ name }) {
    if (name !== "BrandDarkMode:QueryState") {
      return undefined;
    }

    const context = this.browsingContext;
    const browser = context?.top?.embedderElement;
    if (!browser || context.currentWindowGlobal !== this.manager) {
      return undefined;
    }

    const state =
      await lazy.BrandDarkModeService.getEffectiveConfigForBrowser(browser);
    if (context.currentWindowGlobal !== this.manager) {
      return undefined;
    }

    const config = state?.config ?? null;
    return {
      revision:
        state?.revision ??
        Services.ppmm.sharedData.get("Stratacat:DarkMode")?.revision ??
        0,
      config,
      active: Boolean(config && config.mode !== "off" &&
        state.eligible !== false && state.active !== false),
    };
  }
}
