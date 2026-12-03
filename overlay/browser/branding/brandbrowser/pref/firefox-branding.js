// Container isolation and shared-workstation defaults.
pref("privacy.userContext.enabled", true);
pref("privacy.userContext.ui.enabled", true);
pref("permissions.isolateBy.userContext", true);
pref("places.history.enabled", false);
pref("layout.css.visited_links_enabled", false);
pref("signon.autofillForms", false);

// Use the system DNS resolver and limit WebRTC address exposure.
pref("network.trr.mode", 5);
pref("media.peerconnection.ice.no_host", true);
pref("media.peerconnection.ice.default_address_only", true);

// Keep the address bar free of unsolicited suggestions.
pref("browser.urlbar.suggest.quicksuggest.nonsponsored", false);
pref("browser.urlbar.suggest.quicksuggest.sponsored", false);
pref("browser.urlbar.suggest.searches", false);
pref("browser.urlbar.suggest.topsites", false);
pref("browser.urlbar.suggest.history", false);
pref("browser.urlbar.suggest.bookmark", false);
pref("browser.urlbar.suggest.openpage", false);

pref("datareporting.healthreport.uploadEnabled", false);
pref("toolkit.telemetry.enabled", false);
pref("app.shield.optoutstudies.enabled", false);
pref("extensions.pocket.enabled", false);
pref("browser.ml.chat.enabled", false);
pref("identity.fxaccounts.enabled", false);

pref("browser.newtabpage.activity-stream.feeds.topsites", false);
pref("browser.newtabpage.activity-stream.feeds.section.topstories", false);
pref("browser.newtabpage.activity-stream.showSponsored", false);
pref("browser.newtabpage.activity-stream.showSponsoredTopSites", false);
pref("browser.contentblocking.category", "standard");

pref("brandbrowser.guard_containers", true);
pref("brandbrowser.version", "1.0.0");
