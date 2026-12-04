/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

"use strict";

var BrandDrawer = class {
  constructor(controller, parent) {
    this.controller = controller;
    this.version = 0;
    this.view = "bookmarks";
    this.isOpen = false;
    this.clearingHistory = new Set();
    this.root = controller.element("aside", "brandbrowser-drawer");
    this.root.id = "brandbrowser-drawer";
    this.root.inert = true;
    this.root.setAttribute("aria-labelledby", "brandbrowser-drawer-title");

    const header = controller.element("header", "brandbrowser-drawer-header");
    this.title = controller.element("h2");
    this.title.id = "brandbrowser-drawer-title";
    this.closeButton = controller.button("close-drawer", () => this.close(), "brandbrowser-drawer-close");
    this.closeButton.textContent = "×";
    header.append(this.title, this.closeButton);

    const navigation = controller.label(controller.element("nav", "brandbrowser-drawer-nav"), "drawer-views");
    this.buttons = new Map();
    for (const view of ["bookmarks", "history", "downloads"]) {
      const button = controller.button("drawer-" + view, () => this.selectView(view));
      this.buttons.set(view, button);
      navigation.append(button);
    }

    this.historyActions = controller.element("div", "brandbrowser-drawer-actions");
    this.search = controller.label(controller.element("input"), "history-search");
    this.search.type = "search";
    this.search.addEventListener("input", () => this.render());
    this.clearButton = controller.button("history-clear", () => controller.run(async () => {
      const uuid = controller.active_brand_uuid;
      if (!uuid || !this.data?.history?.length || this.clearingHistory.has(uuid)) {
        return;
      }
      this.clearingHistory.add(uuid);
      this.clearButton.disabled = true;
      try {
        await controller.backend.clearBrandHistory(uuid);
      } finally {
        this.clearingHistory.delete(uuid);
        if (uuid === controller.active_brand_uuid) {
          this.data = null;
          await this.refresh();
        }
      }
    }));
    this.historyActions.append(this.search, this.clearButton);

    this.reveal = controller.button("open-download-folder", () => controller.run(() => {
      const directory = this.downloadDirectory;
      if (directory && this.data) {
        controller.revealDirectory(directory);
      }
    }));
    this.results = controller.element("div", "brandbrowser-drawer-results");
    this.root.append(header, navigation, this.historyActions, this.reveal, this.results);
    parent.append(this.root);
    controller.listen(this.root, "keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.close();
      }
    });
  }

  toggle() {
    if (this.isOpen) {
      this.close();
    } else if (this.controller.activeBrand) {
      this.isOpen = true;
      this.root.inert = false;
      this.root.classList.add("is-open");
      this.controller.rail.setDrawerOpen(true);
      this.onBrandChanged();
      this.closeButton.focus();
    }
  }

  close(restoreFocus = true) {
    if (!this.isOpen) {
      return;
    }
    this.isOpen = false;
    this.version++;
    this.data = null;
    this.results.replaceChildren();
    this.root.inert = true;
    this.root.classList.remove("is-open");
    this.controller.rail.setDrawerOpen(false);
    if (restoreFocus) {
      this.controller.rail.libraryButton.focus();
    }
  }

  onBrandChanged() {
    this.search.value = "";
    this.data = null;
    if (!this.controller.activeBrand) {
      this.close(false);
      return;
    }
    this.refresh();
  }

  async refresh() {
    if (!this.isOpen) {
      return;
    }
    const { controller } = this;
    const brand = controller.activeBrand;
    if (!brand) {
      this.close(false);
      return;
    }
    const version = ++this.version;
    this.failed = false;
    this.render();
    try {
      const data = await controller.backend.getBrandLibrary(brand.uuid);
      if (version === this.version && brand.uuid === controller.active_brand_uuid) {
        this.data = data;
        this.render();
      }
    } catch {
      if (version === this.version) {
        this.data = null;
        this.failed = true;
        this.render();
      }
    }
  }

  selectView(view) {
    this.view = view;
    this.render();
  }

  get downloadDirectory() {
    return this.data?.downloadDir || this.controller.activeBrand?.downloadDir;
  }

  render() {
    const { controller } = this;
    const brand = controller.activeBrand;
    if (!this.isOpen || !brand) {
      return;
    }
    controller.label(this.title, "drawer-title", { brand: brand.name });
    this.historyActions.hidden = this.view !== "history";
    this.clearButton.disabled = !this.data?.history?.length || this.clearingHistory.has(brand.uuid);
    this.reveal.hidden = this.view !== "downloads";
    this.reveal.disabled = !this.data || !this.downloadDirectory;
    for (const [view, button] of this.buttons) {
      button.setAttribute("aria-pressed", String(view === this.view));
    }
    this.results.replaceChildren();
    if (!this.data) {
      this.results.append(this.empty(this.failed ? "library-error" : "library-loading"));
      return;
    }

    switch (this.view) {
      case "bookmarks":
        this.addSection(this.data.pinnedApps ?? [], "pinned-apps", "pinned-empty");
        this.addSection(this.data.bookmarks ?? [], "bookmarks-title", "bookmarks-empty");
        break;
      case "history": {
        const query = this.search.value.trim().toLocaleLowerCase();
        const history = (this.data.history ?? []).filter(item =>
          [item.title, item.url].some(value => value?.toLocaleLowerCase().includes(query))
        );
        this.addSection(history, null, query ? "history-no-results" : "history-empty");
        break;
      }
      case "downloads":
        this.addSection(this.data.downloads ?? [], null, "downloads-empty");
        break;
    }
  }

  empty(id) {
    const message = this.controller.label(this.controller.element("p", "brandbrowser-empty"), id);
    message.setAttribute("role", "status");
    return message;
  }

  addSection(entries, heading, emptyId) {
    const { controller } = this;
    if (heading) {
      this.results.append(controller.label(controller.element("h3"), heading));
    }
    if (!entries.length) {
      this.results.append(this.empty(emptyId));
      return;
    }
    const uuid = controller.active_brand_uuid;
    const list = controller.element("ul", "brandbrowser-library-list");
    for (const entry of entries) {
      const item = controller.element("li");
      const url = this.view !== "downloads" && controller.webURL(entry.url);
      const row = controller.element(url ? "button" : "div", "brandbrowser-library-row");
      if (url) {
        row.type = "button";
        row.title = url;
        row.addEventListener("click", () => controller.run(() => {
          if (uuid === controller.active_brand_uuid) {
            controller.newTab(uuid, url);
          }
        }));
      }
      const title = controller.element("span");
      title.textContent = entry.title || entry.name || url || entry.url || "";
      row.append(title);
      if (Number.isFinite(entry.timestamp)) {
        const time = controller.element("time");
        time.textContent = new Date(entry.timestamp).toLocaleString();
        row.append(time);
      }
      item.append(row);
      list.append(item);
    }
    this.results.append(list);
  }

  destroy() {
    this.close(false);
    this.root.remove();
  }
};
