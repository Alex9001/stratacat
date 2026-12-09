# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

brandbrowser-rail =
    .aria-label = Brands
brandbrowser-rail-pinned =
    .aria-label = Pinned brands
brandbrowser-add-action =
    .aria-label = Add brand
    .title = Add brand
brandbrowser-switch-action =
    .aria-label = Search brands
    .title = Search brands (Ctrl+Alt+K)
brandbrowser-library-action =
    .aria-label = Brand library
    .title = Brand library

brandbrowser-badge-audio =
    .aria-label = Playing audio
    .title = Playing audio
    .tooltiptext = { brandbrowser-badge-audio.title }
brandbrowser-badge-capture =
    .aria-label = Camera, microphone, or screen sharing
    .title = Camera, microphone, or screen sharing
    .tooltiptext = { brandbrowser-badge-capture.title }
brandbrowser-badge-upload =
    .aria-label = Upload in progress
    .title = Upload in progress — a tab in this brand is actively uploading data
    .tooltiptext = { brandbrowser-badge-upload.title }
brandbrowser-vpn-connected =
    .aria-label = Network route connected
    .title = Network route connected
    .tooltiptext = { brandbrowser-vpn-connected.title }
brandbrowser-vpn-blocked =
    .aria-label = Network access blocked by kill switch
    .title = Network access blocked by kill switch
    .tooltiptext = { brandbrowser-vpn-blocked.title }
brandbrowser-vpn-disconnected =
    .aria-label = Network route disconnected
    .title = Network route disconnected
    .tooltiptext = { brandbrowser-vpn-disconnected.title }
brandbrowser-vpn-pending =
    .aria-label = Waiting for network route status
    .title = Waiting for network route status
    .tooltiptext = { brandbrowser-vpn-pending.title }
brandbrowser-badge-agent-active =
    .aria-label = AI agent running
    .title = AI agent running
    .tooltiptext = { brandbrowser-badge-agent-active.title }
brandbrowser-badge-agent-paused =
    .aria-label = AI agent paused
    .title = AI agent paused
    .tooltiptext = { brandbrowser-badge-agent-paused.title }
# $reason (String) - Why the agent needs attention.
# $reasonState (String) - "none" when there is no handoff reason.
brandbrowser-badge-agent-handoff =
    .aria-label = AI agent needs attention
    .title = { $reasonState ->
        [none] AI agent needs attention
       *[other] AI agent needs you: { $reason }
    }
    .tooltiptext = { brandbrowser-badge-agent-handoff.title }

# $brand (String) - The brand name.
# $audio, $capture, $upload (String) - "on" or "off".
# $vpn (String) - The network route status or "none".
# $state (String) - The agent status.
# $reason (String) - Why the agent needs attention.
# $reasonState (String) - "none" when there is no handoff reason.
brandbrowser-rail-brand-status =
    .title = { $brand }{ $audio ->
        [on] { " — " }{ brandbrowser-badge-audio.title }
       *[off] { "" }
    }{ $capture ->
        [on] { " — " }{ brandbrowser-badge-capture.title }
       *[off] { "" }
    }{ $upload ->
        [on] { " — " }{ brandbrowser-badge-upload.aria-label }
       *[off] { "" }
    }{ $vpn ->
        [connected] { " — " }{ brandbrowser-vpn-connected.title }
        [blocked] { " — " }{ brandbrowser-vpn-blocked.title }
        [disconnected] { " — " }{ brandbrowser-vpn-disconnected.title }
        [pending] { " — " }{ brandbrowser-vpn-pending.title }
       *[none] { "" }
    }{ $state ->
        [active] { " — " }{ brandbrowser-badge-agent-active.title }
        [paused] { " — " }{ brandbrowser-badge-agent-paused.title }
        [handoff] { " — " }{ brandbrowser-badge-agent-handoff.title }
       *[idle] { "" }
    }
    .tooltiptext = { brandbrowser-rail-brand-status.title }
    .aria-label = { brandbrowser-rail-brand-status.title }

# $state (String) - Whether the tab is idle, shared, or in use by an agent.
brandbrowser-agent-share-button =
    .aria-label = Share Tab with AI
    .title = { $state ->
        [active] AI agent is using this tab — click to stop sharing
        [paused] AI agent is paused on this tab — click to stop sharing
        [handoff] AI agent needs your attention on this tab — click to stop sharing
        [shared] This tab is shared with AI and waiting for an agent — click to stop sharing
       *[idle] Share Tab with AI — allow an AI agent to use this tab
    }
    .tooltiptext = { brandbrowser-agent-share-button.title }
brandbrowser-agent-share-menu =
    .label = { $state ->
        [idle] Share Tab with AI
       *[other] Stop Sharing Tab with AI
    }
    .tooltiptext = { brandbrowser-agent-share-button.title }

brandbrowser-edit-menu =
    .label = Edit Brand…
brandbrowser-new-tab-menu =
    .label = New Tab
brandbrowser-new-window-menu =
    .label = Open in New Window
brandbrowser-pin-menu =
    .label = Pin Brand
brandbrowser-unpin-menu =
    .label = Unpin Brand
brandbrowser-archive-menu =
    .label = Archive Brand
brandbrowser-delete-menu =
    .label = Delete Brand…
brandbrowser-agent-watch-menu =
    .label = Watch Agent Live
brandbrowser-agent-pause-menu =
    .label = Pause Agent
brandbrowser-agent-resume-menu =
    .label = Resume Agent
brandbrowser-agent-take-over-menu =
    .label = Take Over Agent Tab
brandbrowser-agent-stop-menu =
    .label = Stop Agent (Kill Switch)

# $name (String) - The visual search service name.
brandbrowser-context-image-search =
    .label = Search Image with { $name }
brandbrowser-context-image-search-menu =
    .label = Search Image with
brandbrowser-context-image-search-all =
    .label = Search with All Enabled Services

brandbrowser-create-title = Create Brand
brandbrowser-edit-title = Edit Brand
brandbrowser-identity-section = Brand identity
brandbrowser-name = Name
brandbrowser-name-required = Enter a brand name.
brandbrowser-group = Folder or group
brandbrowser-icon = Icon
brandbrowser-icon-monogram = Monogram
brandbrowser-photo = Logo or photo
brandbrowser-remove-photo = Remove photo
brandbrowser-photo-error = Choose a PNG, JPEG, WebP, GIF, or AVIF image up to 8 MB.
brandbrowser-custom-color = Accent color (hex)
brandbrowser-color-picker =
    .aria-label = Accent color picker
    .title = Choose accent color
brandbrowser-color-violet =
    .aria-label = Violet
    .title = Violet
brandbrowser-color-cyan =
    .aria-label = Cyan
    .title = Cyan
brandbrowser-color-pink =
    .aria-label = Pink
    .title = Pink
brandbrowser-color-emerald =
    .aria-label = Emerald
    .title = Emerald
brandbrowser-color-orange =
    .aria-label = Orange
    .title = Orange
brandbrowser-color-blue =
    .aria-label = Blue
    .title = Blue
brandbrowser-color-rose =
    .aria-label = Rose
    .title = Rose
brandbrowser-color-yellow =
    .aria-label = Yellow
    .title = Yellow

brandbrowser-social-section = Social apps to pin
brandbrowser-template-meta = Meta Business Suite
brandbrowser-template-instagram = Instagram
brandbrowser-template-x = X
brandbrowser-template-tiktok = TikTok
brandbrowser-template-linkedin = LinkedIn
brandbrowser-template-youtube = YouTube Studio
brandbrowser-template-gmail = Gmail
brandbrowser-expected-handle =
    .aria-label = Expected account handle
    .placeholder = Expected handle

brandbrowser-folder-section = File folders
brandbrowser-upload-dir = Upload folder
brandbrowser-download-dir = Download folder
brandbrowser-browse = Browse…
brandbrowser-reset-folder = Reset

brandbrowser-route-section = VPN or proxy
brandbrowser-route-type = Network route
brandbrowser-route-direct = Direct
brandbrowser-route-wireguard = WireGuard
brandbrowser-route-openvpn = OpenVPN
brandbrowser-route-socks5 = SOCKS5 proxy
brandbrowser-route-http = HTTP proxy
brandbrowser-import-config = Import configuration…
brandbrowser-route-config-present = Configuration imported
brandbrowser-route-config-empty = Choose a configuration file
brandbrowser-route-file-required = Import a configuration for the selected VPN.
brandbrowser-route-file-error = Choose a file with the extension for the selected VPN.
brandbrowser-proxy-host = Proxy hostname or IP address
brandbrowser-proxy-port = Proxy port
brandbrowser-fail-closed = Fail-closed kill switch

brandbrowser-agent-section = AI Agent
brandbrowser-agent-allowed = Allow local AI agent access
brandbrowser-agent-allowed-origins = Allowed origins (one per line, optional; use * for any site)

brandbrowser-cancel = Cancel
brandbrowser-save = Save Brand
brandbrowser-ok = OK
brandbrowser-error-title = Brand Browser
brandbrowser-error = Brand Browser couldn’t complete this action.

brandbrowser-switch-title = Switch Brand
brandbrowser-switch-input =
    .aria-label = Search brands
    .placeholder = Search by name, group, or handle
brandbrowser-switch-empty = No matching brands.
brandbrowser-external-title = Open Link in a Brand
brandbrowser-external-empty = Create a brand to open links in it.
brandbrowser-delete-title = Delete Brand

# $count (Number) - Open tabs for the brand across all windows.
brandbrowser-delete-summary =
    { $count ->
        [0] This brand has no open tabs. Deleting it permanently removes its brand data.
        [one] Deleting this brand will close its { $count } open tab and permanently remove its brand data.
       *[other] Deleting this brand will close its { $count } open tabs and permanently remove its brand data.
    }
brandbrowser-delete-confirm-name = Type the brand name to confirm
brandbrowser-delete-submit = Delete Brand

# $brand (String) - The active brand's name.
brandbrowser-drawer-title = { $brand } Library
brandbrowser-close-drawer =
    .aria-label = Close brand library
    .title = Close brand library
brandbrowser-drawer-views =
    .aria-label = Brand library views
brandbrowser-drawer-bookmarks = Bookmarks
brandbrowser-drawer-history = History
brandbrowser-drawer-downloads = Downloads
brandbrowser-drawer-agent = Agent
brandbrowser-pinned-apps = Pinned Apps
brandbrowser-bookmarks-title = Bookmarks
brandbrowser-pinned-empty = No pinned apps for this brand.
brandbrowser-bookmarks-empty = No bookmarks for this brand.
brandbrowser-history-empty = No history for this brand.
brandbrowser-history-no-results = No matching history.
brandbrowser-downloads-empty = No downloads for this brand.
brandbrowser-history-search =
    .aria-label = Search brand history
    .placeholder = Search brand history
brandbrowser-history-clear = Clear Brand History
brandbrowser-open-download-folder = Open Containing Folder
brandbrowser-library-loading = Loading brand library…
brandbrowser-library-error = Couldn’t load the brand library.

# $brand (String) - The watched brand's name.
brandbrowser-agent-watch-title = { $brand } Agent
brandbrowser-agent-status-running = Running
brandbrowser-agent-status-paused = Paused
brandbrowser-agent-status-idle = Not running
# $reason (String) - Why the agent needs attention.
# $reasonState (String) - "none" when there is no handoff reason.
brandbrowser-agent-status-handoff =
    { $reasonState ->
        [none] Needs you
       *[other] Needs you: { $reason }
    }
brandbrowser-agent-watch-tab = Agent tab
brandbrowser-agent-watch-loading = Waiting for the live agent preview…
brandbrowser-agent-watch-unavailable = Live agent preview is unavailable.
brandbrowser-agent-watch-error = Couldn’t load the live agent preview.
# $brand (String) - The watched brand's name.
brandbrowser-agent-watch-image =
    .alt = Live preview of the { $brand } AI agent tab
brandbrowser-agent-watch-take-over = Take Over
brandbrowser-agent-watch-pause = Pause
brandbrowser-agent-watch-resume = Resume
brandbrowser-agent-watch-stop = Stop (Kill Switch)
