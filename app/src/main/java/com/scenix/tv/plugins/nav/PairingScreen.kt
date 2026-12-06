package com.scenix.tv.plugins.nav

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.scenix.tv.R
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.Focus
import com.scenix.tv.core.HubAddress
import com.scenix.tv.core.HubDiscovery
import com.scenix.tv.core.Prefs
import com.scenix.tv.core.PhoneRemote
import com.scenix.tv.core.ScreenHost
import com.scenix.tv.core.TvKeypad
import com.scenix.tv.core.Views

/**
 * The front door of a TV that has no backend yet.
 *
 * Nothing is guessed here. A fresh install names no machine, so the app would otherwise sit on an
 * empty network showing nothing, or worse, showing the bundled sample rows as though they were this
 * household's library. This screen states the two ways Scenix runs and lets the viewer pick one:
 *
 *  - a hub on this network, found by the LAN announcement ([HubDiscovery]) and listed by the name its
 *    owner gave it, or typed in by hand for a hub that is not on this network at all;
 *  - standalone, where this app is the backend and pulls its own content from addons.
 *
 * Once a choice is made the watcher is told to look again (`ctx.watch?.rechoose()`), so the new
 * backend is live immediately, and the app opens the web shell — the only product after setup.
 */
object PairingScreen {
    const val id = "pairing"

    /**
     * A search window is three seconds of listening plus a health check per answer; eight seconds is
     * well past that, so this is the point where a run that never reported back is given up on rather
     * than left running under a page the viewer cannot move.
     */
    private const val SCAN_STOP_MS = 8_000L

    /** After a manual Stop the listener still has its listen window to close; four seconds covers it. */
    private const val STOP_WAIT_MS = 4_000L

    /** One line of feedback on the field: what was wrong with the address just typed. */
    private var addressError: String? = null

    // ---- one search, and a way out of it -------------------------------------------------------
    //
    // The first render used to ask the network again every time it repainted, and a scan's answer used
    // to repaint the whole page: on a network where nobody announces a hub those two fed each other in
    // a loop — search, nothing, rebuild the stack, search — which is why the page kept refreshing and
    // would not scroll. A search now runs once per press, answers into its own list, and can be stopped.

    private val main = Handler(Looper.getMainLooper())

    /** A search this screen started is in flight. */
    private var scanning = false

    /** True once the viewer pressed Stop: the answer still arrives, but it is thrown away. */
    private var scanCancelled = false

    /** Bumped by Stop and by the watchdog; an answer from an older run is not applied. */
    private var scanGen = 0

    /** The automatic first look happens once per visit, not once per repaint. */
    private var autoSearchRan = false

    private var scanDeadline: Runnable? = null

    // The pieces a search result updates in place, so no answer rebuilds the page under the focus.
    private var hubList: LinearLayout? = null
    private var searchActionLabel: TextView? = null
    private var activityRef: Activity? = null
    private var ctxRef: AppContext? = null
    /** The one-line complaint under CONNECT HUB, kept so a rejected address paints without a rebuild. */
    private var addressErrorView: TextView? = null

    /**
     * What is sitting in the HUB ADDRESS field, kept beside the view. SEARCH probes it: an address a
     * person can already read on their screen should not depend on a UDP broadcast surviving Wi-Fi
     * delivery to come back as a row they can press.
     */
    private var typedAddress: String = ""

    // A paired phone types whole runs, and this page's two fields are the only text entry on it. When
    // the shared keypad is standing over a field, nothing on the page holds focus, so the remote needs
    // this page to say which field the letters belong to — otherwise they fall through to a search.
    /** True while the shared keypad sheet stands over one of this page's fields. */
    private var valueSheetOpen = false
    private var sheetTarget: EditText? = null
    private var sheetWatcher: android.view.ViewTreeObserver.OnGlobalFocusChangeListener? = null
    private var pageRoot: View? = null

    /** Clear the field error when the screen is entered again, not when it repaints around it. */
    fun reset() {
        addressError = null
        autoSearchRan = false
        valueSheetOpen = false
        sheetTarget = null
    }

    fun render(host: ScreenHost) {
        val ctx = host.app
        val theme = ctx.theme
        val container = host.container()
        // The setup surface is built inside the launching Activity, so its context is the only handle
        // to the Activity a value entry needs; a screen is never handed the Activity itself.
        activityRef = activityOf(container)
        ctxRef = ctx
        // This page, not the Activity holding focus, knows which of its fields the phone is typing into.
        pageRoot = container
        activityRef?.let { PhoneRemote.setScreenTextSink(it, ::takeRemoteText) }

        val root = LinearLayout(ctx.app)
        root.orientation = LinearLayout.VERTICAL
        root.setBackgroundColor(theme.bg)
        container.addView(
            root,
            ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )

        val scroll = ScrollView(ctx.app).apply {
            isFillViewport = true
            clipToPadding = false
        }
        root.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        val col = LinearLayout(ctx.app)
        col.orientation = LinearLayout.VERTICAL
        col.setPadding(theme.gutter, theme.px(30f), theme.gutter, theme.px(64f))
        scroll.addView(col)

        addEyebrow(ctx, col, "DEVICE SETUP")
        col.addView(
            Views.text(ctx, "h2", 48f, theme.ink, "Choose how this TV streams", bold = true),
            lp(0),
        )
        col.addView(
            Views.text(
                ctx, "sub", 22f, theme.ink2,
                "Use a Hub for a shared, always-on library, or keep this TV independent with its own sources.",
                maxLines = 2,
            ),
            lp(theme.px(7f)),
        )

        // A paired TV that reopens setup needs to know what it is currently using before it can
        // decide whether to replace it.
        val backend = ctx.prefs.backendChoice()
        val currentHub = ctx.prefs.hubUrl(ctx.app.getString(R.string.hub_url))
        val currentName = ctx.prefs.discoveredHubs().firstOrNull { it.url == currentHub }?.name.orEmpty()
        val current = when {
            backend == Prefs.BACKEND_STANDALONE -> "Currently: this TV is the backend (standalone)."
            backend == Prefs.BACKEND_HUB && currentName.isNotBlank() -> "Currently connected to $currentName."
            backend == Prefs.BACKEND_HUB -> "Currently connected to $currentHub."
            else -> ""
        }
        if (current.isNotBlank()) connectionPanel(ctx, col, current)

        // ---- hubs announcing themselves -------------------------------------------------------
        section(ctx, col, "HUB MODE")
        infoRow(
            ctx,
            col,
            "A Hub keeps profiles, source health and TV settings in one place. It is the recommended choice for a shared home.",
        )
        // The answers get a container of their own so a search can rewrite these rows and nothing else;
        // repainting the whole page is what pulled the focus away and made the column unscrollable.
        val list = LinearLayout(ctx.app).apply { orientation = LinearLayout.VERTICAL }
        hubList = list
        col.addView(list, lp(0))
        paintHubs(host)
        searchActionLabel = actionRow(
            ctx, col,
            "Find Hubs on this network",
            "Discovery only — no connection is made",
            if (scanning) "STOP" else "SEARCH",
        ) { if (scanning) stopScan(host) else scan(host) }

        // ---- or an address nobody announced ---------------------------------------------------
        section(ctx, col, "CONNECT MANUALLY")
        addressField(ctx, col, host)

        // ---- or no hub at all -----------------------------------------------------------------
        section(ctx, col, "STANDALONE MODE")
        standaloneCard(ctx, col, host)
        infoRow(
            ctx, col,
            // This sentence used to describe standalone as the crippled mode - "does not provide … P2P
            // copies or Live TV" - which is not true and was never the plan. Without a Hub this TV *is*
            // the backend: same API on its own port, its own add-on list (install one with the keypad),
            // Live TV from an M3U pasted under Settings › Live TV playlist, and P2P copies from whatever
            // stream add-on answers. What pairing actually adds is one shared household: every TV reads
            // and writes the same library, progress and add-on set, and one control centre in a browser.
            "Without a Hub this TV runs on its own: it plays direct HTTP sources, installs its own add-ons, " +
                "tunes Live TV from a playlist you paste here, and takes P2P copies from stream add-ons. " +
                "A Hub shares that across the house - one library, one progress, one set of add-ons for " +
                "every screen - and gives you a control centre in any browser.",
        )

        // ---- installing a hub, for someone who has never had one ------------------------------
        section(ctx, col, "NEW TO HUBS?")
        infoRow(
            ctx,
            col,
            "Run the Hub on a computer that can stay on, then open its web control centre to manage profiles and sources. Return here to search or enter its address.",
        )

        // A screen that opens onto an empty list is a screen that looks broken, so the first look asks
        // the network once. The watcher has usually already done this pass; isScanning keeps the two
        // from broadcasting at the same time. It is one look per visit: re-arming it on every repaint is
        // what turned "no hub answers here" into a search that never stopped.
        if (!autoSearchRan) {
            autoSearchRan = true
            if (!scanning && !HubDiscovery.isScanning() && ctx.prefs.discoveredHubs().isEmpty()) {
                scan(host, silent = true)
            }
        }
    }

    // ---- what the choices do ----------------------------------------------------------------

    /**
     * One hub, however it was found: remembered as the address to try first next time, its name kept
     * so the list says something a person wrote rather than a host, and the watcher told to look now.
     */
    private fun chooseHub(host: ScreenHost, url: String, name: String) {
        val ctx = host.app
        ctx.prefs.setHubUrl(url)
        ctx.prefs.setHubName(url, name)
        ctx.prefs.setBackendChoice(Prefs.BACKEND_HUB)
        // Same rule as the launch switch: naming a hub means "show me the real library", so the
        // bundled-sample pin cannot survive it.
        ctx.prefs.setFixture("")
        ctx.watch?.rechoose()
        host.openShell()
    }

    /** Standalone: this app hosts the contract itself, so there is no reachability question to ask. */
    private fun goStandalone(host: ScreenHost) {
        val ctx = host.app
        ctx.prefs.setBackendChoice(Prefs.BACKEND_STANDALONE)
        ctx.prefs.setFixture("")
        ctx.watch?.rechoose()
        host.openShell()
    }

    /**
     * One search. It answers into the hub list rather than by rebuilding the page, so the viewer's
     * place in the column and the focus stop they are standing on both survive the answer.
     */
    private fun scan(host: ScreenHost, silent: Boolean = false) {
        val ctx = host.app
        // A second search while one is in flight answers at once with nothing, which would read to the
        // viewer as "no hub" — so the one in flight is left to finish.
        if (scanning || HubDiscovery.isScanning()) return
        val gen = ++scanGen
        scanning = true
        scanCancelled = false
        paintSearchAction()
        paintHubs(host)
        // The run cannot outlive its own usefulness: eight seconds covers the listen window plus a
        // health check per candidate, and past that the search is given up on instead of hanging the
        // screen the viewer is trying to leave.
        armDeadline(host, gen, SCAN_STOP_MS)
        // Ask about everything this TV already has a reason to try, before anything is announced. The
        // field's own value is first because it is what the viewer is looking at; the remembered and
        // previously-found addresses follow, and [HubDiscovery] adds a bounded sweep of this /24 after
        // them so a hub nobody has typed yet is still found without any UDP arriving.
        val seeds = buildList {
            typedAddress.takeIf { it.isNotBlank() }?.let { add(it) }
            ctx.prefs.hubUrl("").takeIf { it.isNotBlank() }?.let { add(it) }
            ctx.prefs.hubLastWorking()?.let { add(it) }
            addAll(ctx.prefs.discoveredHubs().map { it.url })
            addAll(
                ctx.app.getString(R.string.hub_urls).split(',').map { it.trim() }.filter { it.isNotEmpty() },
            )
        }
        HubDiscovery.scan(
            ctx.app,
            ctx.app.getString(R.string.ssdp_search_target),
            ctx.app.resources.getInteger(R.integer.ssdp_search_ms),
            seeds,
            // Painted as each hub is confirmed rather than when the search ends: a /24 sweep answers
            // over a couple of seconds, and a row that appears while the rest is still running is a
            // row the viewer can press without waiting for the slowest quiet address out there.
            onFound = { hub ->
                if (gen == scanGen) {
                    remember(ctx, hub)
                    if (host.currentScreenId() == id) paintHubs(host)
                }
            },
        ) { found ->
            scanDeadline?.let { main.removeCallbacks(it) }
            scanDeadline = null
            // An answer the viewer stopped waiting for, or that a watchdog already gave up on, changes
            // nothing but the button's state.
            val stale = gen != scanGen
            scanning = false
            scanCancelled = false
            if (!stale) {
                for (f in found) remember(ctx, f)
                if (!silent) host.toast(if (found.isEmpty()) "No hub answered" else "Found ${found.size} hub(s)")
            }
            if (host.currentScreenId() == id) {
                paintSearchAction()
                paintHubs(host)
            }
        }
    }

    /** Keep one confirmed hub in the remembered list without dropping the others found before it. */
    private fun remember(ctx: AppContext, hub: HubAddress) {
        val known = LinkedHashMap(ctx.prefs.discoveredHubs().associateBy { it.url })
        val held = known[hub.url]
        // A hub that announced a name keeps it; an address confirmed by a probe alone adds none.
        known[hub.url] = if (held != null && held.name.isNotBlank() && hub.name.isBlank()) held else hub
        ctx.prefs.setDiscoveredHubs(ArrayList(known.values))
    }

    /**
     * The address this TV was already told about, whether or not anything ever announced it. It comes
     * from what was selected or what last answered — not from the search results, because the pairing
     * list used to read only [Prefs.discoveredHubs], and an address that arrived through the launch
     * extra or a typed CONNECT is stored under the hub key alone. That is why a television which had
     * been working showed "No Hub discovered yet" next to its own pre-filled address: the hub was
     * remembered, it was just never in the list this page paints.
     */
    private fun savedHub(ctx: AppContext): HubAddress? {
        val url = HubDiscovery.normalise(
            listOf(ctx.prefs.hubUrl(""), ctx.prefs.hubLastWorking().orEmpty())
                .firstOrNull { it.isNotBlank() },
        ) ?: return null
        return HubAddress(url, ctx.prefs.discoveredHubs().firstOrNull { it.url == url }?.name.orEmpty())
    }

    /** Stop means stop: this run's answer is discarded as soon as the listener reports. */
    private fun stopScan(host: ScreenHost) {
        if (!scanning) return
        val gen = ++scanGen
        scanCancelled = true
        // Discovery cannot be pulled back once it has broadcast, so the row says what is happening and
        // the wait is ended here — otherwise a listener that never reports would leave it stopped forever
        // with no way to search again.
        armDeadline(host, gen, STOP_WAIT_MS)
        paintSearchAction()
    }

    /** Give a run an end date. Past it the state resolves and a late answer is thrown away. */
    private fun armDeadline(host: ScreenHost, gen: Int, ms: Long) {
        scanDeadline?.let { main.removeCallbacks(it) }
        val deadline = Runnable {
            scanDeadline = null
            if (gen == scanGen && scanning) {
                // Retired by number, so an answer that lands after the viewer stopped waiting for one
                // cannot quietly restyle the row they are looking at.
                scanGen++
                scanning = false
                scanCancelled = true
                paintSearchAction()
                paintHubs(host)
            }
        }
        scanDeadline = deadline
        main.postDelayed(deadline, ms)
    }

    /** The button reads as the action it currently offers — search, or the way out of one. */
    private fun paintSearchAction() {
        searchActionLabel?.text = when {
            scanning && scanCancelled -> "STOPPING\u2026"
            scanning -> "STOP"
            else -> "SEARCH"
        }
    }

    /** Rebuild the hub rows and the waiting note in place — nothing above them moves. */
    private fun paintHubs(host: ScreenHost) {
        val ctx = host.app
        val list = hubList ?: return
        list.removeAllViews()
        val looking = scanning || HubDiscovery.isScanning()
        if (looking) {
            infoRow(ctx, list, "Looking for Hubs on this network\u2026")
            if (scanning) infoRow(
                ctx, list,
                "Press STOP on the row below to finish looking.",
            )
        }
        // The address this TV already uses is the first row of its own list, whatever the network
        // answers. It is the one thing on this screen a person has already proven works, and a search
        // that comes back with nothing must not take it away from them.
        val saved = savedHub(ctx)
        val found = ctx.prefs.discoveredHubs().filterNot { it.url == saved?.url }
        if (saved == null && found.isEmpty() && !looking) {
            quietState(
                ctx,
                list,
                "No Hub discovered yet",
                "Start your Hub, then search again. You can also connect with an address below.",
            )
        }
        if (saved != null) {
            hubRow(ctx, list, saved, host, label = "PREVIOUSLY USED", detail = "The address this TV connected to before.")
        }
        for (hub in found) hubRow(ctx, list, hub, host, label = "DISCOVERED", detail = "Announced itself on this network.")
    }

    /** The Activity behind a screen view, found through its context chain. */
    private fun activityOf(view: View): Activity? {
        var c: Context? = view.context
        while (c is android.content.ContextWrapper) {
            if (c is Activity) return c
            c = c.baseContext
        }
        return null
    }

    // ---- small builders -----------------------------------------------------------------------

    private fun hubRow(
        ctx: AppContext,
        col: LinearLayout,
        hub: HubAddress,
        host: ScreenHost,
        label: String = "DISCOVERED",
        detail: String = "Announced itself on this network.",
    ) {
        val theme = ctx.theme
        val radius = theme.radius("panel", 18f)
        val card = LinearLayout(ctx.app).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.px(28f), theme.px(20f), theme.px(28f), theme.px(18f))
            background = panelFill(ctx, radius)
            isFocusable = true
            isClickable = true
            contentDescription = "${hub.display()}. $label Hub at ${hub.url}. $detail Press Select to connect."
        }
        val top = LinearLayout(ctx.app).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        top.addView(
            Views.text(ctx, "li", 26f, theme.ink, hub.display(), bold = true, maxLines = 1),
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        // The chip says how this row got here. A remembered address and an announced one are both worth
        // pressing, but they are not the same kind of known, and a viewer choosing between them should
        // be able to tell which is which without reading the address.
        val discovered = Views.text(ctx, "meta", 15f, theme.brand, label.uppercase(), bold = true)
        discovered.letterSpacing = 0.12f
        discovered.setPadding(theme.px(13f), theme.px(7f), theme.px(13f), theme.px(7f))
        discovered.background = Views.rounded(theme.colorOr("chipBg", theme.surface2), theme.radius("chip", 12f))
        top.addView(discovered)
        card.addView(top)
        card.addView(
            Views.text(ctx, "liMeta", 20f, theme.ink2, hub.url, maxLines = 1),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(8f)
            },
        )
        val action = Views.text(ctx, "meta", 17f, theme.brand, "CONNECT THIS TV  ›", bold = true)
        action.letterSpacing = 0.08f
        card.addView(
            action,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(17f)
            },
        )
        Focus.attach(
            card,
            card,
            ctx,
            radius,
            scale = false,
            animateScale = false,
            elevate = false,
            glowInset = theme.focusGlowInsetSm,
            control = true,
            onClick = { chooseHub(host, hub.url, hub.name) },
        )
        col.addView(card, lp(theme.px(10f)))
    }

    /** The typed-address case: a hub on another network, or one that has not been told to announce. */
    private fun addressField(ctx: AppContext, col: LinearLayout, host: ScreenHost) {
        val theme = ctx.theme
        val radius = theme.radius("panel", 18f)
        val box = LinearLayout(ctx.app)
        box.orientation = LinearLayout.VERTICAL
        box.setPadding(theme.px(28f), theme.px(22f), theme.px(28f), theme.px(24f))
        box.background = panelFill(ctx, radius)
        col.addView(box, lp(theme.px(10f)))

        val overline = Views.text(ctx, "meta", 15f, theme.brand, "HUB ADDRESS", bold = true)
        overline.letterSpacing = 0.12f
        box.addView(overline)
        box.addView(
            Views.text(ctx, "li", 27f, theme.ink, "Connect a Hub by address", bold = true),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(6f)
            },
        )
        box.addView(
            Views.text(ctx, "liMeta", 19f, theme.ink2, "Use this when the Hub is on another network or is not announcing itself.", maxLines = 2),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(5f)
            },
        )
        box.addView(
            Views.text(ctx, "li", 19f, theme.ink2, "Hub address"),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(20f)
            },
        )

        val field = EditText(ctx.app)
        field.hint = "http://<hub-host>:8788"
        field.setText(ctx.prefs.hubUrl(ctx.app.getString(R.string.hub_url)))
        field.setTextColor(theme.ink)
        field.setHintTextColor(theme.ink3)
        field.setTextSize(TypedValue.COMPLEX_UNIT_PX, theme.type("li", 22f))
        field.background = Views.rounded(theme.surface2, theme.radius("field", 8f), theme.px(1f), theme.line)
        field.setPadding(theme.px(18f), theme.px(13f), theme.px(18f), theme.px(13f))
        field.minHeight = theme.px(58f)
        field.setSingleLine(true)
        val inputType = android.text.InputType.TYPE_CLASS_TEXT or
            android.text.InputType.TYPE_TEXT_VARIATION_URI or
            android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        field.inputType = inputType
        // CONNECT reads this value rather than re-reading the view, so what is typed is kept beside it.
        var current = field.text?.toString() ?: ""
        typedAddress = current
        val flp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        flp.topMargin = theme.px(9f)
        box.addView(field, flp)
        // This class of set raises no soft keyboard for a focused field, which left this one readable
        // but impossible to fill. The shared D-pad keypad owns the typing; the field stays as the
        // display of what has been entered.
        field.showSoftInputOnFocus = false
        field.isClickable = true
        field.setOnClickListener {
            typeValue("Hub address", field.text?.toString().orEmpty(), field) { typed ->
                val value = typed.trim()
                field.setText(value)
                current = value
            }
        }
        Focus.attach(
            field,
            field,
            ctx,
            theme.radius("field", 8f),
            scale = false,
            animateScale = false,
            elevate = false,
            control = true,
        )

        field.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, st: Int, c: Int, a: Int) {}
            override fun onTextChanged(s: CharSequence?, st: Int, b: Int, c: Int) {}
            override fun afterTextChanged(s: Editable?) {
                current = s?.toString() ?: ""
                // SEARCH asks this address directly, so typing an address and pressing SEARCH finds a
                // hub that never announces itself — no CONNECT press needed first.
                typedAddress = current
            }
        })

        // Optional. A hub with HUB_TOKEN set answers Basic auth; the TV supplies the household token
        // through the WebView's auth handler, so the page never sees it. Blank means the old open-LAN
        // behaviour, and the field stays out of the way.
        box.addView(
            Views.text(ctx, "li", 19f, theme.ink2, "Access token (only if your Hub asks)"),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(12f)
            },
        )
        val token = EditText(ctx.app)
        token.hint = "optional"
        token.setText(ctx.prefs.hubToken())
        token.setTextColor(theme.ink)
        token.setHintTextColor(theme.ink3)
        token.setTextSize(TypedValue.COMPLEX_UNIT_PX, theme.type("li", 21f))
        token.background = Views.rounded(theme.surface2, theme.radius("field", 8f), theme.px(1f), theme.line)
        token.setPadding(theme.px(18f), theme.px(12f), theme.px(18f), theme.px(12f))
        token.minHeight = theme.px(54f)
        token.setSingleLine(true)
        token.inputType = android.text.InputType.TYPE_CLASS_TEXT or
            android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD or
            android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        // Same rule as the address: the keypad types it, the field shows it, and the watcher below keeps
        // saving whatever ends up in the field.
        token.showSoftInputOnFocus = false
        token.isClickable = true
        token.setOnClickListener {
            typeValue("Access token", token.text?.toString().orEmpty(), token) { typed ->
                token.setText(typed.trim())
            }
        }
        token.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, st: Int, c: Int, a: Int) {}
            override fun onTextChanged(s: CharSequence?, st: Int, b: Int, c: Int) {}
            override fun afterTextChanged(s: Editable?) { ctx.prefs.setHubToken(s?.toString() ?: "") }
        })
        val tlp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        tlp.topMargin = theme.px(8f)
        box.addView(token, tlp)
        Focus.attach(
            token,
            token,
            ctx,
            theme.radius("field", 8f),
            scale = false,
            animateScale = false,
            elevate = false,
            control = true,
        )

        val row = LinearLayout(ctx.app)
        row.orientation = LinearLayout.HORIZONTAL
        row.gravity = Gravity.CENTER_VERTICAL
        val slp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        slp.topMargin = theme.px(14f)

        val save = Views.text(ctx, "button", 20f, theme.onBrand, "CONNECT HUB", bold = true, gravity = Gravity.CENTER)
        save.setPadding(theme.px(24f), theme.px(12f), theme.px(24f), theme.px(12f))
        save.background = Views.rounded(theme.brand, theme.radius("button", 8f))
        save.isFocusable = true
        save.setOnClickListener {
            val url = HubDiscovery.normalise(current)
            if (url == null) {
                addressError = "That is not an address. Try the form http://<hub-host>:8788"
                // Painted where it belongs, not by rebuilding the page: a repaint used to throw away the
                // address just typed along with the viewer's place in the column.
                paintAddressError()
            } else {
                addressError = null
                chooseHub(host, url, "")
            }
        }
        Focus.attach(
            save,
            save,
            ctx,
            theme.radius("button", 8f),
            scale = false,
            animateScale = false,
            elevate = false,
            control = true,
        )
        row.addView(save, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        // The line is built once and shown when there is something to say, so a rejected address does
        // not need a page rebuild to be seen.
        val err = Views.text(ctx, "liMeta", 21f, theme.color("warn", "#F2C33A"), addressError.orEmpty(), maxLines = 2)
        val elp = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        elp.marginStart = theme.px(24f)
        row.addView(err, elp)
        addressErrorView = err
        box.addView(row, slp)
        paintAddressError()
    }

    /** Show or hide the one-line complaint about the typed address, without touching anything else. */
    private fun paintAddressError() {
        val view = addressErrorView ?: return
        view.text = addressError.orEmpty()
        view.visibility = if (addressError.isNullOrBlank()) View.GONE else View.VISIBLE
    }

    /**
     * Ask for a value on the shared remote keypad. A screen is never handed the Activity, but its views
     * are built inside one, so the keypad is opened from the Activity this page was drawn into.
     */
    private fun typeValue(title: String, initial: String, field: EditText?, onValue: (String) -> Unit) {
        val activity = activityRef ?: return
        val ctx = ctxRef ?: return
        // The grid is a sheet on the window, so while it is up nothing on this page holds focus. Pointing
        // the phone's keyboard at the field the grid was opened for is what lets the same value be filled
        // by either hand, and the keypad still owns its own buffer until Done.
        valueSheetOpen = true
        sheetTarget = field
        pageRoot?.let { watchValueSheet(it) }
        TvKeypad.prompt(activity, ctx, title, initial) { typed ->
            valueSheetOpen = false
            sheetTarget = null
            onValue(typed)
        }
    }

    /** A run typed on the paired phone lands in the field this page's keypad sheet was opened for. */
    private fun takeRemoteText(text: String): Boolean {
        if (!valueSheetOpen) return false
        val target = sheetTarget ?: return false
        if (!target.isAttachedToWindow) return false
        val clean = text.filter { !it.isISOControl() && !it.isWhitespace() }
        if (clean.isEmpty()) return true
        target.append(clean)
        return true
    }

    /**
     * Focus coming back inside the page is how this screen learns the keypad sheet went away — Done,
     * Cancel or BACK, whichever way. Until then the remote keeps its letters for the field above.
     */
    private fun watchValueSheet(root: View) {
        val observer = root.viewTreeObserver
        sheetWatcher?.let { observer.removeOnGlobalFocusChangeListener(it) }
        var watcher: android.view.ViewTreeObserver.OnGlobalFocusChangeListener? = null
        watcher = android.view.ViewTreeObserver.OnGlobalFocusChangeListener { _, now ->
            if (valueSheetOpen && viewWithin(now, root)) {
                valueSheetOpen = false
                sheetTarget = null
                watcher?.let { observer.removeOnGlobalFocusChangeListener(it) }
                sheetWatcher = null
            }
        }
        sheetWatcher = watcher
        observer.addOnGlobalFocusChangeListener(watcher)
    }

    private fun viewWithin(view: View?, ancestor: View): Boolean {
        var v: View? = view
        while (v != null) {
            if (v === ancestor) return true
            v = v.parent as? View
        }
        return false
    }

    // ---- setup surface ------------------------------------------------------------------------

    private fun addEyebrow(ctx: AppContext, col: LinearLayout, label: String) {
        val eyebrow = Views.text(ctx, "meta", 16f, ctx.theme.brand, label, bold = true)
        eyebrow.letterSpacing = 0.16f
        col.addView(eyebrow, lp(0))
    }

    private fun panelFill(ctx: AppContext, radius: Int) = Views.rounded(
        ctx.theme.colorOr("settingsPanel", ctx.theme.surface),
        radius,
        maxOf(1, ctx.theme.px(1f)),
        ctx.theme.colorOr("settingsPanelStroke", ctx.theme.line),
    )

    private fun connectionPanel(ctx: AppContext, col: LinearLayout, value: String) {
        val theme = ctx.theme
        val radius = theme.radius("panel", 18f)
        val panel = LinearLayout(ctx.app).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.px(28f), theme.px(18f), theme.px(28f), theme.px(18f))
            background = panelFill(ctx, radius)
        }
        val label = Views.text(ctx, "meta", 15f, theme.brand, "CURRENT CONNECTION", bold = true)
        label.letterSpacing = 0.13f
        panel.addView(label)
        panel.addView(
            Views.text(ctx, "li", 23f, theme.ink, value, bold = true, maxLines = 2),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(6f)
            },
        )
        col.addView(panel, lp(theme.px(18f)))
    }

    private fun quietState(ctx: AppContext, col: LinearLayout, title: String, detail: String) {
        val theme = ctx.theme
        val panel = LinearLayout(ctx.app).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.px(28f), theme.px(18f), theme.px(28f), theme.px(18f))
            background = Views.rounded(
                theme.colorOr("chipBg", theme.surface2),
                theme.radius("panel", 18f),
                maxOf(1, theme.px(1f)),
                theme.line,
            )
            contentDescription = "$title. $detail"
        }
        panel.addView(Views.text(ctx, "li", 23f, theme.ink, title, bold = true))
        panel.addView(
            Views.text(ctx, "liMeta", 19f, theme.ink2, detail, maxLines = 3),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(6f)
            },
        )
        col.addView(panel, lp(theme.px(10f)))
    }

    private fun standaloneCard(ctx: AppContext, col: LinearLayout, host: ScreenHost) {
        val theme = ctx.theme
        val radius = theme.radius("panel", 18f)
        val card = LinearLayout(ctx.app).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(theme.px(28f), theme.px(22f), theme.px(28f), theme.px(20f))
            background = panelFill(ctx, radius)
            isFocusable = true
            isClickable = true
            contentDescription = "Run on this TV. Standalone mode. Press Select to start standalone mode."
        }
        val label = Views.text(ctx, "meta", 15f, theme.brand, "RUN ON THIS TV", bold = true)
        label.letterSpacing = 0.13f
        card.addView(label)
        card.addView(
            Views.text(ctx, "li", 28f, theme.ink, "Keep this TV independent", bold = true),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(7f)
            },
        )
        card.addView(
            Views.text(ctx, "liMeta", 19f, theme.ink2, "Add sources here and watch directly from this television — no second machine required.", maxLines = 2),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(6f)
            },
        )
        val action = Views.text(ctx, "meta", 17f, theme.brand, "START STANDALONE  ›", bold = true)
        action.letterSpacing = 0.08f
        card.addView(
            action,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = theme.px(18f)
            },
        )
        Focus.attach(
            card,
            card,
            ctx,
            radius,
            scale = false,
            animateScale = false,
            elevate = false,
            glowInset = theme.focusGlowInsetSm,
            control = true,
            onClick = { goStandalone(host) },
        )
        col.addView(card, lp(theme.px(10f)))
    }

    private fun section(ctx: AppContext, col: LinearLayout, label: String) {
        val title = Views.text(ctx, "rowTitle", 21f, ctx.theme.ink3, label, bold = true)
        title.letterSpacing = 0.14f
        col.addView(title, lp(ctx.theme.px(30f)))
    }

    private fun infoRow(ctx: AppContext, col: LinearLayout, value: String) {
        val theme = ctx.theme
        val row = LinearLayout(ctx.app).apply {
            setPadding(theme.px(28f), theme.px(16f), theme.px(28f), theme.px(16f))
            background = Views.rounded(
                theme.colorOr("chipBg", theme.surface2),
                theme.radius("panel", 18f),
                maxOf(1, theme.px(1f)),
                theme.line,
            )
        }
        row.addView(Views.text(ctx, "liMeta", 19f, theme.ink2, value, maxLines = 4))
        col.addView(row, lp(theme.px(10f)))
    }

    private fun actionRow(
        ctx: AppContext,
        col: LinearLayout,
        label: String,
        value: String,
        action: String,
        onClick: () -> Unit,
    ): TextView {
        val theme = ctx.theme
        val radius = theme.radius("panel", 18f)
        val row = LinearLayout(ctx.app).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(theme.px(28f), theme.px(18f), theme.px(28f), theme.px(18f))
            background = panelFill(ctx, radius)
            isFocusable = true
            isClickable = true
            contentDescription = "$label. $value. Press Select to $action."
        }
        val copy = LinearLayout(ctx.app).apply { orientation = LinearLayout.VERTICAL }
        copy.addView(Views.text(ctx, "li", 24f, theme.ink, label, bold = true))
        if (value.isNotBlank()) {
            copy.addView(
                Views.text(ctx, "liMeta", 18f, theme.ink2, value, maxLines = 2),
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = theme.px(5f)
                },
            )
        }
        row.addView(copy, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val actionView = Views.text(ctx, "meta", 16f, theme.brand, action, bold = true, gravity = Gravity.END)
        actionView.letterSpacing = 0.08f
        row.addView(
            actionView,
            marginLp(theme.px(24f)),
        )
        Focus.attach(
            row,
            row,
            ctx,
            radius,
            scale = false,
            animateScale = false,
            elevate = false,
            glowInset = theme.focusGlowInsetSm,
            control = true,
            onClick = onClick,
        )
        col.addView(row, lp(theme.px(10f)))
        // The caller keeps the label so a search can rename its own button while it runs.
        return actionView
    }

    /** Two lines stacked inside a horizontal row: the name, and the address under it. */
    private fun col2(ctx: AppContext, parent: LinearLayout, a: View, b: View) {
        val stack = LinearLayout(ctx.app)
        stack.orientation = LinearLayout.VERTICAL
        stack.addView(a, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val blp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        blp.topMargin = ctx.theme.px(4f)
        stack.addView(b, blp)
        parent.addView(stack, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    }

    private fun marginLp(ml: Int): LinearLayout.LayoutParams {
        val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        lp.marginStart = ml
        return lp
    }

    private fun lp(top: Int): LinearLayout.LayoutParams {
        val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        lp.topMargin = top
        return lp
    }
}
