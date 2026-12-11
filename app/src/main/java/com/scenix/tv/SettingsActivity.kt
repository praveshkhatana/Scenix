package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.ViewTreeObserver
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.PerfProbe
import com.scenix.tv.core.Motion
import com.scenix.tv.core.Focus
import com.scenix.tv.core.HubEndpoint
import com.scenix.tv.core.HubUpdate
import com.scenix.tv.core.ImmichClient
import com.scenix.tv.core.Prefs
import com.scenix.tv.core.PhonePairing
import com.scenix.tv.core.PhoneRemote
import com.scenix.tv.core.Screens
import com.scenix.tv.core.Theme
import com.scenix.tv.core.TvKeypad
import com.scenix.tv.core.Updates
import com.scenix.tv.core.Views
import com.scenix.tv.sdk.ThemeScreenContract
import org.json.JSONArray
import org.json.JSONObject

/**
 * The television's own settings page. It covers the preferences that change what a D-pad viewer
 * hears and sees — the language order, the quality ceiling — and the household's people, add-ons,
 * packs and lock. Reads and writes the same `/app/v1` contract the web page uses, so the two
 * surfaces cannot disagree.
 */
class SettingsActivity : Activity(), PhoneRemote.TextTarget {

    private lateinit var app: AppContext
    private lateinit var profileId: String
    private val remote get() = (application as ScenixApp).phoneRemote
    private lateinit var root: FrameLayout
    private lateinit var page: LinearLayout
    private lateinit var rows: LinearLayout
    private lateinit var contentScroll: ScrollView
    private lateinit var status: TextView
    private lateinit var phoneRail: LinearLayout
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }
    private var prefs: JSONObject? = null
    private var rowList: JSONArray? = null
    private var globalRows: JSONObject? = null
    private var rowsCfg: JSONObject? = null
    private var picker: View? = null
    // The row that opened the last picker; it takes focus back when the picker
    // closes, so the remote never lands on the page's back control by accident.
    private var pickerReturn: View? = null
    // The D-pad is trapped inside a picker: Android's default search treats the overlay as a plain
    // rectangle and can hand focus to a row behind it, which turned "pick a theme" into "open Live TV".
    // Rows are built as a contiguous prefix: an option below the sheet's fold does not exist as a view
    // until either the tail pass reaches it or the ring asks for it, so the list grows while the
    // catalogue of what the sheet offers (`pickerSpecs`) does not.
    private val pickerRows = ArrayList<View>()
    private var pickerSpecs: List<Pair<String, String>> = emptyList()
    private var pickerOnPick: ((String) -> Unit)? = null
    private var pickerCurrent = ""
    private var pickerTitle = ""
    private var pickerTitleView: android.widget.TextView? = null
    private var pickerListHost: LinearLayout? = null
    // A replaced sheet invalidates every pending build of the previous one.
    private var pickerGeneration = 0
    private var lockInfo: JSONObject? = null
    // A failed settings read is not evidence that the household lock is off. Protected routes stay
    // absent until this screen receives a current settings object from the Hub.
    private var householdSettingsReady = false
    // Settings has household-level routes, so a profile lookup must fail closed.  A profile is
    // allowed to see them only after this screen has positively identified it as an adult.
    private var profileKind = "unknown"
    // The name shown on the Overview summary. Kept beside `profileKind` because both come from the
    // same trusted profile snapshot and both must clear when that snapshot fails.
    private var profileName = ""
    private var profileLiveAllowed = false
    private var pinLayer: FrameLayout? = null
    private var pinIsGate = false
    private val pinBuf = StringBuilder()
    private var pinSub: TextView? = null
    private var pinDots: TextView? = null
    private var pinOnDone: ((String) -> Unit)? = null
    // The text fields this screen owns — an add-on address, an Immich server, an Immich API key —
    // are filled by one surface. It takes input from the D-pad keypad, from the paired phone's
    // keyboard and from a hardware keyboard, into the same value, so nobody has to find another
    // Activity to type forty characters.
    private var sheetLayer: FrameLayout? = null
    private var sheetPanel: LinearLayout? = null
    private var sheetField: EditText? = null
    private var sheetNote: TextView? = null
    private var sheetReturn: View? = null
    private var sheetValue = StringBuilder()
    /** True while the shared keypad sheet stands over this screen — its own field sheet, or a picker. */
    private var keypadOpen = false
    private var sheetBusy = false
    private var keypadWatcher: ViewTreeObserver.OnGlobalFocusChangeListener? = null
    private var fieldSanitize: (String) -> String = { it }
    private var fieldVerdict: (String) -> String? = { null }
    private var fieldCommit: (String) -> Unit = {}
    private var fieldIdleHelp = ""
    private var adminUnlocked = false
    // New hubs bind an unlock to a short-lived server capability. Older compatible hubs only
    // answer `{ok:true}`, so retain their visit-local behavior while requiring a fresh PIN after a
    // real capability expires or the server rejects it.
    private var adminUnlockUsesSession = false

    /**
     * The page is one scannable column of clearly labelled groups. The remote never has to learn a
     * second navigation level: safe preferences are in plain sight, and the household areas sit
     * behind one locked row at the bottom. The phone QR stays pinned beside the column for the whole
     * visit, so pairing is never a hunt through a sub-page.
     */
    private val controlsByKey = LinkedHashMap<String, View>()
    // The first onResume follows onCreate and the initial load below. Later resumes are returns from
    // child administration screens, where another device may have changed or expired the Settings
    // capability while this Activity was paused.
    private var resumedOnce = false
    /**
     * A return from a child screen refreshes the server snapshot, but it must not tear down the
     * control centre while the three reads are in flight.  Apart from looking like a flicker, the
     * old behaviour reset a viewer from (say) Household back to Overview every time an editor returned.
     */
    private var settingsRefreshVersion = 0
    private var householdRefreshPending = false
    private var themeSaveInFlight = false
    private var deferredFocusKey: String? = null
    private var deferredScrollY: Int? = null

    // ---- settings index ------------------------------------------------------------------------
    /**
     * Where one setting lives: the panel tab it sits under and the group heading above it. The search
     * sheet names both, because a result that says only "Debrid" leaves the viewer wondering which of
     * five panels owns it.
     */
    private data class SettingPlace(val label: String, val category: Int, val group: String)

    /**
     * Every setting this screen can paint, written down once so the search can name settings in panels
     * that have not been opened yet — a locked Sources panel still has an Add-ons control, and hiding it
     * from the list is how a viewer ends up hunting tab by tab. Rows are also recorded as they are
     * actually painted ([renderedPlaces]), which keeps this list honest about conditional controls
     * instead of promising a jump to something this household does not have.
     */
    private val settingCatalogue = listOf(
        SettingPlace("Theme", 0, "Appearance"),
        SettingPlace("Extra themes", 0, "Appearance"),
        SettingPlace("Interface size", 0, "Appearance"),
        SettingPlace("Audio language", 0, "Playback"),
        SettingPlace("Subtitles", 0, "Playback"),
        SettingPlace("Video quality", 0, "Playback"),
        SettingPlace("Live TV channels", 0, "Playback"),
        SettingPlace("People", 0, "Profiles & kids"),
        SettingPlace("Switch person", 0, "Profiles & kids"),
        SettingPlace("Controllers", 0, "This TV"),
        SettingPlace("Auto update", 0, "This TV"),
        SettingPlace("Check for updates", 0, "This TV"),
        SettingPlace("Home shelves", 1, "Home & library"),
        SettingPlace("Categories", 1, "Home & library"),
        SettingPlace("Library and search", 1, "Home & library"),
        SettingPlace("Live TV playlist", 1, "Home & library"),
        SettingPlace("Source packs", 2, "Sources & add-ons"),
        SettingPlace("Add-ons", 2, "Sources & add-ons"),
        SettingPlace("Install an add-on", 0, "Sources & add-ons"),
        SettingPlace("Immich photos", 2, "Sources & add-ons"),
        SettingPlace("Debrid", 2, "Sources & add-ons"),
        SettingPlace("Hub connection", 3, "Network & hub"),
        SettingPlace("Update Hub", 3, "Network & hub"),
        SettingPlace("Local files", 3, "Network & hub"),
        SettingPlace("Settings lock", 4, "Advanced"),
        SettingPlace("Change PIN", 4, "Advanced"),
    )

    /** The group heading the next row will sit under, so a recorded place names its own home. */
    private var currentGroup = ""
    private val groupOrder = LinkedHashMap<Int, MutableList<String>>()
    // Order read back out of the catalogue, so a panel that has not been painted yet still contributes
    // its settings in the order the page would show them rather than alphabetically.
    private val catalogueGroupOrder: Map<Int, List<String>> = LinkedHashMap<Int, MutableList<String>>().apply {
        for (place in settingCatalogue) getOrPut(place.category) { ArrayList() }
            .let { if (!it.contains(place.group)) it.add(place.group) }
    }
    private val catalogueIndexOf: Map<String, Int> =
        settingCatalogue.withIndex().associate { (index, place) -> place.label to index }
    private val visitedCategories = LinkedHashSet<Int>()
    private val renderedPlaces = LinkedHashMap<String, SettingPlace>()
    /** The places recorded by the paint pass in flight; committed to [renderedPlaces] when it ends. */
    private val paintingPlaces = LinkedHashMap<String, SettingPlace>()
    // Typed on the phone remote while the sheet is open. The television has no keyboard; the pairing
    // rail beside this column does, so the query arrives as text and narrows the list in place.
    private var searchQuery = ""
    private var searchIsOpen = false

    // Measured on the launch panel, not guessed: painting the whole first panel before anything was on
    // screen cost 270 ms of named main-thread work (`settings.rows cat=0`), and ActivityTaskManager
    // priced the screen at Displayed +429ms with a `Skipped 36 frames!` line behind it. Only what the
    // viewer can actually see is built for the first frame; everything below the fold is appended one
    // frame later, so the first traversal stops paying for plates nobody has reached yet. Each queued
    // plate carries its own name: priced on the launch panel the deferred pass was 202 ms in a single
    // slice with nothing else opened inside it, which attributes cost to the page but not to a row.
    private val deferredRows = ArrayList<Pair<String, () -> Unit>>()
    private var rowBuildBudget = -1
    private var paintGeneration = 0

    // ---- phone pairing rail --------------------------------------------------------------------
    // The session itself belongs to the app (core/PhoneRemote) so a phone that paired here keeps
    // driving Search, Detail and the player after this screen closes. This Activity only paints the
    // rail from the snapshots the relay publishes.
    private var remoteStatusView: TextView? = null
    private var remoteUrlView: TextView? = null
    private var remoteCodeView: TextView? = null
    private var remoteQrHost: FrameLayout? = null
    private var remotePairing: PhoneRemote.Pairing? = null

    // ---- categories ----------------------------------------------------------------------------
    // The same horizontal stop grammar as Home's section pills: pick a category, its panel replaces
    // the one above. The household PIN gate travels with every guarded panel, so unlocking once
    // unlocks them for the whole visit exactly as the single long page did.
    private val categories = ThemeScreenContract.settings.presentation.getJSONArray("sections").let { sections ->
        List(sections.length()) { sections.getJSONObject(it) }
    }
    private val categoryLabels = categories.map { it.getString("label") }
    private var category = 0
    private lateinit var categoryStrip: LinearLayout
    private lateinit var categoryScroll: HorizontalScrollView
    private lateinit var backControl: View
    private var categoryStops: List<TextView> = emptyList()
    // Each stop's pill lives on a wrapper cell: Focus.attach may only ever draw its ring as the
    // cell's foreground, never touch the pill background.
    private var categoryCells: List<FrameLayout> = emptyList()



    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        app = (application as ScenixApp).ctx
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        if (profileId.isBlank()) { finish(); return }

        root = FrameLayout(this).apply {
            val ground = Screens.wall(app)
            if (ground != null) background = ground else setBackgroundColor(app.theme.bg)
        }
        page = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.INVISIBLE
        }
        // Measured, not assumed: the panel's entry frames were dominated by main-thread time outside
        // raster, so each piece of this one-shot construction is priced by name when tv-perf's frame
        // probe (`debug.scenix.perf 1`) is armed. The probe costs nothing when it is off.
        val bar = PerfProbe.span("settings.topBar", 4.0) { topBar() }
        page.addView(bar, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, app.theme.space("navHeight", 96f),
        ))
        // Console grammar: Settings opens on the same horizontal section strip Home paints, and each
        // stop swaps the panel below it. One long scroll of everything was the shape the household
        // never finished reading; this is the shape they already know from the home screen.
        categoryStrip = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            clipChildren = false
            clipToPadding = false
        }
        categoryScroll = HorizontalScrollView(this).apply {
            isFocusable = false
            isHorizontalScrollBarEnabled = false
            clipToPadding = false
            val top = app.theme.space("settingsTabInset", 8f)
            setPadding(app.theme.gutter, top, app.theme.gutter, top)
            addView(categoryStrip)
        }
        page.addView(categoryScroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        // The settings column and the phone rail are siblings. The rail never scrolls away, so the
        // QR is already on screen when Settings opens, and the remote can still walk the whole
        // column with UP/DOWN without ever being asked to find the pairing card.
        val body = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            clipChildren = false
            clipToPadding = false
        }
        contentScroll = ScrollView(this).apply {
            isFocusable = false
            isFocusableInTouchMode = false
            isVerticalScrollBarEnabled = false
            clipToPadding = false
            clipChildren = false
        }
        rows = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            // Extra canvas keeps focused plates and keylines inside the 1080p scroll viewport.
            setPadding(
                app.theme.gutter, Screens.listGap(app), app.theme.space("settingsColumnGap", 24f),
                app.theme.space("settingsBottomInset", 48f),
            )
            clipChildren = false
            clipToPadding = false
        }
        contentScroll.addView(rows)
        body.addView(contentScroll, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
        phoneRail = PerfProbe.span("settings.phoneRail", 4.0) { buildPhoneRail() }
        // The rail sits fixed beside a scrolling column; at large UI zoom its copy can outgrow the
        // screen. A plain non-focusable scroll container keeps the pairing text reachable instead
        // of cut mid-sentence at the bezel — on touch devices it scrolls, on TV the content fits.
        body.addView(ScrollView(this).apply {
            isFocusable = false
            isVerticalScrollBarEnabled = false
            setFillViewport(true)
            addView(phoneRail, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ))
        }, LinearLayout.LayoutParams(
            phoneRailWidth(), ViewGroup.LayoutParams.MATCH_PARENT,
        ).apply { marginEnd = app.theme.gutter })
        page.addView(body, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(page, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)
        PerfProbe.span("settings.categoryStrip", 4.0) { buildCategoryStrip() }
        Motion.enter(app.theme, root)
        load()
    }

    override fun onResume() {
        super.onResume()
        if (resumedOnce && !isFinishing && !isDestroyed) load()
        resumedOnce = true
        // The rail paints from the relay's snapshots. The session is not this screen's to keep or
        // close — it belongs to the app, and it survives leaving Settings.
        remote.onPairing = { pairing ->
            remotePairing = pairing
            renderPhoneRail()
        }
        remote.ensureSession()
    }

    override fun onPause() {
        remote.onPairing = null
        super.onPause()
    }

    private fun topBar(): View {
        val (bar, s) = Screens.topBar(this, app, "Settings") { onBackPressed() }
        status = s
        backControl = bar.getChildAt(0)
        backControl.id = View.generateViewId()
        return bar
    }

    override fun onBackPressed() = super.onBackPressed()

    private fun load() {
        val generation = ++settingsRefreshVersion
        // "Have we already painted a household snapshot here" is the question the wording, the viewport
        // restore and the first-frame row budget all answer. It used to be asked of `page.visibility`,
        // which stopped meaning it as soon as the chrome was revealed before the data.
        val refreshing = snapshotSeen
        loadStartNs = System.nanoTime()
        // Preserve the exact remote stop and viewport before an ordinary child return refresh. The
        // eventual paint consumes these values once, so a return from an editor keeps its place in
        // the one long page.
        if (refreshing) {
            deferredFocusKey = focusedControlKey()
            deferredScrollY = contentScroll.scrollY
        }
        // The chrome of this page — top bar, panel tabs, phone pairing rail, the status line below
        // them — is built synchronously in onCreate; only the rows need the hub. Measured on the launch
        // panel, building the visible rows first halved the worst entry frame (948-964 ms to 318-648 ms)
        // and left ActivityTaskManager's `Displayed` where it was (+346/+429 ms before, +387/+361 after),
        // because the whole page stayed invisible until three independent answers landed: on a slow hub
        // the viewer saw a black screen rather than a screen that had not finished drawing. So the page
        // shows what it already has and the rows arrive with their snapshot. Protected routes still fail
        // closed — nothing is painted here that the household has not earned.
        // `debug.scenix.abl=oldReveal` restores the old gate, and `settingsDelayMs=1200` manufactures the
        // network wait on an emulator whose hub is next door; both exist so this can be priced off the
        // launch device instead of argued about.
        if (!refreshing && !PerfProbe.ablate("oldReveal")) page.visibility = View.VISIBLE
        // A refresh replaces the household authority snapshot as a whole.  Keep the existing
        // composition visible while its requests are in flight, but never retain its lock state as
        // an authority: protected actions already wait on `householdRefreshPending`, and the new
        // snapshot is the only one allowed to re-enable household routes.
        lockInfo = null
        householdSettingsReady = false
        householdRefreshPending = true
        status.text = if (refreshing) "Refreshing settings…" else "Reading your preferences…"

        // These endpoints are independent. Starting them together removes two serial network
        // waits on every return from a child screen, and applying one coherent snapshot prevents
        // the section rail from briefly claiming adult access before its profile check arrives.
        var prefsDone = false
        var profilesDone = false
        var settingsDone = false
        var capsDone = false
        var nextLiveAllowed = false
        var nextPrefs: JSONObject? = null
        var nextPrefsError: String? = null
        var nextProfiles: List<ProfileInfo>? = null
        var nextProfilesError: String? = null
        var nextSettings: JSONObject? = null
        var nextSettingsError: String? = null

        fun completeIfReady() {
            if (!prefsDone || !profilesDone || !settingsDone || !capsDone || generation != settingsRefreshVersion ||
                isFinishing || isDestroyed
            ) return

            householdRefreshPending = false
            if (PerfProbe.on()) {
                // The wait itself, named beside the build spans. Every frame metric starts counting once a
                // frame exists, so a page that draws nothing while it waits has no number anywhere else.
                Log.i(PerfProbe.TAG, "wait settings.data ${String.format(java.util.Locale.US, "%.1f", (System.nanoTime() - loadStartNs) / 1e6)}ms")
            }
            snapshotSeen = true
            profileLiveAllowed = nextLiveAllowed
            val resolvedPrefs = nextPrefs
            if (resolvedPrefs == null) {
                // Do not erase a currently visible, known-good control centre just because a
                // refresh lost the network. Protected routes still fail closed: a failed refresh
                // cannot keep an old adult/household assertion alive. On first entry there is no
                // snapshot to retain, so reveal the existing status line instead of a blank wall.
                profileKind = "unknown"
                profileName = ""
                householdSettingsReady = false
                lockInfo = null
                status.text = nextPrefsError ?: "The hub is not answering"
                // The safe groups still read from the last good profile snapshot when one exists.
                // A first entry with no snapshot has nothing to paint, so reveal the status line.
                if (refreshing) paint()
                page.visibility = View.VISIBLE
                return
            }

            prefs = resolvedPrefs
            val profile = nextProfiles?.firstOrNull { it.id == profileId }
            // A missing or failed profile answer stays fail-closed.  We only fall back to Home when
            // the fresh snapshot actually revokes the section that was open; normal adult returns
            // retain their section, scroll position and focused control.
            profileKind = if (profile != null && !profile.kids) "adult" else "kids"
            profileName = profile?.name.orEmpty()
            val root = nextSettings
            if (root != null) {
                val household = root.optJSONObject("settings")
                householdSettingsReady = household != null
                rowList = root.optJSONArray("rows")
                globalRows = household?.optJSONObject("rows")
                // An older compatible Hub may omit a lock block, which explicitly means unlocked.
                // A missing settings object is unknown and remains closed instead.
                lockInfo = household?.optJSONObject("lock") ?: household?.let { JSONObject().put("enabled", false) }
                // The editor edits this profile's rows; the household's list is the floor it cannot lift.
                rowsCfg = resolvedPrefs.optJSONObject("rows") ?: JSONObject()
            } else {
                householdSettingsReady = false
                lockInfo = null
                rowList = null
                globalRows = null
                rowsCfg = resolvedPrefs.optJSONObject("rows") ?: JSONObject()
            }

            status.text = when {
                root == null -> nextSettingsError ?: "Household controls are unavailable"
                nextProfiles == null -> nextProfilesError ?: "Profile access could not be confirmed"
                else -> ""
            }
            paint()
            page.visibility = View.VISIBLE
            if (intent.getBooleanExtra(ImmichGalleryActivity.EXTRA_SHOW_SETTINGS, false)
                && isTrustedAdult() && householdSettingsReady
            ) {
                intent.removeExtra(ImmichGalleryActivity.EXTRA_SHOW_SETTINGS)
                requireSources { showImmichMenu() }
                return
            }
            // Entering a screen lands on its first content stop, never on chrome. Re-entry uses
            // the viewport snapshot captured above instead of stealing the remote back to the top.
            if (!enteredOnce) {
                enteredOnce = true
                firstRow?.post { firstRow?.requestFocus() }
            }
        }

        fun begin() {
            api.prefs(profileId) { value, error ->
                if (generation != settingsRefreshVersion || isFinishing || isDestroyed) return@prefs
                nextPrefs = value
                nextPrefsError = error
                prefsDone = true
                completeIfReady()
            }
            api.profiles { value, error ->
                if (generation != settingsRefreshVersion || isFinishing || isDestroyed) return@profiles
                nextProfiles = value
                nextProfilesError = error
                profilesDone = true
                completeIfReady()
            }
            api.settings { value, error ->
                if (generation != settingsRefreshVersion || isFinishing || isDestroyed) return@settings
                nextSettings = value
                nextSettingsError = error
                settingsDone = true
                completeIfReady()
            }
            api.caps(profileId) { caps ->
                if (generation != settingsRefreshVersion || isFinishing || isDestroyed) return@caps
                nextLiveAllowed = caps?.live == true
                capsDone = true
                completeIfReady()
            }
        }
        // `debug.scenix.abl=settingsDelayMs=1200` holds all three answers back together. The launch panel's
        // hub is across the room and an emulator's is next door, so this is how a reveal policy gets priced
        // without spending ten minutes of wifi adb on the launch device. It only bites while the frame probe
        // is armed, and never changes what a normal run does.
        val delayMs = PerfProbe.ablateInt("settingsdelayms", 0)
        if (delayMs <= 0 || !PerfProbe.on()) begin()
        else rows.postDelayed({ if (!isFinishing && !isDestroyed) begin() }, delayMs.toLong())
    }

    /** Set once a household snapshot has been applied here; first entry is allowed to look unfinished. */
    private var snapshotSeen = false

    /** Start of the current household fetch, so the wait itself can be reported beside the build spans. */
    private var loadStartNs = 0L

    /** Has a panel ever been built in this screen? Only that first pass defers its below-the-fold plates. */
    private var firstPaintDone = false

    private var enteredOnce = false

    private var firstRow: View? = null

    /** Unknown profiles take the same least-privilege route as a child until the Hub identifies them. */
    private fun isTrustedAdult(): Boolean = profileKind == "adult"

    private fun paint() {
        // A rebuild must never strand the remote on chrome: the row the viewer was on keeps the
        // ring, and the viewport stays where it was. A first paint lands on the first control.
        val keepKey = deferredFocusKey ?: focusedControlKey()
        val keepScrollY = deferredScrollY ?: contentScroll.scrollY
        // These values are written by a background refresh exactly once.  Clear them before
        // building so an unrelated paint (for example an Auto-update toggle) never resurrects an
        // old scroll location.
        deferredFocusKey = null
        deferredScrollY = null
        val generation = ++paintGeneration
        rows.removeAllViews()
        firstRow = null
        controlsByKey.clear()
        deferredRows.clear()
        // A first reveal defers; an ordinary repaint (a toggle, a return from an editor) paints the
        // whole panel again in one pass, exactly as before, so nothing the viewer was looking at can
        // arrive late on a screen they are already reading. This asks whether a panel has ever been
        // built here rather than whether the page is visible: the chrome is visible long before the
        // first row exists, and the budget belongs to the rows, not to the page.
        rowBuildBudget = if (firstPaintDone) -1 else FIRST_FRAME_ROWS
        val p = prefs ?: return

        refreshCategoryStrip()
        // The index is rebuilt per panel and committed only once the pass is whole, so the search row
        // never shows a half-painted count and a control that vanished between refreshes (a backend
        // switch, a lock turned off) stops being offered as a jump target.
        currentGroup = ""
        paintingPlaces.clear()
        paintSectionIntro()
        paintSearchEntry()
        // The action, not a setting: one plate past the search row on every panel, so "install an
        // add-on" is never a hunt through the tabs that hide it.
        paintAddonEntry()
        PerfProbe.span("settings.rows cat=$category", 8.0) {
            when (categories[category].getString("id")) {
                "personal" -> paintSafeGroups(p)
                "household" -> paintHouseholdGroup()
                "sources" -> paintSourcesGroup()
                "hub" -> guarded { paintNetworkRows() }
                "advanced" -> guarded { paintAdvancedRows() }
                else -> error("Unknown Settings section")
            }
        }
        firstPaintDone = true
        renderedPlaces.entries.removeAll { it.value.category == category }
        renderedPlaces.putAll(paintingPlaces)
        visitedCategories.add(category)

        if (deferredRows.isNotEmpty()) {
            val queued = ArrayList(deferredRows)
            deferredRows.clear()
            val paintCategory = category
            rows.post {
                if (isFinishing || isDestroyed) return@post
                // A tab press or a refresh in the meantime owns `rows` now; stale plates must not be
                // appended to a panel that has since been rebuilt.
                if (generation != paintGeneration) return@post
                rowBuildBudget = -1
                PerfProbe.span("settings.rows.later cat=$paintCategory", 8.0) {
                    // One name per plate. The panel's deferred pass was one 202 ms slice with nothing
                    // nested inside it, which says the page is expensive without saying which row is.
                    for ((what, build) in queued) PerfProbe.span("settings.plate $what", 4.0) { build() }
                }
            }
        }

        rows.post {
            if (isFinishing || isDestroyed || generation != paintGeneration) return@post
            contentScroll.scrollTo(0, keepScrollY.coerceAtLeast(0))
            // Resolved here rather than during the paint: a jump can aim at a plate the deferral has
            // only just appended, and that handoff runs before this one, so the map is complete by now.
            val tab = categoryStops[category]
            backControl.nextFocusDownId = tab.id
            tab.nextFocusDownId = firstRow?.id ?: tab.id
            firstRow?.nextFocusUpId = tab.id
            (controlsByKey[keepKey] ?: firstRow)?.requestFocus()
        }
        // Checked on a television with a remote in hand, not assumed: entering Settings with the D-pad
        // already hands the ring to the first control of the panel, so this page does not need a second,
        // later claim on focus — an extra one would steal the ring from the panel tabs during a repaint.
        // What does need the handoff is the row itself: the search entry is now that first control, so
        // the first press after opening Settings is a route to every other setting.
    }

    // ---- control-centre shell --------------------------------------------------------------

    private fun focusedControlKey(): String? =
        controlsByKey.entries.firstOrNull { it.value.isFocused }?.key

    private fun registerControl(key: String, control: View) {
        if (control.id == View.NO_ID) control.id = View.generateViewId()
        controlsByKey[key] = control
    }

    /** A probe name for one plate: short and space-free, so both frame tools group slices by item. */
    private fun probeName(text: String): String =
        text.replace(Regex("[^A-Za-z0-9]+"), "_").trim('_').take(40)

    private fun addGroup(title: String) {
        currentGroup = title
        groupOrder.getOrPut(category) { ArrayList() }.let { if (!it.contains(title)) it.add(title) }
        // The index still learns the group right away — a setting below the fold is searchable from
        // the first frame — but its heading is drawn with the plates that belong under it.
        if (rowBuildBudget == 0) {
            deferredRows.add(probeName("section $title") to { Screens.section(this, app, rows, title) })
            return
        }
        if (rowBuildBudget > 0) rowBuildBudget -= 1
        Screens.section(this, app, rows, title)
    }

    /** The search row, first stop on every panel: name the setting instead of hunting the tab that hides it. */
    private fun paintSearchEntry() {
        val places = filterPlaces(settingPlaces())
        addRow(
            SEARCH_LABEL,
            if (searchQuery.isBlank()) "" else "${places.size} matches",
            "Browse all settings or type a name with your phone",
            chevron = true,
        ) { openSettingSearch() }
    }

    /**
     * The quiet line under the tabs: what this panel holds and who may change it, read from the theme
     * pack's own section blurb so a repack can rewrite the introduction without touching this file.
     * Orientation, not a control — never focusable, never a plate — so the walk below it is unchanged.
     */
    private fun paintSectionIntro() {
        val blurb = categories[category].optString("blurb")
        if (blurb.isBlank()) return
        val intro = Views.text(app, "meta", 16f, app.theme.colorOr("ink2", app.theme.ink2), blurb, maxLines = 2)
        rows.addView(
            intro,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = Screens.listGap(app) },
        )
    }

    /**
     * Catalogue plus whatever this visit has really painted. A panel already visited is known exactly,
     * so its conditional controls (a PIN that exists, a folder row only standalone has) are listed only
     * when they are actually there; an unvisited panel still contributes its catalogue entries, which is
     * how a locked Sources panel remains searchable by "Add-ons".
     */
    private fun settingPlaces(): List<SettingPlace> {
        val byLabel = LinkedHashMap<String, SettingPlace>()
        for (place in settingCatalogue) {
            if (place.category in visitedCategories && !renderedPlaces.containsKey(place.label)) continue
            byLabel[place.label] = place
        }
        for ((label, place) in renderedPlaces) if (label != SEARCH_LABEL) byLabel[label] = place
        return byLabel.values.sortedWith(
            compareBy({ it.category }, { groupRank(it) }, { placeRank(it) }, { it.label }),
        )
    }

    /** Groups in the order the panel paints them, so the sheet reads top to bottom like the page does. */
    private fun groupRank(place: SettingPlace): Int {
        val painted = groupOrder[place.category]?.indexOf(place.group)?.takeIf { it >= 0 }
        if (painted != null) return painted
        return catalogueGroupOrder.getOrDefault(place.category, emptyList()).indexOf(place.group)
    }

    /** Where a setting sits in its own list, so an unvisited panel is still offered in page order. */
    private fun placeRank(place: SettingPlace): Int = catalogueIndexOf[place.label] ?: Int.MAX_VALUE

    private fun filterPlaces(places: List<SettingPlace>): List<SettingPlace> {
        val q = searchQuery.trim().lowercase()
        if (q.isEmpty()) return places
        return places.filter {
            it.label.lowercase().contains(q) ||
                it.group.lowercase().contains(q) ||
                categoryLabels.getOrElse(it.category) { "" }.lowercase().contains(q)
        }
    }

    private fun openSettingSearch() {
        val places = filterPlaces(settingPlaces())
        val matches = places.map { place ->
            place.label to "${place.label} · ${place.group}, ${categoryLabels.getOrElse(place.category) { "" }}" +
                if (place.category != 0 && !isSourcesUnlocked()) " · needs the household PIN" else ""
        }
        // A sheet that can only be narrowed by a phone is half a search on a television, so the keypad is
        // offered as a row of its own; typing on the paired phone works while this sheet stands anywhere.
        val rows = ArrayList<Pair<String, String>>(matches.size + 2)
        rows.add(KEYPAD_SEARCH to "Type with the on-screen keypad")
        if (matches.isEmpty()) rows.add("" to "Nothing matches “$searchQuery” · type more, or press BACK")
        else rows.addAll(matches)
        showPicker(
            if (searchQuery.isBlank()) "Find a setting" else "\"$searchQuery\"",
            rows,
            "",
        ) { label ->
            when (label) {
                KEYPAD_SEARCH -> askSearchFromKeypad()
                "" -> clearSearch()
                else -> jumpToSetting(label)
            }
        }
        // Set after showPicker: it closes any sheet that was already open, and closing clears this.
        searchIsOpen = true
    }

    /** Narrow the search list with the shared keypad, for a household with no phone in hand. */
    private fun askSearchFromKeypad() {
        openKeypad("Find a setting", searchQuery) { typed ->
            searchQuery = typed.filter { it.isLetterOrDigit() || it == ' ' }.take(40)
            openSettingSearch()
        }
    }

    /** Move the page to another panel and hand the ring to the setting that was named. */
    private fun jumpToSetting(label: String) {
        val place = settingPlaces().firstOrNull { it.label == label } ?: return
        val key = "row:$label"
        if (place.category != category) category = place.category
        deferredFocusKey = key
        // A jump is a new panel: open at its top and let focus pull the row into view, rather than
        // keeping the scroll place of the panel the viewer left.
        deferredScrollY = 0
        paint()
        status.text = if (controlsByKey.containsKey(key)) place.label
        else "${place.group} opens after the household PIN — choose \"Open household settings\" first"
    }

    private fun clearSearch() {
        searchQuery = ""
        closePicker()
        paint()
    }

    /** A visible explanation is safer than a dead row: it says why an unavailable control is absent. */
    private fun addAvailabilityNotice(title: String, message: String) {
        val plate = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            // The plate borrows the row rhythm: its insets are the list paddings the rows wear, so its
            // words start under the words of every row above it instead of beside them.
            minimumHeight = app.theme.space("noticeMinHeight", 66f)
            setPadding(
                app.theme.space("listPaddingStart", 20f),
                app.theme.space("listPaddingVertical", 9f),
                app.theme.space("listPaddingEnd", 20f),
                app.theme.space("listPaddingVertical", 9f),
            )
            background = Screens.rowFill(app)
        }
        val marker = View(this).apply {
            background = Views.rounded(app.theme.colorOr("panelValue", app.theme.brand), app.theme.px(3f))
        }
        plate.addView(marker, LinearLayout.LayoutParams(app.theme.px(5f), app.theme.px(32f)).apply {
            rightMargin = app.theme.px(14f)
        })
        val copy = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        copy.addView(Views.text(app, "li", 20f, app.theme.ink, title, bold = true, maxLines = 1))
        copy.addView(
            Views.text(app, "meta", 16f, app.theme.ink2, message, maxLines = 1),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = app.theme.px(2f)
            },
        )
        plate.addView(copy, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        rows.addView(
            plate,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = Screens.listGap(app)
            },
        )
    }

    /**
     * The top of the page is everything a person can safely change on this television: how it looks,
     * what this profile hears, who watches and this TV's own controllers and updates. None of it is a
     * household act, so none of it asks for the Settings PIN.
     */
    private fun paintSafeGroups(p: JSONObject) {
        paintAppearance()
        paintPlayback(p)
        paintPeople()
        paintThisTv()
    }

    /** What this person hears and sees. Per-profile, so a child may keep their own language order. */
    private fun paintPlayback(p: JSONObject) {
        addGroup("Playback")
        addRow("Audio language", languageName(firstOf(p, "audioLanguages")), "Mix this language first") {
            showLanguagePicker("Audio language", "audioLanguages")
        }
        addRow("Subtitles", languageName(firstOf(p, "subtitleLanguages")), "Preferred subtitle language") {
            showLanguagePicker("Subtitles", "subtitleLanguages")
        }
        addRow("Video quality", qualityLabel(p.optString("qualityCap", "auto")), "Highest allowed resolution") {
            showQualityPicker()
        }
        // Web parity: the web settings page carries three source limits for a profile whose stored
        // preferences answer the key. They sit in this group because they are this person's own
        // limits, saved through the same per-profile lane as the language and quality above.
        if (p.has("maxSizeGB") && !p.isNull("maxSizeGB")) {
            val gbNow = p.optInt("maxSizeGB", 0)
            addRow("Largest file", gbLabel(gbNow), "Bigger copies are skipped for this person") {
                showGbPicker(gbNow)
            }
        }
        if (p.has("maxBitrateMbps") && !p.isNull("maxBitrateMbps")) {
            val mbpsNow = p.optInt("maxBitrateMbps", 0)
            addRow("Bitrate ceiling", bitrateLabel(mbpsNow), "Streams over this bitrate are skipped") {
                showBitratePicker(mbpsNow)
            }
        }
        if (p.has("preferAdaptive") && !p.isNull("preferAdaptive")) {
            val adaptiveNow = p.optBoolean("preferAdaptive", false)
            addRow("Prefer adaptive streaming", if (adaptiveNow) "On" else "Off",
                "Let the hub choose adaptive copies when both exist") {
                write(JSONObject().put("preferAdaptive", !adaptiveNow))
            }
        }
        if (profileLiveAllowed) addRow("Live TV channels", "This person's channels", "Channels and order", chevron = true) {
            startActivity(
                Intent(this, LiveChannelsActivity::class.java)
                    .putExtra(LiveChannelsActivity.EXTRA_PROFILE, profileId)
            )
        }
    }

    private fun gbLabel(gigabytes: Int): String =
        if (gigabytes <= 0) "Use quality default" else "$gigabytes GB"

    private fun bitrateLabel(megabitsPerSecond: Int): String =
        if (megabitsPerSecond <= 0) "Use quality default" else "$megabitsPerSecond Mbps"

    /** Size ladder with a stored off-ladder value appended, the same honesty the web row keeps. */
    private fun showGbPicker(current: Int) {
        val values = mutableListOf(0, 2, 4, 6, 8, 12, 16, 24, 40)
        if (current > 0 && current !in values) {
            values.add(current)
            values.sort()
        }
        showPicker("Largest file", values.map { it.toString() to gbLabel(it) }, current.toString()) { value ->
            val n = value.toIntOrNull() ?: return@showPicker
            write(JSONObject().put("maxSizeGB", n))
        }
    }

    private fun showBitratePicker(current: Int) {
        val values = mutableListOf(0, 3, 5, 8, 12, 20, 40)
        if (current > 0 && current !in values) {
            values.add(current)
            values.sort()
        }
        showPicker("Bitrate ceiling", values.map { it.toString() to bitrateLabel(it) }, current.toString()) { value ->
            val n = value.toIntOrNull() ?: return@showPicker
            write(JSONObject().put("maxBitrateMbps", n))
        }
    }

    /** This TV's own hardware and app: controllers, updates and the build it is running. */
    private fun paintThisTv() {
        addGroup("This TV")
        if (BuildConfig.FEATURE_GAMES) {
            addRow("Controllers", controllersSummary(), "Pair and test controllers") {
                startActivity(Intent("com.scenix.tv.action.controllers").setPackage(packageName))
            }
        }
        // Auto-update (core/Updates.kt): the builds live as GitHub Releases on the project repo.
        // The check is the app's; the install is always the person's — the dialog offers, Android
        // confirms, nothing is ever swapped under a viewer mid-frame.
        addRow("Auto update", if (app.prefs.autoUpdate()) "On" else "Off",
            "Check on startup; install always confirms") {
            app.prefs.setAutoUpdate(!app.prefs.autoUpdate())
            paint()
        }
        addRow("Check for updates",
            "v${Updates.currentVersionName(this)} (${Updates.currentVersionCode(this)})",
            "Check published releases") {
            Updates.check(this) { rel, error ->
                if (isFinishing || isDestroyed) return@check
                runOnUiThread {
                    when {
                        rel != null -> Updates.offer(this, rel)
                        error != null -> android.widget.Toast.makeText(
                            this, "Update check failed: $error", android.widget.Toast.LENGTH_LONG,
                        ).show()
                        else -> android.widget.Toast.makeText(
                            this, "This is the newest build", android.widget.Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            }
        }
    }

    /**
     * The guarded shelf: one row until the household PIN (or the act of creating one) opens it. The
     * sources, network and advanced controls are not hidden by a visual trick — they do not exist in
     * the view tree until [isSourcesUnlocked] is true.
     */
    /**
     * The guarded panels: one row until the household PIN (or the act of creating one) opens them.
     * The sources, home, network and advanced controls are not hidden by a visual trick — they do not
     * exist in the view tree until [isSourcesUnlocked] is true. Unlocking once holds for every guarded
     * panel across the whole visit, so splitting the old single page into categories changed nothing
     * about who may change what.
     */
    private fun guarded(build: () -> Unit): Boolean {
        if (!isTrustedAdult()) {
            addAvailabilityNotice(
                "Adult profile required",
                "Switch to an adult profile to manage household settings.",
            )
            return false
        }
        if (!householdSettingsReady || householdRefreshPending) {
            addAvailabilityNotice(
                "Household controls are reconnecting",
                "Waiting for the Hub's current settings snapshot.",
            )
            addRow("Refresh household access", "Try again", "Get a current Hub snapshot", chevron = true) {
                load()
            }
            return false
        }
        if (!isSourcesUnlocked()) {
            val pinSet = lockInfo?.optBoolean("pinSet") == true
            val enabled = lockInfo?.optBoolean("enabled") == true
            val needsSetup = !pinSet && !enabled
            addRow(
                "Open household settings",
                if (needsSetup) "Set a PIN" else "PIN protected",
                "Sources, home shelves, network and advanced controls",
                chevron = true,
            ) { requireSources { paint() } }
            addAvailabilityNotice(
                "One PIN for the household",
                if (needsSetup) "Create a PIN here; it guards these panels from now on."
                else "Enter the household PIN to reveal sources, home shelves, network and advanced controls.",
            )
            return false
        }
        build()
        return true
    }

    /** The horizontal category strip — built once, recoloured on every switch. */
    private fun buildCategoryStrip() {
        val stops = ArrayList<TextView>(categoryLabels.size)
        val cells = ArrayList<FrameLayout>(categoryLabels.size)
        val radius = app.theme.radius("chip", 10f)
        val horizontal = app.theme.space("settingsTabPadding", 22f)
        val vertical = app.theme.space("settingsTabInset", 10f)
        for ((index, label) in categoryLabels.withIndex()) {
            val stop = Views.text(
                app, "li", 19f, app.theme.ink2, label,
                bold = true, gravity = Gravity.CENTER, maxLines = 1,
            ).apply {
                isFocusable = true
                isClickable = true
                id = View.generateViewId()
                nextFocusUpId = backControl.id
                setPadding(horizontal, vertical, horizontal, vertical)
                setOnClickListener { selectCategory(index) }
            }
            // Focus.attach captures the ring host's background at attach time and restores it on
            // blur. With the pill ON the text view, that restore wiped a tab's pill the moment
            // focus walked over it — the faded wordless tab in the household's screenshot. The
            // pill lives on the cell instead; Focus only ever draws its ring as the cell's
            // foreground, so refreshCategoryStrip stays the sole owner of the pill.
            val cell = FrameLayout(this).apply {
                clipChildren = false
                clipToPadding = false
            }
            cell.addView(stop, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ))
            Focus.attach(stop, cell, app, radius, scale = false, elevate = false, control = true)
            stops += stop
            cells += cell
            categoryStrip.addView(
                cell,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply { marginEnd = app.theme.space("chipGap", 10f) },
            )
        }
        categoryStops = stops
        categoryCells = cells
        refreshCategoryStrip()
    }

    /**
     * Move the panel to another category. A tab switch is a new panel: it opens at its top, not at
     * the old scroll place. paint() re-anchors focus on the first row of the new panel, which is
     * where a viewer reading down looks next — from there DOWN walks the rows and LEFT/RIGHT keeps
     * switching tabs, so the strip answers wherever the ring stands.
     */
    private fun selectCategory(index: Int) {
        if (index !in categoryLabels.indices) return
        if (category == index) return
        category = index
        deferredFocusKey = null
        deferredScrollY = 0
        paint()
    }

    private fun refreshCategoryStrip() {
        for ((index, cell) in categoryCells.withIndex()) {
            val active = index == category
            cell.background = Views.rounded(
                if (active) app.theme.brand else app.theme.colorOr("chipBg", app.theme.surface2),
                app.theme.radius("chip", 10f),
            )
            categoryStops[index].apply {
                isSelected = active
                setTextColor(if (active) app.theme.onBrand else app.theme.ink2)
            }
        }
        val active = categoryCells.getOrNull(category) ?: return
        categoryScroll.post {
            if (categoryCells.getOrNull(category) !== active) return@post
            active.requestRectangleOnScreen(android.graphics.Rect(0, 0, active.width, active.height))
        }
    }

    /** What the house shows: shelves, categories, playlists, the library's name. */
    private fun paintHouseholdGroup() {
        if (guarded { paintHomeLibraryRows() }) {
            addAvailabilityNotice(
                "Unlocked for this visit",
                "The guarded panels lock again when Settings closes.",
            )
        }
    }

    /** The add-ons this hub reads — the same panel the owner used to reach at the bottom of the page. */
    private fun paintSourcesGroup() {
        guarded { addSourcesRows() }
    }

    /** What the house shows: shelves, categories, the shared playlist, the library's name. */
    private fun paintHomeLibraryRows() {
        addGroup("Home & library")
        val shelfRows = rowList
        if (shelfRows != null && shelfRows.length() > 0) {
            val hidden = effectiveHidden()
            val visible = rowIds().filter { isTrustedAdult() || rowScope(it) != "adult" }
            addRow("Home shelves", "${visible.count { it !in hidden }} of ${visible.size} shown",
                "Show, hide or reorder shelves", chevron = true) { showHomeRows() }
        }
        addRow("Categories", "", "Genre shelves drawn on Home", chevron = true) {
            startActivity(Intent(this, CategoriesActivity::class.java))
        }
        addRow("Library and search", "", "Hub name and search limits", chevron = true) {
            startActivity(Intent(this, SystemActivity::class.java))
        }
        addRow("Live TV playlist", "", "The M3U every profile tunes", chevron = true) {
            startActivity(Intent(this, LiveSettingsActivity::class.java))
        }
    }

    /**
     * The people who watch. Switching person is safe for anyone; adding or limiting a person is a
     * household act and keeps its PIN even though the group itself is always visible.
     */
    private fun paintPeople() {
        addGroup("Profiles & kids")
        val locked = lockInfo?.optBoolean("enabled") == true
        addRow("People", if (locked) "PIN protected" else "Adults and children",
            "Add, rename or change who is watching", chevron = true) {
            requireAdmin { startActivity(Intent(this, ManageProfilesActivity::class.java)) }
        }
        addRow("Switch person", profileName, "Change the active profile", chevron = true) {
            startActivity(Intent(this, ProfilesActivity::class.java))
        }
        if (!isTrustedAdult()) {
            addAvailabilityNotice(
                "Household people are protected",
                "An adult profile is needed to add or limit anyone.",
            )
        }
    }

    private fun paintAppearance() {
        addGroup("Appearance")
        addRow("Theme", themeName(),
            "Choose how this profile looks on your screens", chevron = true) {
            pickTheme()
        }
        val installedPacks = Theme.catalog(this, assets).count { it.installed }
        addRow("Extra themes",
            if (installedPacks == 0) "None installed" else "$installedPacks installed",
            "Themes installed on this TV", chevron = true) {
            showPackThemes()
        }
        // One multiplier governs the complete native rhythm: type, tiles, gaps and hero all grow
        // together. A person can make the interface readable without changing anyone else's theme.
        val zoomSteps = listOf(1f, 1.15f, 1.3f, 1.5f)
        val zoomNames = listOf("100%", "115%", "130%", "150%")
        val z = app.prefs.uiZoom(profileId)
        val zoomNow = zoomSteps.indices.minByOrNull { kotlin.math.abs(zoomSteps[it] - z) } ?: 0
        addRow("Interface size", zoomNames[zoomNow],
            "Scale text, tiles and controls for this profile", chevron = true) {
            showPicker("Interface size",
                zoomSteps.mapIndexed { i, v -> v.toString() to zoomNames[i] },
                z.toString()) { picked ->
                val value = picked.toDoubleOrNull() ?: return@showPicker
                saveAppearance(JSONObject().put("textScale", value))
            }
        }
    }

    /** Where this library comes from and where its files live. Guarded with the rest of the shelf. */
    private fun paintNetworkRows() {
        addGroup("Network & hub")
        addRow("Hub connection", backendSummary(),
            "Change Hub or use standalone", chevron = true) {
            startActivity(Intent(this, MainActivity::class.java).putExtra("setup", true))
        }
        if (app.prefs.backendChoice() != Prefs.BACKEND_STANDALONE) {
            addRow("Update Hub", "", "Ask this hub for its build and update it") {
                status.text = "Checking Hub…"
                val base = HubEndpoint.base(this)
                val token = app.prefs.hubToken()
                Thread {
                    val message = hubBuildReport(base, token)
                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) status.text = message
                    }
                }.start()
            }
        }

        // Only standalone has files on this machine. Against a Hub, a folder row would imply a
        // library this TV cannot actually read, so it remains absent instead of looking broken.
        if (app.prefs.backendChoice() == Prefs.BACKEND_STANDALONE) {
            val local = com.scenix.tv.core.LocalHub.get(this).localStatus()
            val files = local.optInt("files", 0)
            val folder = local.optString("name", "").ifBlank { "no folder chosen" }
            val value = when {
                !local.optBoolean("granted", false) -> "Choose a folder"
                files > 0 -> "$files files · $folder"
                else -> folder
            }
            addRow("Local files", value, "Files stored on this TV") { pickLocalFolder() }
        }
    }

    /**
     * The one sentence this screen shows after asking the Hub about its own build, in the Hub's words
     * (core/HubUpdate.kt over the `hub-update/2` contract). The old version derived "The Hub is already
     * current" from `behind == 0`, which the Hub also answers for a detached checkout, a dirty tree, a
     * branch with no upstream and an origin it could not reach — four situations where "current" is a
     * guess and the viewer then waits for a restart that never comes. Nothing here is invented: if the
     * Hub cannot place itself at its upstream's tip it says so and no update is attempted, and the
     * restart promise follows `restarts`, because a Hub supervised by systemd or launchd is restarted
     * by its supervisor, not by this process. `dataLoss` is appended when the pull costs cached data,
     * since that is the viewer's downloads being spent.
     */
    private fun hubBuildReport(base: String, token: String): String {
        if (base.isBlank()) return "This TV has no Hub to ask"
        val state = HubUpdate.status(base, token) ?: return "This Hub does not support managed updates"
        if (!state.canUpdate) return HubUpdate.rowText(state)
        val update = HubUpdate.updateNow(base, token)
            ?: return "The Hub did not answer the update request"
        if (update.optBoolean("updated") != true) {
            return "The Hub declined: ${update.optString("reason").ifBlank { "no answer" }}"
        }
        val restarts = if (update.has("restarts")) update.optBoolean("restarts") else state.restarts
        val loss = update.optJSONArray("dataLoss")?.let { arr ->
            (0 until arr.length()).joinToString(", ") { arr.getString(it) }
        }.orEmpty()
        return buildString {
            append(
                if (restarts) "The Hub updated and will restart shortly"
                else "The Hub updated in place; its supervisor owns the restart",
            )
            if (loss.isNotBlank()) append(" · it removed cached data: $loss")
        }
    }

    /**
     * The guarded shelf opens once per visit. If no PIN exists yet, the first entry creates one;
     * afterwards the shared unlock asks for it once. The revealed rows keep the destinations the old
     * Sources page had — Source packs, Add-ons, Debrid — so nothing else moves.
     */
    private fun isSourcesUnlocked(): Boolean {
        if (!householdSettingsReady || householdRefreshPending) return false
        if (!adminUnlocked) return false
        val sessionStillValid = app.prefs.adminSessionFor(HubEndpoint.base(this)).isNotBlank()
        if (adminUnlockUsesSession && !sessionStillValid) return false
        val pinSet = lockInfo?.optBoolean("pinSet") == true
        val enabled = lockInfo?.optBoolean("enabled") == true
        return pinSet || enabled
    }

    private fun requireSources(onUnlocked: () -> Unit) {
        if (householdRefreshPending) {
            status.text = "Refreshing household access…"
            return
        }
        if (!householdSettingsReady) {
            status.text = "Household controls are unavailable — try again"
            return
        }
        if (isSourcesUnlocked()) {
            onUnlocked()
            return
        }
        val pinSet = lockInfo?.optBoolean("pinSet") == true
        val enabled = lockInfo?.optBoolean("enabled") == true
        if (!pinSet && !enabled) {
            showPinPad("Create a PIN for Sources", "Choose 4 to 8 digits", gate = false) { entered ->
                if (entered.length !in 4..8) { pinError("Use 4 to 8 digits"); return@showPinPad }
                api.saveSettingsLock(true, entered, null) { root, error ->
                    if (isFinishing || isDestroyed) return@saveSettingsLock
                    if (error != null) { pinError(error); return@saveSettingsLock }
                    lockInfo = root?.optJSONObject("lock") ?: JSONObject().put("enabled", true)
                    rememberAdminProof(true)
                    closePinPad()
                    onUnlocked()
                }
            }
            return
        }
        showPinPad("PIN required for Sources", "Enter the household PIN", gate = false) { entered ->
            api.unlockSettings(entered) { ok, error ->
                if (isFinishing || isDestroyed) return@unlockSettings
                if (ok) {
                    rememberAdminProof(true)
                    closePinPad()
                    onUnlocked()
                } else {
                    pinError(error ?: "That PIN is not right")
                }
            }
        }
    }

    private fun addSourcesRows() {
        addGroup("Sources & add-ons")
        addRow("Source packs", "", "Packs that fill preferred audio and art gaps", chevron = true) {
            startActivity(Intent(this, SourcePacksActivity::class.java))
        }
        addRow("Add-ons", "", "Review and turn the sources this TV reads on or off", chevron = true) {
            startActivity(
                Intent(this, AddonsActivity::class.java)
                    .putExtra(AddonsActivity.EXTRA_PROFILE, profileId)
                    // The PIN was just proved here; carry that so the directory does not ask twice.
                    .putExtra(AddonsActivity.EXTRA_SETTINGS_PROVED, true)
            )
        }
        addRow("Debrid", "", "Provider, token and switch for cached copies", chevron = true) {
            startActivity(Intent(this, DebridActivity::class.java))
        }
        // The household's own photo library is a source too, and until now the television had no way
        // to point at one: every Immich setting existed except the two a person has to type by hand.
        addRow("Immich photos", immichState(), "Your own photo library; address and key typed here",
            chevron = true) {
            showImmichMenu()
        }
    }

    /** The lock itself, and the one number it keeps. */
    private fun paintAdvancedRows() {
        val adminOn = lockInfo?.optBoolean("enabled") == true
        addGroup("Advanced")
        addRow("Settings lock", if (adminOn) "On" else "Off",
            "One PIN for the guarded shelf") {
            changeLock()
        }
        if (adminOn) {
            addRow("Change PIN", "", "The current PIN is needed", chevron = true) {
                changePin()
            }
        }
        // Web parity: the web settings page carries the adult-shelf switch under its advanced section
        // for every profile whose stored preferences answer the key. The hub forces a kid profile off,
        // so the row is hidden there exactly as the people screen hides the late-night shelf.
        val stored = prefs
        if (profileKind != "kids" && stored != null && stored.has("xxxEnabled") && !stored.isNull("xxxEnabled")) {
            val on = stored.optBoolean("xxxEnabled")
            addRow("Adult titles", if (on) "On" else "Off",
                "Titles marked for adults join this person's shelves") {
                writeAdultTitles(!on, null)
            }
        }
        // The design-system catalogue is not a household control, so it is not on this page any more,
        // not even in debug builds: a viewer comparing "Theme" with "Component studio" has been handed
        // the workshop and asked to choose a curtain colour. The activity stays declared in the debug
        // and qa manifests (app/src/debug/AndroidManifest.xml, app/src/qa/AndroidManifest.xml) and the
        // capture gates launch it by explicit intent, so parity work loses nothing — scripts such as
        // check-studio-capture-safety.mjs drive `am start … .StudioActivity`, never this row.
        addAvailabilityNotice(
            if (adminOn) "The household lock is on" else "The household lock is off",
            if (adminOn) "Guarded areas ask for the PIN once per visit."
            else "Set a PIN here so a child cannot change what the house can watch.",
        )
    }

    private fun themeName(): String {
        val current = app.prefs.theme(profileId)
        val picked = Theme.catalog(this, assets).firstOrNull { it.id == current }
        return when {
            picked == null -> current
            picked.pack.isBlank() -> picked.name
            else -> picked.name + " · " + picked.pack
        }
    }

    private fun backendSummary(): String {
        val backend = app.prefs.backendChoice()
        val hubUrl = app.prefs.hubUrl(getString(R.string.hub_url))
        val hubName = app.prefs.discoveredHubs().firstOrNull { it.url == hubUrl }?.name.orEmpty()
        return when {
            backend == Prefs.BACKEND_STANDALONE -> "Standalone"
            hubName.isNotBlank() -> "Hub · $hubName"
            else -> "Hub · $hubUrl"
        }
    }

    /** What the Controllers row says about the TV right now — honest, not "Connected?" guessing. */
    private fun controllersSummary(): String {
        val gamepad = android.view.InputDevice.SOURCE_GAMEPAD
        val pads = try {
            val im = getSystemService(android.content.Context.INPUT_SERVICE) as android.hardware.input.InputManager
            android.view.InputDevice.getDeviceIds().toList().mapNotNull { id ->
                try { im.getInputDevice(id) } catch (t: Throwable) { null }
            }.filter { d -> (d.sources and gamepad) == gamepad && !d.name.contains("virtual", true) }
        } catch (t: Throwable) { emptyList() }
        return when (pads.size) {
            0 -> "None connected"
            1 -> "1 connected · " + pads[0].name.take(24)
            else -> pads.size.toString() + " connected"
        }
    }

    /**
     * The system folder picker. A tree URI is the only portable way for this app to read a folder on a
     * modern Android TV: it needs no broad storage permission, and the grant survives a reboot once it
     * is persisted. The URI is stored in this backend's settings, so the same pick works after the
     * process is gone.
     */
    private fun pickLocalFolder() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        try {
            startActivityForResult(intent, REQ_LOCAL_TREE)
        } catch (t: Throwable) {
            // Many Android TV images ship without DocumentsUI. The platform's own media index is then
            // the only folder this app can read, and one runtime permission is enough to use it.
            status.text = "No folder picker on this TV"
            pickLocalFromStore()
        }
    }

    private fun pickLocalFromStore() {
        val hub = com.scenix.tv.core.LocalHub.get(this)
        if (!hub.localPermission()) {
            requestPermissions(hub.localPermissionNames(), REQ_LOCAL_PERMISSION)
            return
        }
        saveLocalTree(com.scenix.tv.core.LocalLibrary.MEDIASTORE, "This TV's videos")
    }

    private fun saveLocalTree(tree: String, label: String) {
        status.text = "Indexing…"
        api.saveSettings(
            JSONObject().put("settings", JSONObject().put("local",
                JSONObject().put("tree", tree).put("name", label))),
        ) { _, error ->
            if (isFinishing || isDestroyed) return@saveSettings
            if (error != null) {
                status.text = error
                return@saveSettings
            }
            status.text = "Library saved"
            paint()
            // The index is built behind the save; repaint once so the row can say how many files it
            // found instead of leaving "This TV's videos" forever.
            rows.postDelayed({ if (!isFinishing && !isDestroyed) paint() }, 1800)
        }
    }

    @Deprecated("Activity result API")
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_LOCAL_PERMISSION) return
        if (grantResults.isNotEmpty() && grantResults[0] == android.content.pm.PackageManager.PERMISSION_GRANTED) {
            saveLocalTree(com.scenix.tv.core.LocalLibrary.MEDIASTORE, "This TV's videos")
        } else {
            status.text = "Without this permission this TV cannot read its own media"
        }
    }

    @Deprecated("Activity result API")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (resultCode != RESULT_OK) return
        if (requestCode != REQ_LOCAL_TREE) return
        val uri = data?.data ?: return
        try {
            contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (t: Throwable) {
            status.text = "The folder grant could not be kept"
            return
        }
        val label = uri.lastPathSegment?.substringAfterLast(':')?.ifBlank { null } ?: "Local files"
        saveLocalTree(uri.toString(), label)
    }

    private fun addRow(
        label: String,
        value: String,
        note: String,
        chevron: Boolean = false,
        action: () -> Unit,
    ) {
        if (rowBuildBudget == 0) {
            deferredRows.add(probeName(label) to { addRow(label, value, note, chevron, action) })
            if (label != SEARCH_LABEL) paintingPlaces[label] = SettingPlace(label, category, currentGroup)
            return
        }
        if (rowBuildBudget > 0) rowBuildBudget -= 1
        val row = Screens.row(this, app, label, value, note, chevron, action)
        if (row.id == View.NO_ID) row.id = View.generateViewId()
        // Group labels and availability explanations are never remote stops. Link only real
        // controls so DOWN walks every setting and does not jump into the fixed top chrome.
        var previous: View? = null
        for (index in rows.childCount - 1 downTo 0) {
            val candidate = rows.getChildAt(index)
            if (candidate.isFocusable) {
                previous = candidate
                break
            }
        }
        previous?.let {
            it.nextFocusDownId = row.id
            row.nextFocusUpId = it.id
        }
        row.nextFocusDownId = row.id
        rows.addView(
            row,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = Screens.listGap(app)
            },
        )
        if (firstRow == null) firstRow = row
        registerControl("row:$label", row)
        // Whatever is on screen is on screen: the index learns the real shape of this household,
        // including controls this build or this backend does not offer at all.
        if (label != SEARCH_LABEL) paintingPlaces[label] = SettingPlace(label, category, currentGroup)
    }

    // ---- Home rows -------------------------------------------------------------------------

    private fun rowIds(): List<String> {
        val list = rowList ?: return emptyList()
        val out = ArrayList<String>()
        for (i in 0 until list.length()) {
            val id = list.optJSONObject(i)?.optString("id").orEmpty()
            if (id.isNotBlank()) out.add(id)
        }
        return out
    }

    private fun rowScope(id: String): String {
        val list = rowList ?: return "all"
        for (i in 0 until list.length()) {
            val o = list.optJSONObject(i) ?: continue
            if (o.optString("id") == id) return o.optString("scope", "all")
        }
        return "all"
    }

    private fun rowTitle(id: String): String {
        val list = rowList ?: return id
        for (i in 0 until list.length()) {
            val o = list.optJSONObject(i) ?: continue
            if (o.optString("id") == id) return o.optString("title", id).ifBlank { id }
        }
        return id
    }

    private fun rowOrder(): MutableList<String> {
        val ids = rowIds()
        val named = ArrayList<String>()
        rowsCfg?.optJSONArray("order")?.let { arr ->
            for (i in 0 until arr.length()) {
                val v = arr.optString(i, "")
                if (v in ids && v !in named) named.add(v)
            }
        }
        for (id in ids) if (id !in named) named.add(id)
        return named
    }

    private fun localHidden(): MutableList<String> {
        val out = ArrayList<String>()
        rowsCfg?.optJSONArray("hidden")?.let { arr ->
            for (i in 0 until arr.length()) {
                val v = arr.optString(i, "")
                if (v.isNotBlank() && v !in out) out.add(v)
            }
        }
        return out
    }

    private fun globalHidden(): Set<String> {
        val out = HashSet<String>()
        globalRows?.optJSONArray("hidden")?.let { arr ->
            for (i in 0 until arr.length()) {
                val v = arr.optString(i, "")
                if (v.isNotBlank()) out.add(v)
            }
        }
        return out
    }

    private fun effectiveHidden(): Set<String> = globalHidden() + localHidden()

    private fun showHomeRows() {
        val order = rowOrder()
        if (order.isEmpty()) {
            status.text = "The hub listed no Home rows"
            return
        }
        val hidden = effectiveHidden()
        val options = ArrayList<Pair<String, String>>()
        for (id in order) {
            if (!isTrustedAdult() && rowScope(id) == "adult") continue
            options.add(id to rowTitle(id) + if (id in hidden) "  ·  Hidden" else "  ·  On Home")
        }
        showPicker("Home shelves", options, "") { id -> showRowActions(id) }
    }

    private fun showRowActions(id: String) {
        val order = rowOrder()
        val at = order.indexOf(id)
        if (at < 0) return
        val title = rowTitle(id)
        val hidden = id in localHidden()
        val householdHidden = id in globalHidden()
        val options = ArrayList<Pair<String, String>>()
        if (!householdHidden) {
            options.add("toggle" to (if (hidden) "Show \"$title\" on Home" else "Hide \"$title\" from Home"))
        }
        if (at > 0) options.add("earlier" to "Move \"$title\" earlier")
        if (at < order.size - 1) options.add("later" to "Move \"$title\" later")
        options.add("back" to "Back to rows")
        showPicker(title, options, "") { action ->
            when (action) {
                "back" -> showHomeRows()
                "toggle" -> {
                    val nextHidden = localHidden()
                    if (hidden) nextHidden.remove(id) else if (id !in nextHidden) nextHidden.add(id)
                    writeRows(nextHidden, order)
                }
                "earlier", "later" -> {
                    val next = order.toMutableList()
                    next.removeAt(at)
                    next.add(if (action == "earlier") at - 1 else at + 1, id)
                    writeRows(localHidden(), next)
                }
            }
        }
    }

    private fun writeRows(hidden: List<String>, order: List<String>) {
        closePicker()
        status.text = "Saving…"
        val cfg = JSONObject()
            .put("hidden", JSONArray(hidden))
            .put("order", JSONArray(order))
        api.savePrefs(profileId, JSONObject().put("rows", cfg)) { saved, error ->
            if (isFinishing || isDestroyed) return@savePrefs
            if (error != null) {
                status.text = error
                return@savePrefs
            }
            if (saved != null) {
                prefs = saved
                rowsCfg = saved.optJSONObject("rows") ?: JSONObject()
            }
            status.text = "Saved"
            paint()
            showHomeRows()
            rows.postDelayed({ status.text = "" }, 2500)
        }
    }

    private fun firstOf(p: JSONObject, key: String): String {
        val a = p.optJSONArray(key) ?: return ""
        for (i in 0 until a.length()) {
            val v = a.optString(i, "")
            if (v.isNotBlank() && v != "null") return v
        }
        return ""
    }

    private fun languageName(code: String): String =
        if (code.isBlank()) "Not set" else LANGUAGES.firstOrNull { it.first == code }?.second ?: code.uppercase()

    private fun qualityLabel(v: String): String = if (v.isBlank() || v.equals("auto", true)) "Auto"
        else "Up to ${if (v.equals("4k", true)) "4K" else v}"

    private fun showLanguagePicker(title: String, key: String) {
        val current = firstOf(prefs ?: return, key)
        val options = ArrayList<Pair<String, String>>()
        options.add("" to "Not set")
        for (l in LANGUAGES) options.add(l.first to l.second)
        if (current.isNotBlank() && options.none { it.first == current }) options.add(0, current to current.uppercase())
        showPicker(title, options, current) { code ->
            val old = prefs?.optJSONArray(key)
            val list = JSONArray()
            // "Not set" is a choice of NO language, so it is stored as an empty list -- not as a list
            // whose first entry is the empty string. A blank is not a language code, and writing one
            // made every reader carry a special case: the hub received `["", "hin", "eng"]` and had to
            // know that the first entry meant "nothing". The row still reads "Not set" either way
            // (firstOf skips blanks), which is exactly why the mistake stayed invisible -- so the
            // writer keeps the data honest and the reader does not have to apologise for it.
            if (code.isNotBlank()) list.put(code)
            if (old != null) {
                for (i in 0 until old.length()) {
                    val v = old.optString(i, "")
                    if (v.isNotBlank() && v != code) list.put(v)
                }
            }
            write(JSONObject().put(key, list))
        }
    }

    private fun showQualityPicker() {
        val p = prefs ?: return
        val levels = p.optJSONArray("qualityLevels")
        val options = ArrayList<Pair<String, String>>()
        if (levels != null) {
            for (i in 0 until levels.length()) {
                val v = levels.optString(i, "")
                if (v.isNotBlank()) options.add(v to qualityLabel(v))
            }
        }
        if (options.isEmpty()) {
            for (v in listOf("auto", "4k", "1080p", "720p", "480p")) options.add(v to qualityLabel(v))
        }
        showPicker("Video quality", options, p.optString("qualityCap", "auto")) { v ->
            write(JSONObject().put("qualityCap", v))
        }
    }

    private fun showPicker(title: String, options: List<Pair<String, String>>, current: String, onPick: (String) -> Unit) {
        if (picker == null) pickerReturn = currentFocus
        // A typed search calls this once per keystroke, and most keystrokes do not change WHICH settings are
        // offered: "sub", "subt" and "subti" all filter to the one setting "Subtitles". Rebuilding every option
        // priced at about 8.7 ms per option on the launch panel (`settings.picker 207.7 ms` across 24 options),
        // so a nine-character word paid nine full teardowns to narrow a list down to its single answer. Same
        // options and same selection: move the title, keep the rows.
        if (picker != null && !PerfProbe.ablate("pickerReuse") &&
            options.map { it.first } == pickerSpecs.map { it.first } && current == pickerCurrent
        ) {
            if (title != pickerTitle) {
                pickerTitle = title
                pickerTitleView?.text = title
            }
            return
        }
        closePicker()
        pickerReturn = currentFocus ?: pickerReturn
        val layer = FrameLayout(this).apply {
            setBackgroundColor(Screens.dimColor(app))
            isClickable = true
        }
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(app.theme.px(28f), app.theme.px(22f), app.theme.px(28f), app.theme.px(22f))
            background = Screens.modalFill(app)
            elevation = app.theme.px(16f).toFloat()
        }
        val titleView = Views.text(app, "li", 26f, app.theme.ink, title, bold = true)
        pickerTitleView = titleView
        panel.addView(titleView,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = app.theme.px(12f)
            })
        val list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        pickerListHost = list
        // The language list is longer than any panel; a scrolling list keeps every option reachable
        // while the rows inside still take the D-pad ring and the scroll view itself never does. The height
        // is sized from the option count rather than from the rows built so far, so options that arrive
        // behind this frame cannot resize the sheet under the viewer.
        val listHeight = options.size * app.theme.px(64f)
        if (listHeight > app.theme.px(560f)) {
            val scroll = ScrollView(this).apply {
                isVerticalScrollBarEnabled = false
                isFocusable = false
                isFocusableInTouchMode = false
            }
            scroll.addView(list)
            panel.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(560f)))
        } else {
            panel.addView(list)
        }
        val width = app.theme.px(620f)
        val height = (listHeight.coerceAtMost(app.theme.px(560f)) + app.theme.px(110f))
            .coerceAtMost(app.theme.px(700f))
        layer.addView(panel, FrameLayout.LayoutParams(width, height).apply { gravity = Gravity.CENTER })
        root.addView(layer, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))
        picker = layer
        pickerSpecs = options
        pickerOnPick = onPick
        pickerCurrent = current
        pickerTitle = title
        val generation = ++pickerGeneration
        // A sheet shows about eight options at a time, so one screenful is built in front of this frame and
        // the rest arrive in small passes behind it. The ring can still reach an option that is not a view
        // yet, because movePicker builds it before asking for focus: deferring must never strand a setting
        // below the fold, which is the property that makes this safe to change at all.
        val visible = app.theme.px(560f) / maxOf(1, app.theme.px(64f)) + 1
        // `pickerTail` restores the old shape — every option built before this frame ends — so the split can
        // be priced on the launch device without editing source. Both knobs are read from `debug.scenix.abl`.
        val eager = if (PerfProbe.ablate("pickerTail")) options.size else minOf(visible, options.size)
        PerfProbe.span("settings.picker \"$title\" options=${options.size} built=$eager", 4.0) {
            ensurePickerRows(eager - 1)
        }
        if (!PerfProbe.ablate("pickerTail")) schedulePickerTail(generation)
        val at = options.indexOfFirst { it.first == current }.coerceAtLeast(0)
        ensurePickerRows(at)
        val target = pickerRows.getOrNull(at) ?: pickerRows.firstOrNull()
        target?.post { target.requestFocus() }
    }

    /** Build every option row that does not exist yet, in order, up to index [upto]. */
    private fun ensurePickerRows(upto: Int) {
        val host = pickerListHost ?: return
        val callback = pickerOnPick
        while (pickerRows.size <= upto && pickerRows.size <= pickerSpecs.lastIndex) {
            val index = pickerRows.size
            val (value, label) = pickerSpecs[index]
            val selected = value == pickerCurrent
            // The callback is captured, not read from the field at press time: picking an option closes the
            // sheet first, and closing clears the field.
            val row = Screens.pickerRow(this, app, label, selected) {
                closePicker()
                callback?.invoke(value)
            }
            host.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(60f)).apply {
                topMargin = app.theme.px(4f)
            })
            pickerRows.add(row)
        }
    }

    /** The options below the sheet's fold arrive a few at a time, each pass behind its own frame. */
    private fun schedulePickerTail(generation: Int) {
        val host = pickerListHost ?: return
        if (pickerRows.size > pickerSpecs.lastIndex) return
        host.post {
            // A sheet replaced while this was queued belongs to a screen the viewer has left.
            if (generation != pickerGeneration) return@post
            PerfProbe.span("settings.picker.tail options=${pickerSpecs.size}", 4.0) {
                ensurePickerRows(pickerRows.size + PICKER_TAIL - 1)
            }
            schedulePickerTail(generation)
        }
    }

    private fun closePicker() {
        picker?.let { root.removeView(it) }
        val wasOpen = picker != null
        picker = null
        searchIsOpen = false
        // Any row build still queued belongs to a sheet that no longer exists.
        ++pickerGeneration
        pickerSpecs = emptyList()
        pickerOnPick = null
        pickerCurrent = ""
        pickerTitle = ""
        pickerTitleView = null
        pickerListHost = null
        if (wasOpen) {
            pickerReturn?.takeIf { it.isAttachedToWindow }?.requestFocus()
            pickerReturn = null
        }
        pickerRows.clear()
    }

    /** Move the ring one option up/down in the open picker, wrapping at the ends. */
    private fun movePicker(delta: Int): Boolean {
        if (pickerSpecs.isEmpty()) return false
        val at = pickerRows.indexOfFirst { it.isFocused }
        val next = if (at < 0) 0 else (at + delta).coerceIn(0, pickerSpecs.lastIndex)
        if (next == at) return true
        // The option the ring is moving to may not be a view yet; build it first so the walk never stops
        // short of a setting the viewer can see is missing. Named, because a press that builds a row costs
        // more than a press that does not, and that gap is the price of deferring in the first place.
        PerfProbe.span("settings.picker.row index=$next of ${pickerSpecs.size}", 4.0) { ensurePickerRows(next) }
        pickerRows.getOrNull(next)?.requestFocus()
        return true
    }

    private fun write(patch: JSONObject) {
        status.text = "Saving…"
        api.savePrefs(profileId, patch) { p, error ->
            if (isFinishing || isDestroyed) return@savePrefs
            if (p == null) {
                status.text = error ?: "The hub did not save that"
                return@savePrefs
            }
            prefs = p
            status.text = "Saved"
            paint()
            rows.postDelayed({ status.text = "" }, 2500)
        }
    }

    /**
     * Turn the adult shelf for this profile. Turning it on is an adult act on the hub: when the
     * household has adult PINs, a wrong or missing number comes back as a refusal, and the same call
     * carries `pinCurrent` the second time round — the same lane the people screen drives.
     */
    private fun writeAdultTitles(want: Boolean, pin: String?) {
        status.text = "Saving…"
        val patch = JSONObject().put("xxxEnabled", want)
        if (!pin.isNullOrBlank()) patch.put("pinCurrent", pin)
        api.savePrefs(profileId, patch) { saved, error ->
            if (isFinishing || isDestroyed) return@savePrefs
            when {
                saved != null -> {
                    prefs = saved
                    status.text = if (want) "Adult titles are on for this profile" else "Adult titles are off"
                    paint()
                    rows.postDelayed({ status.text = "" }, 2500)
                }
                error != null && pin.isNullOrBlank() && error.contains("adult PIN", true) ->
                    showPinPad("An adult PIN is needed",
                        "Turning adult titles on proves an adult owns this profile", gate = false) { entered ->
                        writeAdultTitles(want, entered)
                    }
                else -> status.text = error ?: "The hub would not take that change"
            }
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (pinLayer != null) {
            if (event.action == KeyEvent.ACTION_DOWN) {
                when (event.keyCode) {
                    KeyEvent.KEYCODE_BACK -> {
                        if (pinIsGate) finish() else closePinPad()
                        return true
                    }
                    KeyEvent.KEYCODE_DEL -> { backspacePin(); return true }
                    // A held ENTER autorepeats every ~60 ms; each repeat would be another PIN
                    // attempt against the hub's rate limiter, locking the owner out of their own
                    // settings. Only the first press submits.
                    KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                        if (event.repeatCount == 0) submitPin()
                        return true
                    }
                    in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> {
                        addPinDigit(event.keyCode - KeyEvent.KEYCODE_0)
                        return true
                    }
                }
            }
            return super.dispatchKeyEvent(event)
        }
        // The shared keypad owns every key while it stands over this screen: its grid moves sideways,
        // its buttons answer ENTER as well as OK, and BACK belongs to the sheet rather than to the
        // picker or panel that opened it. Without this, a keypad opened from a picker spends UP/DOWN on
        // the picker's list behind it and cannot be left at all.
        if (keypadOpen && event.action == KeyEvent.ACTION_DOWN) {
            if (event.keyCode == KeyEvent.KEYCODE_BACK) {
                dismissKeypadSheet()
                return true
            }
            return super.dispatchKeyEvent(event)
        }
        // This screen's own field sheet. BACK closes it, ENTER commits what a hardware keyboard typed
        // into it, and a sideways key moves between its buttons instead of swapping the panel out from
        // under the person still typing.
        if (sheetLayer != null && event.action == KeyEvent.ACTION_DOWN) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_BACK -> {
                    closeFieldSheet()
                    return true
                }
                KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    if (event.repeatCount == 0) commitFromSheet()
                    return true
                }
                KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT ->
                    return super.dispatchKeyEvent(event)
            }
        }
        if (picker != null && event.action == KeyEvent.ACTION_DOWN) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_BACK -> {
                    closePicker()
                    // The row that opened the picker is the last focused view; Android restores it.
                    return true
                }
                KeyEvent.KEYCODE_DPAD_UP -> return movePicker(-1)
                KeyEvent.KEYCODE_DPAD_DOWN -> return movePicker(1)
                // A picker is a one-column modal.  Consuming horizontal input prevents Android's
                // focus search from escaping through the overlay to a Settings row behind it.
                KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> return true
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    // Same held-key guard as the PIN pad: a toggle row stays focused after its first
                    // click, and every repeat would flip it again.
                    if (event.repeatCount > 0) return true
                    val focused = pickerRows.firstOrNull { it.isFocused }
                    if (focused != null) {
                        focused.performClick()
                        return true
                    }
                }
            }
        }
        // LEFT/RIGHT anywhere in the panel switch category tabs — the strip is the section nav,
        // and rows answering sideways too is what the home pills already teach. Modals own their
        // horizontal keys above; here every row spans the column, so a sideways key would
        // otherwise just die against the edge. At the strip's ends the key is simply swallowed.
        if (picker == null && !keypadOpen && event.action == KeyEvent.ACTION_DOWN) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_LEFT -> { selectCategory(category - 1); return true }
                KeyEvent.KEYCODE_DPAD_RIGHT -> { selectCategory(category + 1); return true }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    // ---- settings lock -----------------------------------------------------------------------

    /**
     * The admin areas share one PIN, separate from any profile's PIN. It is asked only when a protected
     * area is opened, not when Settings itself is opened: changing this profile's audio language is not
     * a household act. Once proved in this visit, the other admin rows open without asking again.
     */
    private fun requireAdmin(block: () -> Unit) {
        // A return from a child screen keeps its previous composition visible while the Hub
        // refreshes. Do not let that preserved UI become a stale authority: the next protected
        // action waits for the fresh profile and household snapshot.
        if (householdRefreshPending) {
            status.text = "Refreshing household access…"
            return
        }
        if (!householdSettingsReady) {
            status.text = "Household controls are unavailable — try again"
            return
        }
        val sessionStillValid = app.prefs.adminSessionFor(HubEndpoint.base(this)).isNotBlank()
        if (lockInfo?.optBoolean("enabled") != true ||
            (adminUnlocked && (!adminUnlockUsesSession || sessionStillValid))
        ) {
            block()
            return
        }
        showPinPad("Admin PIN required", "Enter the household settings PIN", gate = false) { entered ->
            api.unlockSettings(entered) { ok, error ->
                if (isFinishing || isDestroyed) return@unlockSettings
                if (ok) {
                    rememberAdminProof(true)
                    closePinPad()
                    block()
                } else {
                    pinError(error ?: "That PIN is not right")
                }
            }
        }
    }

    /** Keep visit-local access in step with the Hub capability minted by an unlock or lock change. */
    private fun rememberAdminProof(unlocked: Boolean) {
        adminUnlocked = unlocked
        adminUnlockUsesSession = unlocked &&
            app.prefs.adminSessionFor(HubEndpoint.base(this)).isNotBlank()
    }

    private fun changePin() {
        showPinPad("Change the settings PIN", "Enter the current PIN", gate = false) { current ->
            api.unlockSettings(current) { ok, _ ->
                if (isFinishing || isDestroyed) return@unlockSettings
                if (!ok) { pinError("That PIN is not right"); return@unlockSettings }
                showPinPad("Change the settings PIN", "Choose 4 to 8 digits", gate = false) freshPin@{ fresh ->
                    if (fresh.length !in 4..8) { pinError("Use 4 to 8 digits"); return@freshPin }
                    api.saveSettingsLock(true, fresh, current) { root, error ->
                        if (isFinishing || isDestroyed) return@saveSettingsLock
                        if (error != null) { pinError(error); return@saveSettingsLock }
                        lockInfo = root?.optJSONObject("lock") ?: JSONObject().put("enabled", true)
                        rememberAdminProof(true)
                        closePinPad()
                        paint()
                    }
                }
            }
        }
    }

    private fun pickTheme() {
        if (themeSaveInFlight) return
        val choices = Theme.catalog(this, assets)
        showPicker("Theme", choices.map { choice ->
            choice.id to if (choice.sharedWithWeb) choice.name else "${choice.name} · TV only"
        }, app.prefs.theme(profileId)) { id ->
            val choice = choices.firstOrNull { it.id == id } ?: return@showPicker
            if (choice.sharedWithWeb) {
                saveAppearance(JSONObject().put("theme", id))
            } else {
                app.prefs.setTvTheme(profileId, id)
                relaunchWithAppearance()
            }
        }
    }

    private fun saveAppearance(patch: JSONObject) {
        if (themeSaveInFlight || profileId.isBlank()) return
        val scope = app.prefs.profileScope(profileId)
        themeSaveInFlight = true
        status.text = "Saving appearance…"
        api.savePrefs(profileId, JSONObject().put("appearance", patch)) { p, error ->
            themeSaveInFlight = false
            if (isFinishing || isDestroyed || scope != app.prefs.profileScope(profileId)) return@savePrefs
            val saved = p?.optJSONObject("appearance")
            val acknowledged = saved != null && patch.keys().asSequence().all { key ->
                val value = patch.opt(key)
                if (value is Number) saved.optDouble(key) == value.toDouble() else saved.opt(key) == value
            }
            if (error != null || !acknowledged || saved == null) {
                status.text = error ?: "The Hub did not confirm this profile’s appearance"
                return@savePrefs
            }
            if (patch.has("theme")) app.prefs.setTvTheme(profileId, null)
            app.prefs.cacheAppearance(profileId, saved)
            relaunchWithAppearance()
        }
    }

    /** Rebuild the task for the same viewer, with its profile-scoped appearance. */
    private fun relaunchWithAppearance() {
        val owner = application as ScenixApp
        if (!owner.isAppearanceProfile(profileId)) return
        owner.selectAppearanceProfile(profileId, null)
        startActivity(
            Intent(this, BrowseActivity::class.java)
                .putExtra(BrowseActivity.EXTRA_PROFILE, profileId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        )
    }

    /**
     * The installed tier of the pack system: token reskins of the curated packs, each one JSON at
     * `files/packs/<id>.json` naming its base in `basedOn`. A reskin paints colours, radii,
     * spacing, type and focus bands — playback and the layout itself stay in the curated pack,
     * so an installed theme can never make Home unusable or change streaming behavior.
     */
    private fun showPackThemes() {
        val installed = Theme.catalog(this, assets).filter { it.installed }
        val options = ArrayList<Pair<String, String>>()
        options.add("add" to "Install a token-only theme from a secure URL")
        for (c in installed) options.add("remove:" + c.id to "Remove " + c.name)
        showPicker("Extra themes", options, "") { value ->
            when {
                // The link is typed on the shared remote keypad: this set raises no soft keyboard for a
                // focused field, so the old entry screen could be opened and still not be filled in.
                value == "add" -> openKeypad("Install a theme from a link", "") { typed ->
                    val url = typed.trim()
                    if (url.isNotBlank()) installPack(url)
                }
                value.startsWith("remove:") -> removePack(value.removePrefix("remove:"))
            }
        }
    }

    private fun installPack(url: String) {
        status.text = "Fetching the pack…"
        Thread {
            val outcome = try {
                val pack = fetchPack(url)
                val id = validatePack(pack)
                writePackAtomically(id, pack)
                null
            } catch (t: Throwable) {
                t.message?.takeIf { it.startsWith("Theme:") }?.removePrefix("Theme: ")
                    ?: "The theme could not be fetched or read"
            }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                status.text = outcome ?: "Theme installed locally — choose it under Theme"
                paint()
            }
        }.start()
    }

    /**
     * Remote packs are deliberately data-only and local to this television. Fetching enforces
     * HTTPS, public DNS answers, bounded redirects and a hard byte cap before JSON parsing; a
     * custom colour scheme must never become a local-network request primitive or a memory spike.
     */
    private fun fetchPack(rawUrl: String): JSONObject {
        var uri = try { java.net.URI(rawUrl.trim()) } catch (_: Throwable) {
            throw IllegalArgumentException("Theme: Enter a valid HTTPS URL")
        }
        repeat(MAX_PACK_REDIRECTS + 1) {
            validatePackUri(uri)
            val conn = try {
                (uri.toURL().openConnection() as? java.net.HttpURLConnection)
                    ?: throw IllegalArgumentException("Theme: The URL is not an HTTPS file")
            } catch (t: IllegalArgumentException) {
                throw t
            } catch (t: Throwable) {
                Log.w(TAG, "theme host connection failed", t)
                throw IllegalArgumentException("Theme: The theme host could not be reached")
            }
            try {
                conn.instanceFollowRedirects = false
                conn.connectTimeout = 8_000
                conn.readTimeout = 8_000
                conn.setRequestProperty("Accept", "application/json")
                val code = conn.responseCode
                if (code in 300..399) {
                    val location = conn.getHeaderField("Location")
                        ?: throw IllegalArgumentException("Theme: The redirect has no destination")
                    uri = try { uri.resolve(location) } catch (_: Throwable) {
                        throw IllegalArgumentException("Theme: The redirect is not valid")
                    }
                    return@repeat
                }
                if (code !in 200..299) throw IllegalArgumentException("Theme: The host returned $code")
                val contentType = conn.contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
                if (contentType.isNotBlank() && contentType !in setOf("application/json", "text/json", "text/plain")) {
                    throw IllegalArgumentException("Theme: The URL did not return a JSON theme")
                }
                val text = conn.inputStream.use { readLimited(it, MAX_PACK_BYTES) }
                return try {
                    JSONObject(text)
                } catch (t: Throwable) {
                    Log.w(TAG, "theme pack JSON parse failed", t)
                    throw IllegalArgumentException("Theme: The file is not valid JSON")
                }
            } finally {
                conn.disconnect()
            }
        }
        throw IllegalArgumentException("Theme: Too many redirects")
    }

    private fun validatePackUri(uri: java.net.URI) {
        val host = uri.host?.trim().orEmpty()
        if (!uri.isAbsolute || !uri.scheme.equals("https", ignoreCase = true) || host.isBlank() ||
            uri.userInfo != null || (uri.port != -1 && uri.port != 443)
        ) {
            throw IllegalArgumentException("Theme: Use a public HTTPS URL on port 443")
        }
        val addresses = try { java.net.InetAddress.getAllByName(host).toList() } catch (t: Throwable) {
            Log.w(TAG, "theme host $host could not be resolved", t)
            throw IllegalArgumentException("Theme: The theme host could not be resolved")
        }
        if (addresses.isEmpty() || addresses.any { !isPublicPackAddress(it) }) {
            throw IllegalArgumentException("Theme: Themes must be hosted on a public address")
        }
    }

    private fun isPublicPackAddress(address: java.net.InetAddress): Boolean {
        if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
            address.isSiteLocalAddress || address.isMulticastAddress
        ) return false
        val octets = address.address
        if (octets.size == 4) {
            val a = octets[0].toInt() and 0xff
            val b = octets[1].toInt() and 0xff
            // RFC 6598 shared space and the documentation ranges are not public theme hosts.
            if ((a == 100 && b in 64..127) || (a == 192 && b == 0) ||
                (a == 198 && (b == 18 || b == 19 || b == 51)) ||
                (a == 203 && b == 0)
            ) return false
        } else if (octets.size == 16 && ((octets[0].toInt() and 0xfe) == 0xfc)) {
            // RFC 4193 IPv6 unique-local addresses are private even though Java does not always
            // classify them as site-local.
            return false
        }
        return true
    }

    private fun readLimited(input: java.io.InputStream, limit: Int): String {
        val output = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(4_096)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            if (output.size() + read > limit) {
                throw IllegalArgumentException("Theme: The file is larger than 64 KB")
            }
            output.write(buffer, 0, read)
        }
        return output.toString(Charsets.UTF_8.name())
    }

    /** Only visual scalar tokens are accepted; layouts, playback settings and executable data are not. */
    private fun validatePack(pack: JSONObject): String {
        val allowedRoots = setOf("id", "name", "basedOn", "colors", "radii", "spacing", "type", "focus")
        val roots = pack.keys()
        while (roots.hasNext()) {
            if (roots.next() !in allowedRoots) {
                throw IllegalArgumentException("Theme: Only visual token groups are allowed")
            }
        }
        val id = pack.optString("id").trim()
        if (!Regex("^[a-z][a-z0-9-]{1,31}$").matches(id)) {
            throw IllegalArgumentException("Theme: The id must use lowercase letters, digits and dashes")
        }
        val name = pack.optString("name", id).trim()
        if (name.isBlank() || name.length > 48 || name.any { it.isISOControl() }) {
            throw IllegalArgumentException("Theme: The name must be 1 to 48 readable characters")
        }
        val baseId = pack.optString("basedOn").trim()
        if (Theme.catalog(assets).none { it.id == baseId }) {
            throw IllegalArgumentException("Theme: Choose one of this TV's shipped base themes")
        }
        if (Theme.catalog(this, assets).any { it.id == id }) {
            throw IllegalArgumentException("Theme: This id is already installed")
        }
        var tokenCount = 0
        for (group in listOf("colors", "radii", "spacing", "type", "focus")) {
            if (!pack.has(group)) continue
            val values = pack.optJSONObject(group)
                ?: throw IllegalArgumentException("Theme: $group must be an object")
            if (values.length() > MAX_PACK_TOKENS) {
                throw IllegalArgumentException("Theme: $group has too many values")
            }
            val keys = values.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                if (!Regex("^[A-Za-z][A-Za-z0-9]{0,47}$").matches(key)) {
                    throw IllegalArgumentException("Theme: $group has an invalid token name")
                }
                validatePackToken(group, key, values.get(key))
                tokenCount++
            }
        }
        if (tokenCount == 0) throw IllegalArgumentException("Theme: Add at least one visual token")
        return id
    }

    private fun validatePackToken(group: String, key: String, value: Any) {
        if (group == "colors" || (group == "focus" && key == "keylineColor")) {
            if (value !is String || !isThemeColor(value)) {
                throw IllegalArgumentException("Theme: $key must be a valid colour")
            }
            return
        }
        if (group == "focus" && key == "glowAlphas") {
            val levels = value as? JSONArray
                ?: throw IllegalArgumentException("Theme: glowAlphas must be three numbers")
            if (levels.length() != 3 || (0 until levels.length()).any {
                    val n = levels.opt(it)
                    n !is Number || n.toDouble() !in 0.0..255.0
                }) {
                throw IllegalArgumentException("Theme: glowAlphas must be three values from 0 to 255")
            }
            return
        }
        if (value !is Number || !java.lang.Double.isFinite(value.toDouble())) {
            throw IllegalArgumentException("Theme: $key must be a number")
        }
        val n = value.toDouble()
        val valid = when (group) {
            "radii" -> n in 0.0..400.0
            "spacing" -> n in 0.0..1_200.0
            "type" -> n in 8.0..320.0
            "focus" -> when (key) {
                "scale", "rowScale" -> n in 1.0..1.16
                "durationMs" -> n in 0.0..500.0
                "ringWidth", "glassPad", "glowInset", "glowInsetSm", "keylineWidth" -> n in 0.0..96.0
                "shadowElevation" -> n in 0.0..80.0
                "glass", "glowAlpha" -> n in 0.0..8.0
                else -> false
            }
            else -> false
        }
        if (!valid) throw IllegalArgumentException("Theme: $key is outside the safe visual range")
    }

    private fun isThemeColor(value: String): Boolean {
        val text = value.trim()
        // Authoring rule (kept identical to scripts/check-theme-colours.mjs): #RGB or #RRGGBB only.
        // Eight-digit hex is rejected so the #AARRGGBB (Android) vs #RRGGBBAA (CSS) ambiguity never
        // reaches the engine; transparency is spelled rgba(r,g,b,a) in the branch below.
        if (Regex("^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$").matches(text)) return true
        val match = Regex("^rgba?\\(([^)]*)\\)$", RegexOption.IGNORE_CASE).matchEntire(text) ?: return false
        val parts = match.groupValues[1].split(',').map { it.trim() }
        if (parts.size !in 3..4) return false
        val rgb = parts.take(3).all { it.toIntOrNull()?.let { n -> n in 0..255 } == true }
        if (!rgb) return false
        return parts.size == 3 || parts[3].toDoubleOrNull()?.let { it in 0.0..1.0 } == true
    }

    private fun writePackAtomically(id: String, pack: JSONObject) {
        val dir = java.io.File(filesDir, "packs")
        if (!dir.exists() && !dir.mkdirs()) throw IllegalArgumentException("Theme: The local theme folder is unavailable")
        val destination = java.io.File(dir, "$id.json")
        if (destination.exists()) throw IllegalArgumentException("Theme: This id is already installed")
        val temporary = java.io.File.createTempFile(".$id-", ".json", dir)
        try {
            temporary.outputStream().use { out ->
                out.write(pack.toString().toByteArray(Charsets.UTF_8))
                out.flush()
                try { (out as? java.io.FileOutputStream)?.fd?.sync() } catch (_: Throwable) { }
            }
            if (!temporary.renameTo(destination)) {
                throw IllegalArgumentException("Theme: The theme could not be stored")
            }
        } finally {
            if (temporary.exists()) temporary.delete()
        }
    }

    private fun removePack(id: String) {
        // Read the base before deleting: if this pack is the one being worn, the TV falls back to
        // the curated pack it was painting, not to some unrelated default.
        val file = java.io.File(java.io.File(filesDir, "packs"), "$id.json")
        val baseId = try {
            JSONObject(file.readText()).optString("basedOn").trim()
        } catch (t: Throwable) {
            ""
        }
        try {
            file.delete()
        } catch (t: Throwable) {
            status.text = "The pack could not be removed"
        }
        if (app.prefs.theme(profileId) == id) {
            // A screen cannot keep painting a pack that no longer exists: fall back to its base
            // and rebuild the task, the way switching themes does.
            val fallback = Theme.catalog(this, assets).firstOrNull { it.id == baseId }?.id
                ?: Theme.catalog(this, assets).first { !it.installed }.id
            app.prefs.setTvTheme(profileId, fallback)
            relaunchWithAppearance()
        }
        paint()
    }

    private fun changeLock() {
        if (householdRefreshPending) {
            status.text = "Refreshing household access…"
            return
        }
        val on = lockInfo?.optBoolean("enabled") == true
        if (on) {
            showPinPad("Turn off the settings lock", "Enter the current PIN", gate = false) { entered ->
                api.saveSettingsLock(false, null, entered) { root, error ->
                    if (isFinishing || isDestroyed) return@saveSettingsLock
                    if (error != null) { pinError(error); return@saveSettingsLock }
                    lockInfo = root?.optJSONObject("lock") ?: JSONObject().put("enabled", false)
                    rememberAdminProof(false)
                    closePinPad()
                    paint()
                }
            }
        } else if (lockInfo?.optBoolean("pinSet") == true) {
            // The lock is off but a PIN is already stored (it was turned off, not erased). Re-enabling
            // must prove the stored PIN; the hub refuses a blind change.
            showPinPad("Turn on the settings lock", "Enter the current PIN", gate = false) { entered ->
                api.saveSettingsLock(true, null, entered) { root, error ->
                    if (isFinishing || isDestroyed) return@saveSettingsLock
                    if (error != null) { pinError(error); return@saveSettingsLock }
                    lockInfo = root?.optJSONObject("lock") ?: JSONObject().put("enabled", true)
                    rememberAdminProof(true)
                    closePinPad()
                    paint()
                }
            }
        } else {
            showPinPad("Set a settings PIN", "Choose 4 to 8 digits", gate = false) { entered ->
                if (entered.length !in 4..8) { pinError("Use 4 to 8 digits"); return@showPinPad }
                api.saveSettingsLock(true, entered, null) { root, error ->
                    if (isFinishing || isDestroyed) return@saveSettingsLock
                    if (error != null) { pinError(error); return@saveSettingsLock }
                    lockInfo = root?.optJSONObject("lock") ?: JSONObject().put("enabled", true)
                    rememberAdminProof(true)
                    closePinPad()
                    paint()
                }
            }
        }
    }

    private fun showPinPad(title: String, subtitle: String, gate: Boolean, onDone: (String) -> Unit) {
        closePinPad()
        pinIsGate = gate
        pinBuf.setLength(0)
        pinOnDone = onDone
        val layer = FrameLayout(this).apply {
            // The keypad is a full-screen page, not a small modal: it stands on the pack's own
            // ground so every ink on it stays readable in this pack.
            val ground = Screens.wall(app)
            if (ground != null) background = ground else setBackgroundColor(app.theme.bg)
        }
        val glassKeys = app.theme.homeLayout.hero ==
            com.scenix.tv.core.HomeLayoutSpec.Hero.GLASS_CARDS
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(app.theme.px(48f), app.theme.px(36f), app.theme.px(48f), app.theme.px(24f))
            // The pad wears the same deep glass plate as the household's PIN gate: the pack's
            // white inks were standing bare on the light wall and washing out (2026-11-02).
            if (glassKeys) {
                val plateR = app.theme.radius("hero", 26f)
                background = Views.rounded(app.theme.color("gatePlate", "rgba(8,16,28,0.88)"),
                    plateR, app.theme.px(1.5f), app.theme.color("glassRim", "rgba(255,255,255,0.38)"))
                elevation = app.theme.space("plateElevation", 16f) / 2f
            }
        }
        panel.addView(Views.text(app, "li", 34f, app.theme.ink, title, bold = true, gravity = Gravity.CENTER))
        pinSub = Views.text(app, "meta", 19f, app.theme.ink3, subtitle, gravity = Gravity.CENTER, maxLines = 2)
        panel.addView(pinSub, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = app.theme.px(8f)
        })
        pinDots = Views.text(app, "li", 32f, app.theme.ink, "○ ○ ○ ○", bold = true, gravity = Gravity.CENTER)
        panel.addView(pinDots, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, app.theme.px(64f)).apply {
            topMargin = app.theme.px(16f)
        })
        val keys = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val rows = listOf(
            listOf("1", "2", "3"), listOf("4", "5", "6"), listOf("7", "8", "9"),
            listOf("CLR", "0", "OK"),
        )
        for (row in rows) {
            val line = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            for (label in row) {
                val b = Views.text(app, "li", 24f,
                    app.theme.colorOr("keyInk", app.theme.ink), label, bold = true, gravity = Gravity.CENTER)
                b.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,
                    app.theme.px(if (label.length > 1) 17f else 26f).toFloat())
                val keyRadius = app.theme.radius("key", 12f)
                b.background = if (glassKeys) Views.rounded(
                    app.theme.color(if (label == "OK") "chipFillActive" else "keyGlass",
                        "rgba(255,255,255,0.10)"),
                    keyRadius, app.theme.px(1f), app.theme.color("glassRim", "rgba(255,255,255,0.38)"))
                else Views.rounded(app.theme.colorOr("keyBg", app.theme.surface2), keyRadius)
                b.isFocusable = true
                b.isClickable = true
                b.setOnClickListener {
                    when (label) {
                        "CLR" -> { pinBuf.setLength(0); renderPin() }
                        "OK" -> submitPin()
                        else -> addPinDigit(label.toInt())
                    }
                }
                Focus.attach(b, b, app, keyRadius, scale = false, elevate = false,
                    glowInset = app.theme.focusGlowInsetSm, control = true)
                line.addView(b, LinearLayout.LayoutParams(app.theme.px(120f), app.theme.px(64f)).apply {
                    marginStart = app.theme.px(6f)
                    marginEnd = app.theme.px(6f)
                })
            }
            keys.addView(line, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, app.theme.px(70f)))
        }
        panel.addView(keys, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        layer.addView(panel, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { gravity = Gravity.CENTER })
        root.addView(layer, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))
        pinLayer = layer
        // The keypad is a full-screen overlay; the page behind it must not take the ring.
        page.descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
        (keys.getChildAt(0) as? ViewGroup)?.getChildAt(0)?.post {
            (keys.getChildAt(0) as? ViewGroup)?.getChildAt(0)?.requestFocus()
        }
        renderPin()
    }

    private fun addPinDigit(d: Int) {
        if (pinBuf.length < 8) { pinBuf.append(d); renderPin() }
    }

    private fun backspacePin() {
        if (pinBuf.isNotEmpty()) { pinBuf.deleteCharAt(pinBuf.length - 1); renderPin() }
    }

    private fun renderPin() {
        val n = pinBuf.length.coerceAtLeast(4)
        pinDots?.text = (0 until n).joinToString(" ") { if (it < pinBuf.length) "●" else "○" }
    }

    private fun submitPin() {
        val entered = pinBuf.toString()
        if (entered.isBlank()) return
        pinOnDone?.invoke(entered)
    }

    private fun pinError(message: String) {
        pinBuf.setLength(0)
        renderPin()
        pinSub?.text = message
        pinSub?.setTextColor(app.theme.color("warn", "#F2C33A"))
    }

    private fun closePinPad() {
        pinLayer?.let { root.removeView(it) }
        pinLayer = null
        pinOnDone = null
        // A PIN pad opened from this screen's own sheet stands on top of it; closing must not hand
        // the D-pad back to the rows behind the sheet that is still up.
        page.descendantFocusability = if (sheetLayer != null)
            ViewGroup.FOCUS_BLOCK_DESCENDANTS else ViewGroup.FOCUS_AFTER_DESCENDANTS
    }

    // ---- one text field, filled by hand or by phone -----------------------------------------------

    /**
     * The text-entry surface this screen owns. A value arrives from three directions — the shared
     * on-screen keypad under the D-pad, the paired phone's keyboard, a hardware keyboard on the set —
     * and all three land in the same value, so nobody has to leave this screen to type forty
     * characters, and half-typed input is never stranded in whichever device was picked up first.
     *
     * It is a sheet rather than another Activity because the answer belongs under the question: the
     * verdict on an address and the result of installing it are read out below the field the person
     * is still looking at, and pressing the action again starts from what they already typed.
     */
    private fun showFieldSheet(
        title: String,
        help: String,
        hint: String,
        initial: String,
        masked: Boolean,
        primaryLabel: String,
        idleHelp: String,
        sanitize: (String) -> String,
        verdict: (String) -> String?,
        commit: (String) -> Unit,
    ) {
        // The plate to come back to: the row this sheet was opened from, or the search row when it came
        // out of the search sheet, whose own focus goes away as the sheet closes.
        val opener = currentFocus ?: pickerReturn
        closeFieldSheet()
        closePicker()
        sheetReturn = opener
        fieldSanitize = sanitize
        fieldVerdict = verdict
        fieldCommit = commit
        fieldIdleHelp = idleHelp
        sheetValue = StringBuilder(initial)
        val layer = FrameLayout(this).apply {
            setBackgroundColor(Screens.dimColor(app))
            isClickable = true
        }
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(app.theme.px(30f), app.theme.px(24f), app.theme.px(30f), app.theme.px(22f))
            background = Screens.modalFill(app)
            elevation = app.theme.px(18f).toFloat()
        }
        panel.addView(
            Views.text(app, "li", 26f, app.theme.ink, title, bold = true),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = app.theme.px(6f)
            },
        )
        panel.addView(
            Views.text(app, "meta", 17f, app.theme.ink2, help, maxLines = 3),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = app.theme.px(2f)
            },
        )
        val radius = app.theme.radius("field", 8f)
        val field = EditText(this).apply {
            this.hint = hint
            setText(initial)
            setTextColor(app.theme.ink)
            setHintTextColor(app.theme.ink3)
            setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, app.theme.type("li", 24f))
            background = Views.rounded(app.theme.surface2, radius, app.theme.px(1f), app.theme.line)
            setPadding(app.theme.px(18f), app.theme.px(14f), app.theme.px(18f), app.theme.px(14f))
            minHeight = app.theme.px(64f)
            setSingleLine(true)
            inputType = (android.text.InputType.TYPE_CLASS_TEXT or
                // An API key is the one value on this screen that must not stand in plain text on a
                // shared television; everything else is an address meant to be read back.
                if (masked) android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
                else android.text.InputType.TYPE_TEXT_VARIATION_URI or
                android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
            // This class of set raises no soft keyboard for a focused field. The field stays editable,
            // which is what keeps a real keyboard working here, and the keypad owns the typing.
            showSoftInputOnFocus = false
            isClickable = true
            isFocusable = true
            isFocusableInTouchMode = true
            setOnClickListener { openFieldKeypad() }
            setOnKeyListener { _, code, event ->
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0 &&
                    code == KeyEvent.KEYCODE_DPAD_CENTER) {
                    openFieldKeypad(); true
                } else false
            }
        }
        Focus.attach(field, field, app, radius, scale = false, animateScale = false, elevate = false,
            control = true)
        sheetField = field
        panel.addView(
            field,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = app.theme.px(16f)
            },
        )
        val note = Views.text(app, "meta", 17f, app.theme.ink3, idleHelp, maxLines = 2)
        sheetNote = note
        panel.addView(
            note,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = app.theme.px(10f)
            },
        )
        val buttons = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        sheetButton(buttons, primaryLabel, accent = true, weight = 1.4f) { commitFromSheet() }
        sheetButton(buttons, "Keypad", weight = 1.1f) { openFieldKeypad() }
        sheetButton(buttons, "Paste", weight = 1.0f) { pasteIntoSheet() }
        sheetButton(buttons, "Cancel", weight = 1.0f) { closeFieldSheet() }
        panel.addView(
            buttons,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = app.theme.px(18f)
            },
        )
        layer.addView(
            panel,
            FrameLayout.LayoutParams(app.theme.px(940f), ViewGroup.LayoutParams.WRAP_CONTENT)
                .apply { gravity = Gravity.CENTER },
        )
        root.addView(layer, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        sheetLayer = layer
        sheetPanel = panel
        // A modal: the D-pad belongs to the sheet, and a sideways key must not repaint the panel behind it.
        page.descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
        field.post {
            if (!field.isAttachedToWindow) return@post
            field.requestFocus()
            field.setSelection(field.text?.length ?: 0)
        }
    }

    /** One action button, drawn with the same grammar as the shared keypad's control row. */
    private fun sheetButton(
        row: LinearLayout,
        label: String,
        weight: Float,
        accent: Boolean = false,
        action: () -> Unit,
    ) {
        val button = Button(this).apply {
            text = label
            isAllCaps = false
            minWidth = 0
            minimumWidth = 0
            setTextColor(if (accent) app.theme.onBrand else app.theme.ink)
            background = Views.rounded(
                if (accent) app.theme.brand else app.theme.surface2,
                app.theme.radius("button", 8f), app.theme.px(1f), app.theme.line,
            )
            setPadding(0, app.theme.px(9f), 0, app.theme.px(9f))
        }
        Focus.attach(button, button, app, app.theme.radius("button", 8f), scale = false, elevate = false,
            control = true, onClick = action)
        row.addView(
            button,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, weight).apply {
                leftMargin = app.theme.px(3f)
                rightMargin = app.theme.px(3f)
            },
        )
    }

    /**
     * The shared keypad is a sheet on the window and keeps its own buffer until Done, so this screen
     * has to know when it went away — Done, Cancel or BACK, whichever way. Focus coming back inside
     * the page is that signal; until then every key belongs to the grid, including the sideways ones
     * this page normally spends on switching panels.
     */
    private fun watchKeypadFocus() {
        val observer = window.decorView.viewTreeObserver
        var watcher: ViewTreeObserver.OnGlobalFocusChangeListener? = null
        watcher = ViewTreeObserver.OnGlobalFocusChangeListener { _, now ->
            if (keypadOpen && focusOnThisPage(now)) {
                keypadOpen = false
                watcher?.let { observer.removeOnGlobalFocusChangeListener(it) }
                keypadWatcher = null
            }
        }
        keypadWatcher = watcher
        observer.addOnGlobalFocusChangeListener(watcher)
    }

    /** Whether a focused view belongs to this screen's own tree; the keypad lives above it, on the window. */
    private fun focusOnThisPage(view: View?): Boolean {
        var v: View? = view
        while (v != null) {
            if (v === root) return true
            v = v.parent as? View
        }
        return false
    }

    /** Open the shared D-pad keypad for one value, with this screen knowing that it is up. */
    private fun openKeypad(title: String, initial: String, onTyped: (String) -> Unit) {
        if (keypadOpen) return
        keypadOpen = true
        watchKeypadFocus()
        TvKeypad.prompt(this, app, title, initial) { typed ->
            keypadOpen = false
            onTyped(typed)
        }
    }

    /** BACK for the keypad sheet, sent exactly as the phone remote sends a key to this Activity. */
    private fun dismissKeypadSheet() {
        keypadOpen = false
        val now = SystemClock.uptimeMillis()
        super.dispatchKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK, 0))
        super.dispatchKeyEvent(
            KeyEvent(now, now + 1, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK, 0))
    }

    private fun closeFieldSheet() {
        val layer = sheetLayer ?: return
        keypadWatcher?.let { window.decorView.viewTreeObserver.removeOnGlobalFocusChangeListener(it) }
        keypadWatcher = null
        sheetLayer = null
        sheetPanel = null
        sheetField = null
        sheetNote = null
        keypadOpen = false
        sheetBusy = false
        root.removeView(layer)
        page.descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
        sheetReturn?.takeIf { it.isAttachedToWindow }?.requestFocus()
        sheetReturn = null
    }

    private fun currentSheetText(): String =
        sheetField?.text?.toString() ?: sheetValue.toString()

    private fun openFieldKeypad() {
        openKeypad("Type", currentSheetText()) { typed ->
            sheetValue.setLength(0)
            sheetValue.append(fieldSanitize(typed))
            sheetField?.setText(sheetValue.toString())
            renderFieldNote(null)
        }
    }

    private fun pasteIntoSheet() {
        val cm = getSystemService(android.content.Context.CLIPBOARD_SERVICE)
            as? android.content.ClipboardManager
        val clip = cm?.primaryClip
        if (clip == null || clip.itemCount == 0) {
            renderFieldNote("Clipboard is empty", warn = true)
            return
        }
        appendToSheet(clip.getItemAt(0).coerceToText(this).toString())
    }

    /** Phone typing and a clipboard paste arrive as a run of characters, not one key at a time. */
    private fun appendToSheet(raw: String) {
        val run = raw.filter { !it.isISOControl() && !it.isWhitespace() }
        if (run.isEmpty()) return
        // The field, not the buffer, holds whatever a hardware keyboard already put there.
        sheetValue.setLength(0)
        sheetValue.append(currentSheetText())
        val room = (MAX_FIELD_CHARS - sheetValue.length).coerceAtLeast(0)
        if (room == 0) return
        sheetValue.append(run.take(room))
        sheetField?.setText(sheetValue.toString())
        sheetField?.setSelection(sheetValue.length)
        renderFieldNote(null)
    }

    private fun commitFromSheet() {
        if (sheetBusy) return
        val value = fieldSanitize(currentSheetText().trim())
        val problem = fieldVerdict(value)
        if (problem != null) {
            renderFieldNote(problem, warn = true)
            return
        }
        fieldCommit(value)
    }

    /** The line under the field: what is wrong with the value, or what the action button will do. */
    private fun renderFieldNote(message: String?, warn: Boolean = false) {
        val note = sheetNote ?: return
        if (message != null) {
            note.text = message
            note.setTextColor(if (warn) app.theme.color("warn", "#F2C33A") else app.theme.ink2)
            return
        }
        val problem = fieldVerdict(fieldSanitize(currentSheetText().trim()))
        if (problem == null) {
            note.text = fieldIdleHelp
            note.setTextColor(app.theme.ink3)
        } else {
            note.text = problem
            note.setTextColor(app.theme.color("warn", "#F2C33A"))
        }
    }

    // ---- install an add-on ------------------------------------------------------------------------

    /**
     * The plate on every panel that is not a setting: put an add-on address in and install it. It sits
     * one press below "Find a setting" because those are the two things a person comes here to do, and
     * the first of them already had a shortcut while this one cost a PIN pad, a lane strip and a
     * keypad grid — nineteen presses measured on this set with the household PIN up.
     */
    private fun paintAddonEntry() {
        if (!canInstallAddon()) return
        val wasGroup = currentGroup
        currentGroup = ADDON_GROUP
        addRow(ADDON_LABEL, "", "Type the link on your phone, or use the on-screen keypad", chevron = true) {
            showAddonInstaller()
        }
        paintingPlaces[ADDON_LABEL] = SettingPlace(ADDON_LABEL, category, ADDON_GROUP)
        currentGroup = wasGroup
    }

    /** A child profile and a reconnecting household get no dead plate, as in the guarded panels. */
    private fun canInstallAddon(): Boolean =
        isTrustedAdult() && householdSettingsReady && !householdRefreshPending

    private fun showAddonInstaller() {
        showFieldSheet(
            title = "Install an add-on",
            help = "A source this TV reads. Type or paste the manifest address on your phone, " +
                "or press OK on the field for the keypad.",
            hint = ADDON_HINT,
            initial = "",
            masked = false,
            primaryLabel = "Install",
            idleHelp = "Install adds the source here and in the add-on list, where it stays switchable.",
            sanitize = { it.trim() },
            verdict = { addonVerdict(it) },
            commit = { installAddon(it) },
        )
    }

    private fun addonVerdict(raw: String): String? = when {
        raw.isBlank() -> "Nothing typed yet — your phone's keyboard fills this field."
        !raw.startsWith("http://") && !raw.startsWith("https://") ->
            "A source address starts with http:// or https://"
        android.net.Uri.parse(raw).host?.contains('.') != true -> "That address has no site name in it"
        else -> null
    }

    /**
     * Typing an address is free; writing it to the household is not. The lock asks at the act, the way
     * every other protected change on this screen does, so a person can see what they are about to add
     * before they are sent through a PIN pad.
     */
    private fun installAddon(url: String) {
        requireSources {
            sheetBusy = true
            renderFieldNote("Adding…")
            api.addAddon(url) { answer, error ->
                if (isFinishing || isDestroyed) return@addAddon
                sheetBusy = false
                if (error != null) {
                    status.text = error
                    renderFieldNote(error, warn = true)
                    return@addAddon
                }
                val count = answer?.optJSONArray("addons")?.length()
                status.text = if (count != null) "Add-on installed · $count sources this TV reads"
                else "Add-on installed"
                closeFieldSheet()
            }
        }
    }

    // ---- Immich -----------------------------------------------------------------------------------

    /** What the row can say without a network call: the last probe this screen proved. */
    private fun immichState(): String {
        val cfg = ImmichClient.ImmichSettings.load(this)
        if (!cfg.enabled) return "Off"
        return when (ImmichClient.ImmichSettings.lastProbeState(this)) {
            "connected" -> "On · " + ImmichClient.ImmichSettings.lastServerVersion(this)
                .ifBlank { "connected" }
            "key-rejected" -> "On · key refused"
            "unreachable" -> "On · not reachable"
            else -> "On · not tested"
        }
    }

    private fun showImmichMenu() {
        val cfg = ImmichClient.ImmichSettings.load(this)
        val gallery = when {
            cfg.galleryAlbumIds.size > 1 -> "${cfg.galleryAlbumIds.size} albums"
            cfg.galleryAlbumIds.isNotEmpty() -> ImmichClient.ImmichSettings.galleryNames(this).firstOrNull() ?: "Selected album"
            cfg.apiKey.isNotBlank() -> ImmichClient.ImmichSettings.ALL_MEDIA_LABEL
            else -> "Choose album"
        }
        val options = buildList {
            if (cfg.galleryOpen) {
                add("open" to "Open Gallery")
                add("gallery" to "Gallery source · $gallery")
            }
            add("screensaver" to "Screensaver source · ${immichModeLabel(cfg.screensaverMode)}")
            if (cfg.screensaverOpen) {
                add("preview" to "Preview screensaver")
                add("delay" to "Start after · ${cfg.screensaverIdleMs / 60_000} min")
                add("video" to if (cfg.screensaverVideo) "Show photos only" else "Include video clips")
            }
            add("toggle" to if (cfg.enabled) "Turn Immich off" else "Turn Immich on")
            add("url" to "Server address · ${cfg.baseUrl.ifBlank { "not set" }}")
            add("key" to "API key · ${if (cfg.apiKey.isBlank()) "not set" else "saved"}")
            add("test" to "Test connection · ${ImmichClient.ImmichSettings.lastProbeState(this@SettingsActivity).ifBlank { "never" }}")
        }
        showPicker("Immich photos", options, "") { action ->
            when (action) {
                "open" -> startActivity(ImmichGalleryActivity.intent(this, profileId))
                "gallery" -> showImmichAlbumPicker(forScreensaver = false)
                "preview" -> startActivity(ImmichGalleryActivity.intent(this, profileId, ImmichGalleryActivity.PREVIEW))
                "delay" -> showPicker("Start screensaver after",
                    listOf(1, 2, 5, 10, 30).map { it.toString() to "$it min" },
                    (cfg.screensaverIdleMs / 60_000).toString()) { minutes ->
                    ImmichClient.ImmichSettings.setScreensaverIdleMs(this, minutes.toLong() * 60_000)
                    showImmichMenu()
                }
                "video" -> {
                    ImmichClient.ImmichSettings.setScreensaverVideo(this, !cfg.screensaverVideo)
                    showImmichMenu()
                }
                "toggle" -> {
                    ImmichClient.ImmichSettings.setEnabled(this, !cfg.enabled)
                    status.text = if (cfg.enabled) "Immich turned off" else "Immich turned on"
                    paint()
                    showImmichMenu()
                }
                "url" -> showImmichAddressField()
                "key" -> showImmichKeyField()
                "test" -> probeImmich()
                "screensaver" -> showImmichScreensaverMenu()
            }
        }
    }

    private fun showImmichAlbumPicker(forScreensaver: Boolean) {
        val config = ImmichClient.ImmichSettings.load(this)
        if (!config.galleryOpen) {
            status.text = "Connect Immich first"
            return
        }
        val title = if (forScreensaver) "Screensaver album" else "Gallery source"
        status.text = "Loading Immich albums…"
        Thread {
            val answer = ImmichClient.albums(config)
            runOnUiThread {
                if (isFinishing || isDestroyed || !isTrustedAdult() ||
                    config != ImmichClient.ImmichSettings.load(this)) return@runOnUiThread
                val albums = answer.value.orEmpty()
                val allowTimeline = !forScreensaver && config.apiKey.isNotBlank()
                val options = buildList {
                    addAll(albums.map { it.id to it.name })
                    if (allowTimeline) add("" to ImmichClient.ImmichSettings.ALL_MEDIA_LABEL)
                }
                if (options.isEmpty()) {
                    status.text = answer.message().ifBlank { "No albums are available for this key" }
                    return@runOnUiThread
                }
                val active = if (forScreensaver) config.screensaverAlbumIds else config.galleryAlbumIds
                status.text = answer.message()
                showPicker(title, options, active.firstOrNull().orEmpty()) { id ->
                    if (id.isEmpty() && allowTimeline) {
                        ImmichClient.ImmichSettings.setGalleryScope(this, emptyList(), emptyList())
                        showImmichMenu()
                        return@showPicker
                    }
                    albums.firstOrNull { it.id == id }?.let { album ->
                        if (forScreensaver) ImmichClient.ImmichSettings.setScreensaverSource(this,
                            ImmichClient.ImmichSettings.MODE_ALBUMS, listOf(id), listOf(album.name))
                        else ImmichClient.ImmichSettings.setGalleryScope(this, listOf(id), listOf(album.name))
                        showImmichMenu()
                    }
                }
            }
        }.start()
    }

    private fun immichModeLabel(mode: String): String = when (mode) {
        ImmichClient.ImmichSettings.MODE_GALLERY -> "the Gallery's albums"
        ImmichClient.ImmichSettings.MODE_ALBUMS -> "its own albums"
        ImmichClient.ImmichSettings.MODE_RANDOM -> "any photo in scope"
        ImmichClient.ImmichSettings.MODE_FAVORITES -> "favourites"
        else -> "off"
    }

    private fun showImmichAddressField() {
        val cfg = ImmichClient.ImmichSettings.load(this)
        showFieldSheet(
            title = "Immich server address",
            help = "The machine your Immich runs on, with its port. A trailing /api is removed for you.",
            hint = "http://<your-server>:2283",
            initial = cfg.baseUrl,
            masked = false,
            primaryLabel = "Save",
            idleHelp = "Saved immediately; nothing is sent until you test the connection.",
            sanitize = { ImmichClient.ImmichSettings.normaliseBaseUrl(it) },
            verdict = { if (it.isBlank()) "Nothing typed yet — write the machine your Immich runs on, with its port." else null },
            commit = {
                ImmichClient.ImmichSettings.setBaseUrl(this, it)
                status.text = "Immich address saved"
                closeFieldSheet()
                paint()
            },
        )
    }

    private fun showImmichKeyField() {
        val cfg = ImmichClient.ImmichSettings.load(this)
        showFieldSheet(
            title = "Immich API key",
            help = "From Immich: Account settings → API keys. It is stored on this TV and sent only as a " +
                "header — never printed, never part of a picture address.",
            hint = "paste the key",
            // A stored key is not re-printed into the field: an empty field means "leave it alone".
            initial = "",
            masked = true,
            primaryLabel = "Save and test",
            idleHelp = if (cfg.apiKey.isBlank()) "No key saved yet." else "A key is already saved; type a new one to replace it.",
            sanitize = { it.trim() },
            verdict = { if (it.isBlank()) "Nothing typed yet — your phone's keyboard fills this field." else null },
            commit = {
                ImmichClient.ImmichSettings.setApiKey(this, it)
                status.text = "Immich API key saved"
                closeFieldSheet()
                probeImmich()
            },
        )
    }

    private fun showImmichScreensaverMenu() {
        val cfg = ImmichClient.ImmichSettings.load(this)
        val modes = listOf(
            ImmichClient.ImmichSettings.MODE_OFF to "Off",
            ImmichClient.ImmichSettings.MODE_GALLERY to "The Gallery's albums",
            ImmichClient.ImmichSettings.MODE_ALBUMS to "Its own albums",
            ImmichClient.ImmichSettings.MODE_RANDOM to "Any photo in scope",
            ImmichClient.ImmichSettings.MODE_FAVORITES to "Favourites",
        )
        showPicker("Screensaver source", modes.map { (mode, label) -> mode to label }, cfg.screensaverMode) { mode ->
            if (mode == ImmichClient.ImmichSettings.MODE_ALBUMS) {
                showImmichAlbumPicker(forScreensaver = true)
            } else {
                ImmichClient.ImmichSettings.setScreensaverSource(this, mode, cfg.screensaverAlbumIds,
                    ImmichClient.ImmichSettings.screensaverNames(this))
                showImmichMenu()
            }
        }
    }

    /**
     * One probe, off the main thread, whose answer is the only thing said out loud about it: state and
     * server version. The key never appears in a line of it.
     */
    private fun probeImmich() {
        val cfg = ImmichClient.ImmichSettings.load(this)
        if (cfg.baseUrl.isBlank()) {
            // Immich's own sentence for this state, the one the Gallery shows too.
            status.text = ImmichClient.Reply<Unit>(null, ImmichClient.Failure.NOT_CONFIGURED).message()
            return
        }
        status.text = "Testing Immich…"
        Thread {
            val result = try {
                ImmichClient.probe(cfg).also { ImmichClient.ImmichSettings.rememberProbe(this, it) }
            } catch (t: Throwable) {
                // Only the exception's name: a key must not ride into logcat with a failure message.
                Log.w("ScenixImmich", "probe failed: ${t.javaClass.simpleName}")
                null
            }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                status.text = when {
                    // The state words come from Reply.message(), so Settings, the Gallery and the
                    // slideshow never say three different things about one failure.
                    result?.failure != null ->
                        ImmichClient.Reply<Unit>(null, result.failure).message()
                    result != null && !result.keyAccepted ->
                        ImmichClient.Reply<Unit>(null, ImmichClient.Failure.UNAUTHORIZED).message()
                    result != null -> "Connected to Immich ${result.version.ifBlank { "(version unknown)" }}"
                    else -> ImmichClient.Reply<Unit>(null, ImmichClient.Failure.PARSE).message()
                }
                // Repaint the row's state pill only when no sheet stands over the panel: a rebuild asks
                // its first row for focus, which would be taken from the person still typing.
                if (picker == null && sheetLayer == null && pinLayer == null) paint()
            }
        }.start()
    }

    // ---- phone pairing rail ---------------------------------------------------------------------

    private fun phoneRailWidth(): Int {
        val screenWidth = resources.displayMetrics.widthPixels
        return app.theme.space("settingsPairingWidth", 356f)
            .coerceIn(screenWidth / 7, screenWidth * 3 / 10)
    }

    private fun phoneQrSize(): Int = minOf(
        app.theme.space("settingsQrSize", 240f),
        (phoneRailWidth() - app.theme.px(60f)).coerceAtLeast(phoneRailWidth() / 2),
    ).coerceAtLeast(1)

    /** Keep pairing beside the settings list so the code remains available while scrolling. */
    private fun buildPhoneRail(): LinearLayout {
        val rail = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val inset = app.theme.space("settingsPairingInset", 16f)
            setPadding(inset, inset, inset, inset)
            background = Views.rounded(
                app.theme.colorOr("settingsContext", app.theme.colorOr("listFill", app.theme.surface)),
                app.theme.radius("listItem", 12f),
                maxOf(1, app.theme.px(1f)),
                app.theme.colorOr("listStroke", app.theme.line),
            )
        }
        rail.addView(
            Views.text(app, "li", 20f, app.theme.ink, "Phone remote",
                bold = true, gravity = Gravity.CENTER, maxLines = 2),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = app.theme.px(10f) },
        )
        remoteQrHost = FrameLayout(this).apply {
            // Reserve the code's square before the async session answers, so the rail never jumps
            // when the bitmap replaces the placeholder. The square is sized to leave the help text
            // inside the screen at the household's 150% UI zoom.
            minimumHeight = phoneQrSize()
        }
        rail.addView(remoteQrHost, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        remoteUrlView = Views.text(app, "meta", 13f, app.theme.ink2, "", gravity = Gravity.CENTER, maxLines = 3)
        rail.addView(remoteUrlView, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = app.theme.px(10f) })
        remoteCodeView = Views.text(app, "liMeta", 22f,
            app.theme.colorOr("panelValue", app.theme.brand), "",
            bold = true, gravity = Gravity.CENTER, maxLines = 1)
        rail.addView(remoteCodeView, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = app.theme.px(6f) })
        remoteStatusView = Views.text(app, "meta", 15f, app.theme.ink2,
            "Preparing the link…", gravity = Gravity.CENTER, maxLines = 2)
        rail.addView(remoteStatusView, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = app.theme.px(4f) })
        rail.addView(
            Views.text(app, "meta", 13f, app.theme.ink3,
                "CONNECT YOUR PHONE — scan to control this TV and type from it.",
                gravity = Gravity.CENTER, maxLines = 2),
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = app.theme.px(8f) },
        )
        return rail
    }

    /** Draw the relay's current pairing (or the honest fallback) into the rail. */
    private fun renderPhoneRail() {
        val host = remoteQrHost ?: return
        val pairing = remotePairing ?: return
        host.removeAllViews()
        if (pairing.origin.isBlank()) {
            remoteUrlView?.text = "No network address yet"
            remoteCodeView?.text = ""
            remoteStatusView?.text = pairing.status
            return
        }
        val url = pairing.url
        val bitmap = url?.let { PhonePairing.renderQr(it, phoneQrSize()) }
        if (bitmap != null) {
            val plate = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setPadding(app.theme.px(10f), app.theme.px(10f), app.theme.px(10f), app.theme.px(10f))
                background = Views.rounded(android.graphics.Color.WHITE, app.theme.radius("card", 10f))
            }
            val image = android.widget.ImageView(this).apply {
                setImageBitmap(bitmap)
                contentDescription = if (pairing.live)
                    "QR code to open the Scenix phone remote"
                else
                    "QR code to open Scenix Settings on a phone"
                scaleType = android.widget.ImageView.ScaleType.CENTER_INSIDE
            }
            val side = phoneQrSize()
            plate.addView(image, LinearLayout.LayoutParams(side, side))
            host.addView(plate, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { gravity = Gravity.CENTER_HORIZONTAL })
        } else {
            host.addView(Views.text(app, "meta", 16f, app.theme.ink2,
                "The code could not be drawn", gravity = Gravity.CENTER, maxLines = 2))
        }
        remoteUrlView?.text = url.orEmpty()
        remoteCodeView?.text = if (pairing.live) "CODE  ${pairing.code}" else ""
        remoteStatusView?.text = pairing.status
    }

    /**
     * The phone's typed text feeds the PIN pad while it is open; otherwise the remote's default
     * applies (an on-screen field, or Search), which is what a viewer holding the phone means.
     */
    override fun onRemoteText(text: String): Boolean {
        // The topmost thing asking for letters wins, which is what the person holding the phone means.
        if (pinLayer != null) {
            for (ch in text) {
                if (ch.isDigit() && pinBuf.length < 8) addPinDigit(ch - '0')
            }
            return true
        }
        // While this screen's own sheet is up the phone is typing the value in front of it — an add-on
        // address, a server, a key. This is the whole point of pairing: nobody pecks forty characters
        // of URL onto a television.
        if (sheetLayer != null) {
            if (keypadOpen) dismissKeypadSheet()
            appendToSheet(text)
            return true
        }
        // While the search sheet is open the phone is typing a setting name. The television has no
        // keyboard of its own, so this and the keypad are the only ways text enters this screen.
        if (searchIsOpen) {
            val typed = text.filter { it.isLetterOrDigit() || it == ' ' }
            if (typed.isNotEmpty()) searchQuery = (searchQuery + typed).take(40)
            openSettingSearch()
            return true
        }
        return false
    }

    companion object {
        private const val TAG = "ScenixSettings"
        const val EXTRA_PROFILE = "profile"
        /** The one row that is not a setting: it is the way to every other one. */
        private const val SEARCH_LABEL = "Find a setting"
        /** The other plate that is not a setting: the way to put a new source on this TV. */
        private const val ADDON_LABEL = "Install an add-on"
        private const val ADDON_GROUP = "Sources & add-ons"
        private const val ADDON_HINT = "https://…/manifest.json (public HTTP(S))"
        /** The search sheet's own keypad row, a value no setting label can collide with. */
        private const val KEYPAD_SEARCH = "\u0000keypad"
        // One phone event carries 256 characters and a batch may carry twenty; past that a value has
        // stopped being an address and started being a mistake, so the field stops taking it.
        private const val MAX_FIELD_CHARS = 512

        // Search row plus the first screenful of plates. Priced on the panel: each plate costs about
        // 17 ms to build, so this keeps roughly 70 ms of construction in front of the first frame and
        // moves the rest behind it.
        private const val FIRST_FRAME_ROWS = 5
        // Options in an open picker below the sheet's fold arrive in passes of this size, so no single frame
        // pays for a whole language list.
        private const val PICKER_TAIL = 4
        private const val REQ_LOCAL_TREE = 9001
        private const val REQ_LOCAL_PERMISSION = 9003
        private const val MAX_PACK_BYTES = 64 * 1024
        private const val MAX_PACK_REDIRECTS = 3
        private const val MAX_PACK_TOKENS = 96
        private val LANGUAGES = listOf(
            "hin" to "Hindi", "eng" to "English", "pan" to "Punjabi", "tam" to "Tamil",
            "tel" to "Telugu", "ben" to "Bengali", "mar" to "Marathi", "mal" to "Malayalam",
            "kan" to "Kannada", "guj" to "Gujarati", "urd" to "Urdu", "spa" to "Spanish",
            "fre" to "French", "ger" to "German", "jpn" to "Japanese", "kor" to "Korean",
        )
    }
}
