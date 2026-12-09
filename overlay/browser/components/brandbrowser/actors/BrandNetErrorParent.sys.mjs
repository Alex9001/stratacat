/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandBrowserGlue } from "resource:///modules/brandbrowser/BrandBrowserGlue.sys.mjs";
import { BrandTunnelManager } from "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs";

function unredirectedRequestMethod(channel) {
  if (!channel) {
    return null;
  }
  let httpChannel = null;
  try {
    httpChannel = channel instanceof Ci.nsIHttpChannel
      ? channel
      : channel.QueryInterface?.(Ci.nsIHttpChannel);
  } catch {
    return null;
  }
  if (!httpChannel) {
    return null;
  }
  const redirects = httpChannel.loadInfo?.redirectChainIncludingInternalRedirects;
  return Array.isArray(redirects) && redirects.length === 0
    ? httpChannel.requestMethod
    : null;
}

export class BrandNetErrorParent extends JSWindowActorParent {
  receiveMessage({ name, data }) {
    const context = this.browsingContext;
    if (context.parent || context.currentWindowGlobal !== this.manager ||
        !/^about:neterror(?:[?#]|$)/.test(this.manager.documentURI?.spec)) {
      return null;
    }
    const uci = context.originAttributes.userContextId;
    if (name === "BrandNetError:Query") {
      const details = BrandTunnelManager.getBlockDetails(uci);
      if (!details?.blocked) {
        return null;
      }
      this.brandUuid = details.brandUuid;
      this.lastStatus = details.status;
      this.unsubscribe ??= BrandCatalog.subscribe(topic => {
        if (topic !== "status" || !this.brandUuid || context.currentWindowGlobal !== this.manager) {
          return;
        }
        const status = BrandTunnelManager.getTunnelStatus(this.brandUuid);
        if (status === "connected" && this.lastStatus !== status &&
            BrandCatalog.getCachedBrandByContextId(uci)?.uuid === this.brandUuid) {
          this.sendAsyncMessage("BrandNetError:StatusUpdate", { status });
        }
        this.lastStatus = status;
      });
      const parentFailed = this.manager.failedChannel;
      const isSafeReload = parentFailed
        ? unredirectedRequestMethod(parentFailed) === "GET"
        : data?.requestMethod === "GET";
      return { ...details, isSafeReload };
    }

    const brand = BrandCatalog.getCachedBrandByContextId(uci);
    if (!brand || brand.uuid !== this.brandUuid) {
      return null;
    }
    if (name === "BrandNetError:Reconnect") {
      Promise.resolve(BrandTunnelManager.reconnect(brand.uuid)).catch(console.error);
      return null;
    }
    if (name === "BrandNetError:OpenSettings") {
      Promise.resolve(BrandBrowserGlue.getWindowController(context.topChromeWindow))
        .then(controller => controller?.dialogs?.openEditor(brand))
        .catch(console.error);
    }
    return null;
  }

  didDestroy() {
    this.unsubscribe?.();
  }
}
