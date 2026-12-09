/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export class BrandNetErrorChild extends JSWindowActorChild {
  async handleEvent(event) {
    const doc = event.target;
    if (event.type !== "DOMContentLoaded" || this.browsingContext.parent ||
        doc !== this.document || !/^about:neterror(?:[?#]|$)/.test(doc.documentURI)) {
      return;
    }
    // The error document's own channel is a GET even for a failed POST.
    // Check loadInfo.redirectChain (HTTP redirects that can turn POST into GET;
    // DocumentChannel process handoff adds a benign internal redirect entry in
    // the child while WindowGlobalParent.failedChannel verifies all redirects).
    const channel = this.docShell.failedChannel;
    const isHttp = channel instanceof Ci.nsIHttpChannel;
    const redirects = channel?.loadInfo?.redirectChain ??
      channel?.loadInfo?.redirectChainIncludingInternalRedirects;
    const requestMethod = isHttp && redirects?.length === 0 ? channel.requestMethod : null;
    const details = await Promise.resolve(
      this.sendQuery("BrandNetError:Query", { requestMethod }),
    ).catch(() => null);
    if (!details?.blocked || doc !== this.document) {
      return;
    }
    doc.l10n.addResourceIds(["browser/brandbrowser.ftl"]);
    const create = (tag, id, args) => {
      const node = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
      if (id) {
        doc.l10n.setAttributes(node, "brandbrowser-neterror-" + id, args);
      }
      return node;
    };
    const main = create("main");
    main.id = "brandbrowser-kill-switch";
    main.className = "container";
    const headline = create("h1", "title");
    const title = doc.querySelector("title");
    if (title) {
      doc.l10n.setAttributes(title, "brandbrowser-neterror-title");
    }
    const profile = create("p", "profile", { brand: details.brandName ?? "", route: details.routeType ?? "" });
    const reason = create("p", "reason", { code: details.reasonCode ?? "tunnel_unavailable" });
    const button = (id, action) => {
      const node = create("button", id);
      node.type = "button";
      node.addEventListener("click", action);
      return node;
    };
    const reload = () => this.contentWindow.location.reload();
    const controls = create("div");
    controls.className = "button-container";
    controls.append(
      button("reconnect", () => this.sendAsyncMessage("BrandNetError:Reconnect")),
      button("settings", () => this.sendAsyncMessage("BrandNetError:OpenSettings")),
      button("retry", reload),
    );
    this.safeReload = details.isSafeReload === true &&
      (!isHttp || requestMethod === "GET");
    this.autoReload = create("input");
    this.autoReload.type = "checkbox";
    this.autoReload.checked = this.safeReload;
    this.autoReload.disabled = !this.safeReload;
    const label = create("label");
    label.append(this.autoReload, create("span", "auto-reload"));
    main.append(headline, profile, reason, controls, label);
    doc.body.replaceChildren(main);
    this.reloadIfConnected();
  }

  receiveMessage({ name, data }) {
    if (name === "BrandNetError:StatusUpdate") {
      this.connected = data.status === "connected";
      this.reloadIfConnected();
    }
  }

  reloadIfConnected() {
    if (this.connected && this.safeReload && this.autoReload?.checked) {
      this.connected = false;
      this.contentWindow.location.reload();
    }
  }
}
