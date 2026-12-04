/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const CONTENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONTROLLER_PATH = path.resolve(CONTENT_DIR, "../BrandWindowController.sys.mjs");
const ACTIVE_KEY = "brandbrowser-active-brand";

class TestEvent {
  constructor(type, properties = {}) {
    Object.assign(this, {
      type,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
    }, properties);
  }

  preventDefault() {
    this.defaultPrevented = true;
  }

  stopPropagation() {
    this.__stopPropagation = true;
  }

  stopImmediatePropagation() {
    this.__stopImmediatePropagation = true;
    this.__stopPropagation = true;
  }
}

class TestEventTarget {
  constructor() {
    this.__listeners = new Map();
  }

  addEventListener(type, listener, options = {}) {
    if (!listener) {
      return;
    }
    if (typeof options === "boolean") {
      options = { capture: options };
    }
    if (options.signal?.aborted) {
      return;
    }
    const record = { listener, once: Boolean(options.once) };
    if (!this.__listeners.has(type)) {
      this.__listeners.set(type, []);
    }
    this.__listeners.get(type).push(record);
    options.signal?.addEventListener("abort", () => {
      this.removeEventListener(type, listener);
    }, { once: true });
  }

  removeEventListener(type, listener) {
    const listeners = this.__listeners.get(type);
    if (!listeners) {
      return;
    }
    const index = listeners.findIndex(record => record.listener === listener);
    if (index !== -1) {
      listeners.splice(index, 1);
    }
  }

  dispatchEvent(event) {
    if (typeof event === "string") {
      event = new TestEvent(event);
    }
    if (!event?.type) {
      throw new TypeError("A test event requires a type");
    }
    if (event.target == null) {
      event.target = this;
    }
    const path = [];
    for (let node = this; node; node = node.parentElement) {
      path.push(node);
      if (!event.bubbles) {
        break;
      }
    }
    for (const currentTarget of path) {
      event.currentTarget = currentTarget;
      for (const record of [...(thisListeners(currentTarget, event.type))]) {
        if (record.once) {
          currentTarget.removeEventListener(event.type, record.listener);
        }
        record.listener.call(currentTarget, event);
        if (event.__stopImmediatePropagation) {
          break;
        }
      }
      if (event.__stopPropagation) {
        break;
      }
    }
    event.currentTarget = null;
    return !event.defaultPrevented;
  }
}

function thisListeners(target, type) {
  return target.__listeners?.get(type) ?? [];
}

class TestClassList {
  constructor(element) {
    this.element = element;
  }

  tokens() {
    return new Set((this.element.className ?? "").split(/\s+/).filter(Boolean));
  }

  write(tokens) {
    this.element.className = [...tokens].join(" ");
  }

  add(...names) {
    const tokens = this.tokens();
    for (const name of names) {
      tokens.add(name);
    }
    this.write(tokens);
  }

  remove(...names) {
    const tokens = this.tokens();
    for (const name of names) {
      tokens.delete(name);
    }
    this.write(tokens);
  }

  contains(name) {
    return this.tokens().has(name);
  }
}

class TestStyle {
  constructor() {
    this.properties = new Map();
  }

  setProperty(name, value) {
    this.properties.set(name, String(value));
  }

  removeProperty(name) {
    this.properties.delete(name);
  }
}

class TestElement extends TestEventTarget {
  constructor(document, tagName) {
    super();
    this.ownerDocument = document;
    this.localName = tagName;
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = new TestStyle();
    this.classList = new TestClassList(this);
    this.className = "";
    this.hidden = false;
    this.open = false;
    this.__textContent = "";
  }

  get isConnected() {
    if (this.__connectedOverride != null) {
      return this.__connectedOverride;
    }
    let root = this;
    while (root.parentElement) {
      root = root.parentElement;
    }
    return root === this.ownerDocument.documentElement;
  }

  set isConnected(value) {
    this.__connectedOverride = value;
  }

  clearConnectionOverride() {
    delete this.__connectedOverride;
  }

  get firstElementChild() {
    return this.children[0] ?? null;
  }

  get nextElementSibling() {
    if (!this.parentElement) {
      return null;
    }
    const siblings = this.parentElement.children;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  get childElementCount() {
    return this.children.length;
  }

  get textContent() {
    return this.__textContent + this.children.map(child => child.textContent).join("");
  }

  set textContent(value) {
    for (const child of this.children) {
      child.parentElement = null;
    }
    this.children = [];
    this.__textContent = String(value ?? "");
  }

  append(...nodes) {
    for (const node of nodes) {
      if (!node) {
        continue;
      }
      if (node.parentElement) {
        node.remove();
      }
      node.parentElement = this;
      this.children.push(node);
    }
  }

  prepend(...nodes) {
    for (const node of nodes.reverse()) {
      if (!node) {
        continue;
      }
      if (node.parentElement) {
        node.remove();
      }
      node.parentElement = this;
      this.children.unshift(node);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentElement = null;
    }
    this.children = [];
    this.append(...nodes);
  }

  remove() {
    if (!this.parentElement) {
      return;
    }
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }

  contains(node) {
    for (let current = node; current; current = current.parentElement) {
      if (current === this) {
        return true;
      }
    }
    return false;
  }

  closest(selector) {
    const selectors = selector.split(",").map(part => part.trim());
    for (let node = this; node; node = node.parentElement) {
      if (selectors.includes("#" + node.id)) {
        return node;
      }
    }
    return null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  toggleAttribute(name, force) {
    const present = force ?? !this.hasAttribute(name);
    if (present) {
      this.setAttribute(name, "");
    } else {
      this.removeAttribute(name);
    }
    return present;
  }

  click() {
    this.dispatchEvent(new TestEvent("click", { cancelable: true }));
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
  }

  close() {
    if (this.localName === "dialog" && this.open) {
      this.open = false;
      this.dispatchEvent(new TestEvent("close"));
    }
  }

  add(node) {
    this.append(node);
  }

  openPopup() {}
  openPopupAtScreen() {}
  scrollIntoView() {}
  setCustomValidity(message) {
    this.validationMessage = message;
  }
  reportValidity() {
    return !this.validationMessage;
  }

  getBoundingClientRect() {
    return { top: 0, bottom: 40, left: 0, right: 40 };
  }
}

function* walkElements(node) {
  yield node;
  for (const child of node.children) {
    yield* walkElements(child);
  }
}

class TestDocument extends TestEventTarget {
  constructor() {
    super();
    this.documentElement = this.createElementNS("http://www.w3.org/1999/xhtml", "html");
    this.head = this.createElementNS("http://www.w3.org/1999/xhtml", "head");
    this.body = this.createElementNS("http://www.w3.org/1999/xhtml", "body");
    this.documentElement.append(this.head, this.body);
    this.activeElement = this.body;
    this.title = "";
    this.l10n = {
      addResourceIds() {},
      setAttributes(element, id) {
        element.setAttribute("data-l10n-id", id);
      },
      formatValue: async id => id,
      translateElements: async () => {},
    };
  }

  createElementNS(_namespace, tagName) {
    return new TestElement(this, tagName);
  }

  createXULElement(tagName) {
    return new TestElement(this, tagName);
  }

  getElementById(id) {
    for (const element of walkElements(this.documentElement)) {
      if (element.id === id) {
        return element;
      }
    }
    return null;
  }
}

class TestMutationObserver {
  observe() {}
  disconnect() {}
}

let nextPanelId = 1;

class TestBrowser extends TestEventTarget {
  constructor(window) {
    super();
    this.window = window;
    this.tabs = [];
    this.tabContainer = new TestEventTarget();
    this.tabpanels = { children: [], selectedIndex: 0 };
    this.deferSelection = false;
    this.hideTabCalls = 0;
    this.clearMultiSelectedTabs = () => {};
    this.addTrustedTab("about:blank");
  }

  get selectedTab() {
    return this._selectedTab;
  }

  set selectedTab(tab) {
    if (this.deferSelection) {
      return;
    }
    this._selectedTab = tab;
    const index = this.tabs.indexOf(tab);
    if (index !== -1) {
      this.tabpanels.selectedIndex = index;
    }
  }

  addTrustedTab(url, options = {}) {
    return this.addTab(url, options);
  }

  addWebTab(url, options = {}) {
    return this.addTab(url, options);
  }

  addTab(url, { userContextId = 0 } = {}) {
    const tab = new TestElement(this.window.document, "tab");
    tab.isConnected = true;
    tab.closing = false;
    tab.hidden = false;
    tab.setAttribute("usercontextid", String(Number(userContextId) || 0));
    const panel = new TestElement(this.window.document, "panel");
    panel.id = "test-panel-" + nextPanelId++;
    tab.linkedPanel = panel.id;
    tab.linkedBrowser = {
      currentURI: { spec: url },
      hasLayers: true,
      isConnected: true,
      isRemoteBrowser: true,
    };
    this.tabs.push(tab);
    this.tabpanels.children.push(panel);
    if (!this._selectedTab) {
      this.selectedTab = tab;
    }
    return tab;
  }

  removeTab(tab) {
    const index = this.tabs.indexOf(tab);
    if (index === -1) {
      return;
    }
    this.tabs.splice(index, 1);
    this.tabpanels.children.splice(index, 1);
    tab.isConnected = false;
    tab.closing = true;
    if (tab.linkedBrowser) {
      tab.linkedBrowser.isConnected = false;
    }
    if (this._selectedTab === tab) {
      this._selectedTab = this.tabs[0] ?? null;
    }
    this.tabpanels.selectedIndex = this.tabs.indexOf(this._selectedTab);
  }

  hideTab(tab) {
    this.hideTabCalls++;
    tab.hidden = true;
  }

  showTab(tab) {
    tab.hidden = false;
  }
}

function createBrowserWindow() {
  const window = new TestEventTarget();
  window.closed = false;
  window.AbortController = AbortController;
  window.MutationObserver = TestMutationObserver;
  window.URL = URL;
  window.__now = 0;
  window.__rafId = 0;
  window.__raf = new Map();
  window.framesRun = 0;
  window.performance = { now: () => window.__now };
  window.requestAnimationFrame = callback => {
    const id = ++window.__rafId;
    window.__raf.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = id => {
    window.__raf.delete(id);
  };
  window.runAnimationFrame = (step = 100) => {
    window.__now += step;
    const callbacks = [...window.__raf.values()];
    window.__raf.clear();
    window.framesRun += callbacks.length;
    for (const callback of callbacks) {
      callback(window.__now);
    }
    return callbacks.length;
  };
  window.document = new TestDocument();
  window.gBrowser = new TestBrowser(window);
  window.gURLBar = { select() {} };
  window.createImageBitmap = async () => {
    throw new Error("createImageBitmap is not needed by these tests");
  };

  const browserBox = window.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  browserBox.id = "browser";
  const toolbox = window.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  toolbox.id = "nav-bar-customization-target";
  const contentBox = window.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  contentBox.id = "tabbrowser-tabbox";
  browserBox.append(contentBox);
  window.document.body.append(browserBox, toolbox);
  return window;
}

function loadUiFile(url, ui) {
  const file = url.split("/").pop();
  const source = readFileSync(path.join(CONTENT_DIR, file), "utf8");
  const className = file.match(/^brand-(rail|dialogs|drawer)\.js$/)?.[1];
  const exportName = { rail: "BrandRail", dialogs: "BrandDialogs", drawer: "BrandDrawer" }[className];
  const context = vm.createContext({ ui });
  vm.runInContext(`${source}\nui.${exportName} = ${exportName};`, context, {
    filename: path.join(CONTENT_DIR, file),
  });
}

function createSessionStore() {
  const values = new WeakMap();
  return {
    promiseInitialized: Promise.resolve(),
    getCustomWindowValue(window, key) {
      return values.get(window)?.get(key) ?? "";
    },
    setCustomWindowValue(window, key, value) {
      if (!values.has(window)) {
        values.set(window, new Map());
      }
      values.get(window).set(key, value);
    },
    getClosedTabDataForWindow() {
      return [];
    },
    undoCloseById() {
      return null;
    },
  };
}

function installTestGlobals() {
  const windows = [];
  const observerListeners = new Map();
  const services = {
    obs: {
      addObserver(observer, topic) {
        if (!observerListeners.has(topic)) {
          observerListeners.set(topic, []);
        }
        observerListeners.get(topic).push(observer);
      },
      removeObserver(observer, topic) {
        const listeners = observerListeners.get(topic) ?? [];
        const index = listeners.indexOf(observer);
        if (index !== -1) {
          listeners.splice(index, 1);
        }
      },
      notifyObservers(subject, topic) {
        for (const observer of [...(observerListeners.get(topic) ?? [])]) {
          observer(subject, topic);
        }
      },
    },
    wm: {
      getEnumerator() {
        return windows.filter(window => !window.closed);
      },
    },
    scriptloader: {
      loadSubScript: loadUiFile,
    },
  };
  const sessionStore = createSessionStore();
  globalThis.Services = services;
  globalThis.SessionStore = sessionStore;
  globalThis.BrowserWindowTracker = {};
  globalThis.PrivateBrowsingUtils = { isWindowPrivate: () => false };
  globalThis.Cc = {
    "@mozilla.org/supports-string;1": {
      createInstance: () => ({ data: "" }),
    },
  };
  globalThis.Ci = { nsISupportsString: 1 };
  return { services, sessionStore, windows };
}

installTestGlobals();
const controllerSource = readFileSync(CONTROLLER_PATH, "utf8")
  .replace(/^import \{[^\n]+\n/gm, "")
  .replace("export class BrandWindowController", "class BrandWindowController") +
  "\nglobalThis.__brandUiTestModule = { BrandWindowController, initialBrands };";
vm.runInThisContext(controllerSource, { filename: CONTROLLER_PATH });
const { BrandWindowController, initialBrands } = globalThis.__brandUiTestModule;

function baseBrands() {
  return [
    { uuid: "brand-a", name: "Alpha", userContextId: 1, accent: "#7569e8" },
    { uuid: "brand-b", name: "Beta", userContextId: 2, accent: "#16877c" },
  ];
}

function createBackend(brands = baseBrands(), library = {}) {
  const state = {
    brands: brands.map(brand => ({ ...brand })),
    nextContext: 10,
  };
  const backend = {
    state,
    listBrands: async () => state.brands.map(brand => ({ ...brand })),
    saveBrand: async (draft, uuid) => {
      const existing = uuid && state.brands.find(brand => brand.uuid === uuid);
      if (existing) {
        Object.assign(existing, draft);
        return { ...existing };
      }
      const brand = {
        ...draft,
        uuid: uuid ?? "brand-" + state.nextContext,
        userContextId: state.nextContext++,
      };
      state.brands.push(brand);
      return { ...brand };
    },
    subscribe() {
      return () => {};
    },
    getBrandStatus() {
      return {};
    },
    getBrandLibrary: async () => ({
      pinnedApps: [],
      bookmarks: [],
      history: [],
      downloads: [],
      downloadDir: "",
      ...library,
    }),
    clearBrandHistory: async () => {},
  };
  return backend;
}

async function flushMicrotasks(turns = 20) {
  for (let index = 0; index < turns; index++) {
    await Promise.resolve();
  }
}

function flushAnimationFrames(window, limit = 20) {
  let frames = 0;
  while (window.__raf.size && frames < limit) {
    window.runAnimationFrame();
    frames++;
  }
  return frames;
}

async function setupController({ brands, library } = {}) {
  const mocks = installTestGlobals();
  const window = createBrowserWindow();
  mocks.windows.push(window);
  const backend = createBackend(brands, library);
  const controller = new BrandWindowController(window, backend);
  await controller.init();
  flushAnimationFrames(window);
  return { ...mocks, window, browser: window.gBrowser, backend, controller };
}

function descendants(node) {
  return [...walkElements(node)];
}

function findElement(node, predicate) {
  return descendants(node).find(predicate) ?? null;
}

function contextId(tab) {
  return Number(tab.getAttribute("usercontextid"));
}

test("SSWindowStateReady restores synchronously before a queued TabSelect correction", async () => {
  const { controller, window, browser, sessionStore } = await setupController();
  assert.equal(controller.active_brand_uuid, "brand-a");

  for (const tab of browser.tabs.filter(candidate => contextId(candidate) === 1)) {
    browser.removeTab(tab);
  }
  const restored = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  browser.selectedTab = restored;
  const tabCount = browser.tabs.length;

  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: restored }));
  assert.equal(controller.active_brand_uuid, "brand-a");

  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-b");
  window.dispatchEvent(new TestEvent("SSWindowStateReady"));

  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(browser.selectedTab, restored);
  await flushMicrotasks();
  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(browser.tabs.length, tabCount);
  assert.equal(browser.tabs.some(tab => contextId(tab) === 1), false);
  controller.destroy();
});

test("startup and brand switches update the UI when window state is unavailable", async t => {
  const { sessionStore } = installTestGlobals();
  const window = createBrowserWindow();
  const browser = window.gBrowser;
  const writes = [];
  sessionStore.setCustomWindowValue = (_window, _key, uuid) => {
    writes.push(uuid);
    throw new Error("SessionStore is not tracking this window");
  };

  const controller = await BrandWindowController.attach(window, createBackend());
  t.after(() => controller.destroy());
  assert.equal(controller.active_brand_uuid, "brand-a");
  assert.equal(window.document.title, "[Alpha]");
  assert.match(controller.pill.textContent, /Alpha/);

  controller.drawer.toggle();
  controller.drawer.search.value = "Alpha history";
  window.document.title = "Page title";
  let clearAttempts = 0;
  browser.clearMultiSelectedTabs = () => {
    clearAttempts++;
    throw new Error("Multi-selection is unavailable");
  };

  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(clearAttempts, 1);
  assert.deepEqual(writes, ["brand-a", "brand-b"]);
  assert.equal(controller.drawer.search.value, "");
  assert.match(controller.pill.textContent, /Beta/);
  assert.equal(window.document.title, "[Beta] - Page title");
});

test("brand notifications and late window state preserve an explicit brand switch", async t => {
  const { sessionStore } = installTestGlobals();
  const window = createBrowserWindow();
  const backend = createBackend();
  let notify;
  backend.subscribe = listener => {
    notify = listener;
    return () => {};
  };
  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-a");
  const controller = await BrandWindowController.attach(window, backend);
  t.after(() => controller.destroy());

  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-b");
  await controller.refreshBrands();
  assert.equal(controller.active_brand_uuid, "brand-a");

  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-a");
  sessionStore.setCustomWindowValue = () => {
    throw new Error("SessionStore is not tracking this window");
  };

  assert.equal(controller.switchBrand("brand-b"), true);
  const selected = window.gBrowser.selectedTab;
  notify("brands");
  await flushMicrotasks();
  await controller.refreshTask;

  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(window.gBrowser.selectedTab, selected);
  window.dispatchEvent(new TestEvent("SSWindowStateReady"));
  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(window.gBrowser.selectedTab, selected);
});

test("reopening a closed tab tolerates an untracked window", async t => {
  const { controller, browser, sessionStore } = await setupController();
  t.after(() => controller.destroy());
  const selected = browser.selectedTab;
  sessionStore.getClosedTabDataForWindow = () => {
    throw new Error("SessionStore is not tracking this window");
  };
  sessionStore.undoCloseById = () => assert.fail("No closed tab was available to reopen");

  assert.doesNotThrow(() => controller.reopenTab());
  assert.equal(browser.selectedTab, selected);
});

test("initial brand attach removes a lone startup placeholder and preserves a web tab", async t => {
  installTestGlobals();
  for (const url of ["about:blank", "about:newtab", "https://unbranded.example/"]) {
    const window = createBrowserWindow();
    const browser = window.gBrowser;
    const initial = browser.selectedTab;
    initial.linkedBrowser.currentURI.spec = url;

    assert.equal(BrandWindowController.forWindow(window), null);
    const controller = await BrandWindowController.attach(window, createBackend());
    t.after(() => controller.destroy());
    assert.equal(BrandWindowController.forWindow(window), controller);
    assert.equal(contextId(browser.selectedTab), 1);
    if (url.startsWith("about:")) {
      assert.deepEqual(browser.tabs, [browser.selectedTab]);
      assert.equal(initial.isConnected, false);
    } else {
      assert.ok(browser.tabs.includes(initial));
      assert.equal(initial.getAttribute("brand-hidden"), "true");
      assert.equal(initial.hidden, false);
    }
    controller.destroy();
    assert.equal(BrandWindowController.forWindow(window), null);
  }
});

test("brand filtering uses only the brand-hidden attribute", async () => {
  const { controller, browser } = await setupController();
  const alpha = browser.tabs.find(tab => contextId(tab) === 1);
  const unbranded = browser.addWebTab("https://unbranded.example/", { userContextId: 0 });
  browser.tabContainer.dispatchEvent(new TestEvent("TabOpen", { target: unbranded }));
  assert.ok(alpha);
  assert.equal(alpha.getAttribute("brand-hidden"), null);
  assert.equal(unbranded.getAttribute("brand-hidden"), "true");

  const beta = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(beta.getAttribute("brand-hidden"), null);
  assert.equal(alpha.getAttribute("brand-hidden"), "true");
  assert.equal(alpha.hidden, false);
  assert.equal(unbranded.hidden, false);
  assert.equal(browser.hideTabCalls, 0);
  controller.destroy();
});

test("new-tab commands on both Firefox buttons and their children use the active brand", async t => {
  const { controller, window, browser } = await setupController();
  t.after(() => controller.destroy());
  assert.equal(controller.switchBrand("brand-b"), true);
  const initialTabCount = browser.tabs.length;
  for (const id of ["tabs-newtab-button", "new-tab-button"]) {
    const button = controller.element("button");
    button.id = id;
    button.setAttribute("command", "");
    const icon = controller.element("span");
    button.append(icon);
    for (const target of [button, icon]) {
      const previous = browser.selectedTab;
      const event = new TestEvent("command", { target });
      window.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(event.__stopImmediatePropagation, true);
      await flushMicrotasks();
      assert.notEqual(browser.selectedTab, previous);
      assert.equal(contextId(browser.selectedTab), 2);
    }
  }
  assert.equal(browser.tabs.length, initialTabCount + 4);
});

test("switch curtain closes for missing browsers and non-matching tabs", async () => {
  const { controller, window, browser } = await setupController();
  const alpha = browser.tabs.find(tab => contextId(tab) === 1);
  controller.hideCurtain();

  controller.curtain.hidden = false;
  controller.setCurtainTarget(alpha);
  alpha.linkedBrowser = null;
  window.runAnimationFrame();
  assert.equal(controller.curtain.hidden, true);
  assert.equal(controller.curtainFrame, 0);

  alpha.linkedBrowser = {
    currentURI: { spec: "https://alpha.example/" },
    hasLayers: true,
    isConnected: true,
    isRemoteBrowser: true,
  };
  const beta = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  browser.selectedTab = beta;
  controller.curtain.hidden = false;
  controller.setCurtainTarget(beta);
  window.runAnimationFrame();
  assert.equal(controller.curtain.hidden, true);
  assert.equal(controller.curtainFrame, 0);
  controller.destroy();
});

test("switch curtain hard timeout terminates the animation frame loop", async () => {
  const { controller, window, browser } = await setupController();
  const alpha = browser.tabs.find(tab => contextId(tab) === 1);
  browser.selectedTab = alpha;
  alpha.linkedBrowser.hasLayers = false;
  controller.hideCurtain();

  window.__now = 0;
  window.framesRun = 0;
  controller.curtain.hidden = false;
  controller.setCurtainTarget(alpha);
  const frames = flushAnimationFrames(window, 20);

  assert.equal(controller.curtain.hidden, true);
  assert.equal(controller.curtainFrame, 0);
  assert.ok(frames <= 6, `curtain timed out after ${frames} frames`);
  assert.equal(window.__raf.size, 0);
  controller.destroy();
});

test("deferred or failed brand switches never leave the curtain open", async () => {
  const { controller, browser } = await setupController();
  controller.hideCurtain();

  browser.deferSelection = true;
  assert.equal(controller.switchBrand("brand-b"), false);
  assert.equal(controller.curtain.hidden, true);
  assert.ok(controller.pendingSelection);
  browser.deferSelection = false;
  controller.pendingSelection = null;

  controller.applyTabFilter = () => {
    throw new Error("selection failure");
  };
  assert.throws(() => controller.switchBrand("brand-b"), /selection failure/);
  assert.equal(controller.curtain.hidden, true);
  controller.destroy();
});

test("TabSelect correction hides the curtain when the active brand is unavailable", async t => {
  const { controller, window, browser } = await setupController();
  t.after(() => controller.destroy());
  const beta = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  browser.selectedTab = beta;
  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: beta }));
  assert.equal(controller.curtain.hidden, false);
  controller.brandsByUuid.delete("brand-a");

  await flushMicrotasks();
  assert.equal(controller.curtain.hidden, true);
  assert.equal(window.__raf.size, 0);
});

test("TabSelect hides the curtain if committing a deferred selection fails", async t => {
  const { controller, window, browser } = await setupController();
  t.after(() => controller.destroy());
  browser.deferSelection = true;
  assert.equal(controller.switchBrand("brand-b"), false);
  const { tab } = controller.pendingSelection;
  browser.deferSelection = false;
  browser.selectedTab = tab;
  controller.applyTabFilter = () => {
    throw new Error("Tab filter failure");
  };

  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: tab }));
  assert.equal(controller.curtain.hidden, true);
  assert.equal(controller.pendingSelection, null);
  assert.equal(window.__raf.size, 0);
  await flushMicrotasks();
  assert.equal(controller.dialogs.isOpen, true);
});

test("Brand Browser chrome uses Firefox sidebar theme tokens and hides Firefox View", () => {
  const css = readFileSync(path.join(CONTENT_DIR, "brandbrowser.css"), "utf8");
  for (const token of [
    "--sidebar-background-color",
    "--sidebar-text-color",
    "--sidebar-border-color",
    "--toolbarbutton-background-color-hover",
    "--toolbarbutton-background-color-active",
  ]) {
    assert.match(css, new RegExp(`var\\(\\s*${token}\\s*[,)]`), `uses ${token}`);
  }
  for (const required of [
    "[lwtheme]",
    '[lwt-sidebar="light"]',
    '[lwt-sidebar="dark"]',
    ":-moz-window-inactive",
    "linear-gradient(var(--brandbrowser-button-hover)",
  ]) {
    assert.ok(css.includes(required), `includes ${required}`);
  }
  assert.match(css, /#firefox-view-button\s*\{\s*display:\s*none\s*!important\s*;/);

  const extractRuleBody = pattern => {
    const match = pattern.exec(css);
    assert.ok(match, `missing rule matching ${pattern}`);
    const openBrace = css.indexOf("{", match.index);
    let depth = 0;
    for (let index = openBrace; index < css.length; index++) {
      if (css[index] === "{") {
        depth++;
      } else if (css[index] === "}") {
        depth--;
        if (depth === 0) {
          return css.slice(openBrace + 1, index);
        }
      }
    }
    assert.fail(`unterminated rule matching ${pattern}`);
  };

  const railAndPillRule = extractRuleBody(/#brandbrowser-rail,\s*#brandbrowser-active-pill\s*\{/);
  assert.match(railAndPillRule, /--brandbrowser-badge-ring:\s*var\(--toolbar-background-color,\s*var\(--toolbox-background-color,\s*Canvas\)\);/);
  assert.match(railAndPillRule, /color:\s*inherit;/);
  assert.match(railAndPillRule, /color-scheme:\s*var\(--toolbar-color-scheme,\s*inherit\);/);
  assert.doesNotMatch(railAndPillRule, /background-color\s*:/);
  assert.doesNotMatch(railAndPillRule, /--sidebar-text-color/);
  assert.doesNotMatch(railAndPillRule, /lwt-sidebar/);

  const panelRule = extractRuleBody(/\.brandbrowser-dialog,\s*\.brandbrowser-drawer\s*\{/);
  for (const required of [
    "--brandbrowser-panel-bg: var(--sidebar-background-color,",
    "--brandbrowser-text: var(--sidebar-text-color,",
    "background-color: var(--brandbrowser-panel-bg);",
    "color: var(--brandbrowser-text);",
    "--brandbrowser-toolbox-bg: var(--toolbox-background-color);",
    "--brandbrowser-toolbox-bg: var(--toolbox-background-color-inactive, var(--toolbox-background-color));",
    "--brandbrowser-toolbox-text: var(--toolbox-text-color-inactive, var(--toolbox-text-color));",
    ':root[lwt-sidebar="light"] &',
    ':root[lwt-sidebar="dark"] &',
  ]) {
    assert.ok(panelRule.includes(required), `panel rule includes ${required}`);
  }

  const railRule = extractRuleBody(/^#brandbrowser-rail\s*\{/m);
  assert.match(railRule, /background-color:\s*transparent;/);
  assert.doesNotMatch(css, /--brandbrowser-rail-bg/);

  assert.match(
    css,
    /:root\[lwtheme\]\s+#browser\s*\{\s*background-color:\s*transparent;\s*color:\s*var\(--toolbox-text-color\);\s*&:-moz-window-inactive\s*\{\s*color:\s*var\(--toolbox-text-color-inactive,\s*var\(--toolbox-text-color\)\);\s*\}\s*\}/
  );
  assert.match(
    css,
    /:root\[lwtheme\]\s+#brandbrowser-rail\s*\{\s*color-scheme:\s*inherit;\s*--brandbrowser-badge-ring:\s*var\(--toolbox-background-color,\s*Canvas\);\s*&:-moz-window-inactive\s*\{\s*--brandbrowser-badge-ring:\s*var\(--toolbox-background-color-inactive,\s*var\(--toolbox-background-color,\s*Canvas\)\);\s*\}\s*\}/
  );
  assert.match(css, /:root\[lwtheme\]\s+\.brandbrowser-rail-action\s*\{\s*color:\s*inherit;\s*\}/);
  assert.match(
    css,
    /\.brandbrowser-rail-action\s*\{\s*inline-size:\s*34px;\s*block-size:\s*32px;\s*font:\s*inherit;\s*font-size:\s*20px;\s*color:\s*var\(--toolbarbutton-icon-fill,\s*inherit\);\s*\}/
  );
  assert.match(
    css,
    /:root\[lwtheme\]\[theme-image-in-toolbox\]\s+#brandbrowser-rail\s*\{\s*background-color:\s*var\(--toolbox-background-color\);\s*background-image:\s*var\(--toolbox-background-image\);\s*background-repeat:\s*var\(--toolbox-background-repeat\);\s*background-position:\s*var\(--toolbox-background-position\);\s*background-size:\s*var\(--toolbox-background-size\);\s*&:-moz-window-inactive\s*\{\s*background-color:\s*var\(--toolbox-background-color-inactive,\s*var\(--toolbox-background-color\)\);\s*\}\s*\}/
  );
  assert.doesNotMatch(css, /linear-gradient\(var\(--toolbar-background-color\)/);
  assert.match(css, /\.brandbrowser-badge\s*\{[^}]*border:\s*1px solid var\(--brandbrowser-badge-ring\);/);
  assert.match(
    css,
    /@media\s+-moz-pref\("sidebar\.verticalTabs"\)\s*\{\s*#brandbrowser-rail\s*\{\s*color-scheme:\s*inherit;\s*\}\s*\}/
  );
  assert.match(css, /#brandbrowser-active-pill\s*\{[^}]*background-color:\s*color-mix\(in srgb,\s*var\(--brandbrowser-accent\)\s+19%,\s*transparent\);[^}]*color:\s*inherit;[^}]*color-scheme:\s*var\(--toolbar-color-scheme,\s*inherit\);[^}]*text-shadow:\s*none\s*;/);
  assert.match(css, /:root\[lwtheme\]\s+#brandbrowser-active-pill\s*\{\s*color-scheme:\s*var\(--toolbar-color-scheme,\s*inherit\);\s*\}/);
  assert.match(css, /#brandbrowser-active-pill:hover\s*\{\s*background-image:\s*linear-gradient\(var\(--brandbrowser-button-hover\),\s*var\(--brandbrowser-button-hover\)\)\s*;/);
  assert.match(css, /#brandbrowser-active-pill:active\s*\{\s*background-image:\s*linear-gradient\(var\(--brandbrowser-button-active\),\s*var\(--brandbrowser-button-active\)\)\s*;/);
  assert.match(css, /\.brandbrowser-drawer\s+\.brandbrowser-library-row\s*\{[^}]*background-color:\s*var\(--brandbrowser-surface\)\s*;/);
  assert.doesNotMatch(css, /image\(var\(--/);
  assert.doesNotMatch(css, /#(?:e9e9ef|202129)\b/i);
});

test("rail dragleave ignores bubbling into children and clears only outside exits", async () => {
  const { controller } = await setupController();
  const button = findElement(controller.rail.root, element =>
    element.classList.contains("brandbrowser-rail-brand") && element.dataset.uuid === "brand-b"
  );
  assert.ok(button);
  const child = button.children[0];
  const rail = controller.rail;
  rail.dragged = "brand-a";
  rail.dropTarget = button;
  button.dataset.drop = "before";

  child.dispatchEvent(new TestEvent("dragleave", { relatedTarget: child }));
  assert.equal(button.dataset.drop, "before");
  assert.equal(rail.dropTarget, button);

  const outside = controller.element("span");
  child.dispatchEvent(new TestEvent("dragleave", { relatedTarget: outside }));
  assert.equal(button.dataset.drop, undefined);
  assert.equal(rail.dropTarget, null);

  const css = readFileSync(path.join(CONTENT_DIR, "brandbrowser.css"), "utf8");
  assert.match(css, /\.brandbrowser-rail-brand\s+>\s+\*\s*\{[^}]*pointer-events:\s*none/s);
  controller.destroy();
});

test("brand editor retry after a post-save failure edits the saved brand", async () => {
  const { controller, backend } = await setupController();
  const saveCalls = [];
  const originalSave = backend.saveBrand;
  backend.saveBrand = async (draft, uuid) => {
    saveCalls.push({ draft: { ...draft }, uuid });
    return originalSave(draft, uuid ?? "brand-c");
  };
  const originalRefresh = controller.refreshBrands.bind(controller);
  let failRefresh = true;
  controller.refreshBrands = async () => {
    if (failRefresh) {
      failRefresh = false;
      throw new Error("transient refresh failure");
    }
    return originalRefresh();
  };

  controller.dialogs.openEditor();
  const dialog = controller.dialogs.dialog;
  assert.ok(dialog?.open);
  const name = findElement(dialog, element =>
    element.localName === "input" && element.type === "text" && element.required
  );
  assert.ok(name);
  name.value = "Gamma";
  const form = findElement(dialog, element => element.localName === "form");
  assert.ok(form);

  form.dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();
  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].uuid, undefined);
  assert.equal(dialog.open, true);
  assert.equal(dialog.firstElementChild.getAttribute("data-l10n-id"), "brandbrowser-edit-title");

  form.dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();
  assert.equal(saveCalls.length, 2);
  assert.equal(saveCalls[1].uuid, "brand-c");
  assert.equal(backend.state.brands.filter(brand => brand.uuid === "brand-c").length, 1);
  assert.equal(dialog.open, false);
  controller.destroy();
});

test("openInNewWindow waits for startup, ignores document unload, and removes initial blank tab", async () => {
  const { controller, services, windows } = await setupController();
  const openedWindows = [];
  controller.window.OpenBrowserWindow = ({ args }) => {
    assert.equal(args.data, "about:blank");
    const opened = createBrowserWindow();
    openedWindows.push(opened);
    windows.push(opened);
    return opened;
  };

  const openedPromise = controller.openInNewWindow("brand-b");
  await flushMicrotasks(2);
  const opened = openedWindows[0];
  assert.ok(opened);
  let settled = false;
  openedPromise.then(() => {
    settled = true;
  });

  opened.dispatchEvent(new TestEvent("unload"));
  services.obs.notifyObservers(createBrowserWindow(), "domwindowclosed");
  await flushMicrotasks();
  assert.equal(settled, false);

  services.obs.notifyObservers(opened, "browser-delayed-startup-finished");
  await openedPromise;
  assert.equal(settled, true);
  assert.equal(initialBrands.get(opened), undefined);
  assert.ok(BrandWindowController.forWindow(opened));
  assert.equal(opened.gBrowser.tabs.some(tab => contextId(tab) === 0), false);
  const beta = opened.gBrowser.tabs.find(tab => contextId(tab) === 2);
  assert.ok(beta);
  assert.equal(opened.gBrowser.selectedTab, beta);

  const closedPromise = controller.openInNewWindow("brand-b");
  await flushMicrotasks(2);
  const closing = openedWindows[1];
  closing.closed = true;
  services.obs.notifyObservers(closing, "domwindowclosed");
  await closedPromise;
  assert.equal(BrandWindowController.forWindow(closing), null);

  BrandWindowController.forWindow(opened).destroy();
  controller.destroy();
});

test("openInNewWindow falls back to BrowserWindowTracker when the window opener is unavailable", async t => {
  const { controller, services, window } = await setupController();
  t.after(() => controller.destroy());
  await controller.openInNewWindow("brand-b");

  const opened = createBrowserWindow();
  BrowserWindowTracker.openWindow = ({ openerWindow, args }) => {
    assert.equal(openerWindow, window);
    assert.equal(args.data, "about:blank");
    return opened;
  };
  const openedPromise = controller.openInNewWindow("brand-b");
  services.obs.notifyObservers(opened, "browser-delayed-startup-finished");
  await openedPromise;

  const attached = BrandWindowController.forWindow(opened);
  assert.ok(attached);
  t.after(() => attached.destroy());
  assert.equal(attached.active_brand_uuid, "brand-b");
  assert.deepEqual(opened.gBrowser.tabs.map(contextId), [2]);
});

test("drawer opens the active brand library, filters history, and reveals downloads", async () => {
  const library = {
    pinnedApps: [{ title: "Alpha Suite", url: "https://suite.example/" }],
    bookmarks: [{ title: "Alpha Bookmark", url: "https://bookmark.example/" }],
    history: [
      { title: "Alpha Research", url: "https://alpha.example/research", timestamp: 1000 },
      { title: "Unrelated Page", url: "https://other.example/", timestamp: 2000 },
    ],
    downloads: [{ name: "asset.png", timestamp: 3000 }],
    downloadDir: "/tmp/brand-alpha",
  };
  const { controller } = await setupController({ library });
  controller.drawer.toggle();
  await flushMicrotasks();

  assert.equal(controller.drawer.isOpen, true);
  assert.equal(controller.drawer.root.classList.contains("is-open"), true);
  assert.match(controller.drawer.results.textContent, /Alpha Suite/);

  controller.drawer.selectView("history");
  assert.match(controller.drawer.results.textContent, /Alpha Research/);
  assert.match(controller.drawer.results.textContent, /Unrelated Page/);
  controller.drawer.search.value = "alpha";
  controller.drawer.search.dispatchEvent(new TestEvent("input"));
  assert.match(controller.drawer.results.textContent, /Alpha Research/);
  assert.doesNotMatch(controller.drawer.results.textContent, /Unrelated Page/);

  controller.drawer.selectView("downloads");
  assert.equal(controller.drawer.reveal.hidden, false);
  assert.equal(controller.drawer.reveal.disabled, false);
  let revealed = null;
  controller.revealDirectory = path => {
    revealed = path;
  };
  controller.drawer.reveal.click();
  await flushMicrotasks();
  assert.equal(revealed, "/tmp/brand-alpha");
  controller.destroy();
});

test("refreshing the open drawer without an active brand closes it without fetching", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  controller.drawer.toggle();
  await flushMicrotasks();
  assert.equal(controller.drawer.isOpen, true);
  let requests = 0;
  backend.getBrandLibrary = async () => {
    requests++;
  };
  controller.active_brand_uuid = null;

  await controller.drawer.refresh();

  assert.equal(requests, 0);
  assert.equal(controller.drawer.isOpen, false);
  assert.equal(controller.drawer.root.inert, true);
});
