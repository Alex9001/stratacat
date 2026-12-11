/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

"use strict";

var BrandRail = class {
  constructor(controller, root) {
    this.controller = controller;
    this.root = root;
    this.collapsed = new Set();
    this.statusNodes = new Map();
    this.statusSignatures = new Map();
    this.orderedBrands = [];
    controller.label(root, "rail");
    this.list = controller.element("div", "brandbrowser-rail-list");
    const actions = controller.element("div", "brandbrowser-rail-actions");
    const buttons = [
      ["add-action", "+", () => controller.dialogs.openEditor()],
      ["switch-action", "⌕", () => controller.dialogs.openQuickSwitcher()],
      ["library-action", "☰", () => controller.drawer.toggle()],
    ];
    for (const [id, symbol, action] of buttons) {
      const button = controller.button(id, action, "brandbrowser-rail-action");
      button.textContent = symbol;
      actions.append(button);
      if (id === "library-action") {
        this.libraryButton = button;
        button.setAttribute("aria-controls", "brandbrowser-drawer");
        button.setAttribute("aria-expanded", "false");
      } else if (id === "switch-action") {
        button.setAttribute("aria-keyshortcuts", "Control+Alt+K");
      }
    }
    this.root.replaceChildren(this.list, actions);

    const { document } = controller;
    this.menu = document.createXULElement("menupopup");
    this.menu.id = "brandbrowser-context-menu";
    (document.getElementById("mainPopupSet") ?? document.documentElement).append(this.menu);
    this.menu.addEventListener("popuphidden", () => this.menu.replaceChildren());
    this.root.addEventListener("contextmenu", event => {
      if (event.defaultPrevented || event.target?.closest?.(".brandbrowser-rail-brand")) {
        return;
      }
      event.preventDefault();
      this.openRailMenu(event);
    });
  }

  render() {
    const { controller } = this;
    const focused = controller.document.activeElement;
    const focusedUuid = this.list.contains(focused) ? focused.dataset.uuid : null;
    const pinned = [];
    const ungrouped = [];
    const groups = new Map();
    for (const brand of controller.availableBrands) {
      if (brand.pinned) {
        pinned.push(brand);
      } else if (!brand.group) {
        ungrouped.push(brand);
      } else {
        if (!groups.has(brand.group)) {
          groups.set(brand.group, []);
        }
        groups.get(brand.group).push(brand);
      }
    }

    this.statusNodes.clear();
    this.statusSignatures.clear();
    this.list.replaceChildren();
    this.orderedBrands = [...pinned, ...ungrouped, ...Array.from(groups.values()).flat()];

    const pinnedSection = controller.label(controller.element("section",
      "brandbrowser-rail-section brandbrowser-rail-pinned"), "rail-pinned");
    if (pinned.length) {
      pinnedSection.append(...pinned.map(brand => this.brandButton(brand)));
      this.list.append(pinnedSection);
    }
    this.list.append(...ungrouped.map(brand => this.brandButton(brand)));

    for (const [group, brands] of groups) {
      const details = controller.element("details", "brandbrowser-rail-section brandbrowser-rail-group");
      details.open = !this.collapsed.has(group);
      const summary = controller.element("summary");
      summary.textContent = group;
      summary.title = group;
      details.addEventListener("toggle", () => {
        if (details.isConnected) {
          if (details.open) {
            this.collapsed.delete(group);
          } else {
            this.collapsed.add(group);
          }
        }
      });
      details.append(summary, ...brands.map(brand => this.brandButton(brand)));
      this.list.append(details);
    }
    if (focusedUuid) {
      this.statusNodes.get(focusedUuid)?.parentElement.focus({ preventScroll: true });
    }
    this.libraryButton.disabled = !controller.activeBrand;
    this.updateStatus();
    controller.queueStatus();
  }

  brandButton(brand) {
    const { controller } = this;
    const button = controller.element("button", "brandbrowser-rail-brand");
    button.type = "button";
    button.dataset.uuid = brand.uuid;
    button.title = brand.name;
    button.setAttribute("tooltiptext", brand.name);
    button.setAttribute("aria-label", brand.name);
    button.setAttribute("data-l10n-attrs", "tooltiptext");
    if (brand.uuid === controller.active_brand_uuid) {
      button.setAttribute("aria-current", "true");
    }
    button.style.setProperty("--brandbrowser-avatar-accent", controller.accent(brand));
    const status = controller.element("span", "brandbrowser-rail-status");
    this.statusNodes.set(brand.uuid, status);
    button.append(controller.avatar(brand), status);
    button.addEventListener("click", () => controller.run(() => {
      const status = controller.backend.getBrandStatus?.(brand.uuid) ?? {};
      if (status.agent === "handoff") {
        controller.drawer.openAgentWatch(brand.uuid);
      } else {
        controller.switchBrand(brand.uuid);
      }
    }));
    button.addEventListener("contextmenu", event => {
      event.preventDefault();
      this.openMenu(brand, button, event);
    });
    button.draggable = true;
    button.addEventListener("dragstart", event => {
      this.dragged = brand.uuid;
      event.dataTransfer.setData("application/x-brandbrowser-uuid", brand.uuid);
      event.dataTransfer.effectAllowed = "move";
    });
    button.addEventListener("dragend", () => {
      this.dragged = null;
      this.clearDropMarker();
    });
    button.addEventListener("dragover", event => {
      if (this.dragged && this.dragged !== brand.uuid) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const bounds = button.getBoundingClientRect();
        const after = event.clientY >= (bounds.top + bounds.bottom) / 2;
        this.clearDropMarker();
        this.dropTarget = button;
        button.dataset.drop = after ? "after" : "before";
      }
    });
    button.addEventListener("dragleave", event => {
      if (this.dropTarget === button && !button.contains(event.relatedTarget)) {
        this.clearDropMarker();
      }
    });
    button.addEventListener("drop", event => {
      if (!this.dragged || this.dropTarget !== button) {
        return;
      }
      event.preventDefault();
      const source = this.dragged;
      const next = button.nextElementSibling?.dataset.uuid;
      const beforeUuid = button.dataset.drop === "before" ? brand.uuid : next ?? null;
      this.clearDropMarker();
      this.dragged = null;
      if (source !== beforeUuid) {
        controller.run(async () => {
          await controller.backend.moveBrand(source, {
            beforeUuid,
            group: brand.pinned ?
              controller.brandsByUuid.get(source)?.group ?? "" : brand.group ?? "",
            pinned: Boolean(brand.pinned),
          });
          await controller.refreshBrands();
        });
      }
    });
    return button;
  }

  clearDropMarker() {
    if (this.dropTarget) {
      delete this.dropTarget.dataset.drop;
      this.dropTarget = null;
    }
  }

  updateStatus() {
    const { controller } = this;
    for (const [uuid, node] of this.statusNodes) {
      const brand = controller.brandsByUuid.get(uuid);
      if (brand) {
        const status = controller.backend.getBrandStatus?.(uuid) ?? {};
        const types = controller.badgeTypes(brand, status);
        const reason = types.includes("agentHandoff") ? status.agentReason ?? "" : "";
        const signature = JSON.stringify([brand.name, types, reason]);
        if (this.statusSignatures.get(uuid) === signature) {
          continue;
        }
        const warning = controller.unprotectedMode(brand);
        if (warning || types.includes("fallback")) {
          node.parentElement.setAttribute("data-vpn-unprotected", "true");
        } else {
          node.parentElement.removeAttribute("data-vpn-unprotected");
        }
        controller.label(node.parentElement, "rail-brand-status", {
          warning: warning ?? "none",
          brand: brand.name,
          audio: types.includes("audio") ? "on" : "off",
          capture: types.includes("capture") ? "on" : "off",
          upload: types.includes("upload") ? "on" : "off",
          vpn: types.find(type => ["connected", "blocked", "fallback", "disconnected", "pending"].includes(type)) ?? "none",
          state: types.some(type => type.startsWith("agent")) ? status.agent : "idle",
          reason,
          reasonState: reason ? "some" : "none",
        });
        node.replaceChildren(...controller.railBadges(types, reason));
        this.statusSignatures.set(uuid, signature);
      }
    }
  }

  openMenu(brand, button, event) {
    const { controller } = this;
    if (controller.singleProfileMode) {
      return;
    }
    const agentState = controller.backend.getBrandStatus?.(brand.uuid)?.agent;
    const agentActions = [];
    if (["active", "paused", "handoff"].includes(agentState)) {
      agentActions.push(
        ["agent-watch-menu", () => controller.drawer.openAgentWatch(brand.uuid)],
        agentState === "paused" ?
          ["agent-resume-menu", async () => controller.backend.resumeBrandAgent?.(brand.uuid)] :
          ["agent-pause-menu", async () => controller.backend.pauseBrandAgent?.(brand.uuid)],
        ["agent-take-over-menu", async () =>
          controller.backend.takeOverBrandAgent?.(brand.uuid, undefined, controller.window)],
        ["agent-stop-menu", async () => controller.backend.stopBrandAgent?.(brand.uuid)],
      );
    }
    const actions = [
      ...agentActions,
      ["edit-menu", () => controller.dialogs.openEditor(brand)],
      ["new-tab-menu", () => controller.newTab(brand.uuid)],
      ["new-window-menu", () => controller.openInNewWindow(brand.uuid)],
      [brand.pinned ? "unpin-menu" : "pin-menu", async () => {
        await controller.backend.moveBrand(brand.uuid, {
          beforeUuid: null,
          group: brand.group ?? "",
          pinned: !brand.pinned,
        });
        await controller.refreshBrands();
      }],
      ["archive-menu", async () => {
        await controller.backend.archiveBrand(brand.uuid);
        await controller.refreshBrands();
      }],
      ["delete-menu", () => controller.dialogs.confirmDelete(brand)],
    ];
    const items = actions.map(([id, action]) => {
      const item = controller.label(controller.document.createXULElement("menuitem"), id);
      item.addEventListener("command", () => controller.run(action));
      return item;
    });
    this.menu.replaceChildren(...items);
    controller.document.l10n.translateElements(items).then(() => {
      if (controller.singleProfileMode || !button.isConnected ||
          this.menu.firstElementChild !== items[0]) {
        return;
      }
      if (event.button === 2) {
        this.menu.openPopupAtScreen(event.screenX, event.screenY, true, event);
      } else {
        this.menu.openPopup(button, "after_start", 0, 0, true, false, event);
      }
    });
  }

  openRailMenu(event) {
    const { controller } = this;
    if (controller.singleProfileMode || controller.singleProfileModeLocked) {
      return;
    }
    const item = controller.label(
      controller.document.createXULElement("menuitem"),
      "hide-rail-menu",
    );
    item.addEventListener("command", () => controller.setSingleProfileMode(true));
    this.menu.replaceChildren(item);
    controller.document.l10n.translateElements([item]).then(() => {
      if (controller.singleProfileMode || controller.singleProfileModeLocked ||
          !this.root.isConnected || this.menu.firstElementChild !== item) {
        return;
      }
      this.menu.openPopupAtScreen(event.screenX, event.screenY, true, event);
    });
  }

  setDrawerOpen(open) {
    this.libraryButton.setAttribute("aria-expanded", String(open));
  }

  destroy() {
    this.menu.remove();
    this.root.replaceChildren();
  }
};
