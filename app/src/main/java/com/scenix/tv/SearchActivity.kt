package com.scenix.tv

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.scenix.tv.core.AppContext
import com.scenix.tv.core.CardActionSheet
import com.scenix.tv.core.CardActions
import com.scenix.tv.core.Motion
import com.scenix.tv.core.Focus
import com.scenix.tv.core.PhoneRemote
import com.scenix.tv.core.Item
import com.scenix.tv.core.LetterPad
import com.scenix.tv.core.Screens
import com.scenix.tv.core.TvKeypad
import com.scenix.tv.core.Views
import com.scenix.tv.sdk.ThemeScreenContract

/**
 * Native search: the hub's own index reached through one keyboard, with no WebView in between.
 *
 * One keyboard model serves this page (template.search): a remote-only set types on the single
 * on-screen keypad — the query plate is a read-out whose OK opens that keypad — while touch hardware
 * raises the OS keyboard. Exactly one is ever on screen; the letter grid that used to stand beside
 * the keypad is gone. A search request goes out after a short pause, never on every key, and a stale
 * answer (the viewer kept typing) is dropped by generation.
 */
class SearchActivity : Activity(), PhoneRemote.TextTarget {

    private lateinit var app: AppContext
    private lateinit var profileId: String
    private lateinit var queryView: TextView
    private lateinit var status: TextView
    private lateinit var results: RecyclerView
    private lateinit var gridManager: GridLayoutManager
    private lateinit var resultHeading: TextView
    private lateinit var emptyResults: TextView
    private lateinit var recentSearches: LinearLayout
    /** The pack's shared query buffer and field grammar — see [LetterPad]. No plates are mounted here. */
    private lateinit var pad: LetterPad
    /** The focusable query surface on screen: the read-out plate on a remote, the real field on touch. */
    private lateinit var queryShell: View
    private val api by lazy { BrowseApi(applicationContext, (application as ScenixApp).prefs) }
    private val handler = Handler(Looper.getMainLooper())
    /** One buffer for every writer — keypad, OS keyboard, phone, deep link — not a copy per surface. */
    private val query: StringBuilder get() = pad.query
    private var searchGen = 0
    private var completedQuery: String? = null
    /** This screen's own view tree, so a Back press can tell the shared keypad from the page. */
    private lateinit var contentRoot: View
    /** A thin first answer is retried once; the pending retry is kept here so typing can cancel it. */
    private var retrySearch: Runnable? = null

    /**
     * Whether this device is remote-only, resolved from the search template's own keyboard model
     * (template.search → keyboard): a touch screen is a pad or phone and raises the OS keyboard, a
     * remote-only set raises the single on-screen keypad. Exactly one of the two is ever mounted —
     * never stacked, which is what the old letter grid beside the keypad sheet amounted to. A device
     * class the contract names nowhere keeps the keypad, because a remote-only set is the floor this
     * page is built for.
     */
    private val remoteTarget: Boolean by lazy {
        val klass = if (packageManager.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN)) "phone" else "tv"
        val onScreen = runCatching {
            ThemeScreenContract.search.presentation.getJSONObject("keyboard")
                .getJSONObject("on-screen").getJSONArray("for")
        }.getOrNull()
        val onScreenServes = onScreen != null && (0 until onScreen.length()).any { onScreen.optString(it) == klass }
        klass == "tv" || onScreenServes
    }

    private val searchNow = Runnable { runSearch() }

    /** Placeholder poster cards shown while a search is running, not a blank page. */
    private var skeletonGrid: LinearLayout? = null

    /** Text standing directly on the pack's wall (Glass draws a dark wall ink over its light wash). */
    private val wallInk get() = app.theme.colorOr("wallInk", app.theme.ink)
    private val wallInk2 get() = app.theme.colorOr("wallInk2", app.theme.ink2)
    private val wallFaint get() = app.theme.colorOr("wallInk2", app.theme.ink3)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        app = (application as ScenixApp).ctx
        profileId = intent?.getStringExtra(EXTRA_PROFILE).orEmpty()
        if (profileId.isBlank()) { finish(); return }
        // A phone can hand a finished query to the television's search, so the owner types on a
        // real keyboard instead of stepping through the on-screen keypad.
        val seededQuery = intent?.getStringExtra(EXTRA_QUERY).orEmpty().trim()

        // Built first: the query field and this screen's debounce hang off it, and an edit anywhere —
        // the keypad, the OS keyboard, a phone — reports through the same path.
        pad = LetterPad(this, app, onChange = {
            renderQuery()
            scheduleSearch()
        }, plates = false)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            // The Glass pack's search stands on the same wall as every other screen; the
            // legacy flat page colour stays for the other packs.
            val ground = Screens.wall(app)
            if (ground != null) background = ground else setBackgroundColor(app.theme.bg)
        }
        root.addView(topBar(), LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(88f)))

        // One query surface, one keyboard. A remote-only device gets the read-out plate whose OK opens
        // the single on-screen keypad; touch hardware gets a real field whose tap raises the OS
        // keyboard. Both come from the same field grammar; this page only decides which one stands.
        queryView = if (remoteTarget) pad.newQueryField(this) else touchField()
        queryShell = if (remoteTarget) pad.queryShell(this, queryView, { openKeypad() }) else queryView
        root.addView(queryShell, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, app.theme.px(78f)
        ).apply {
            leftMargin = app.theme.gutter
            rightMargin = app.theme.gutter
            topMargin = app.theme.px(18f)
        })

        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(app.theme.gutter, 0, app.theme.gutter, app.theme.px(32f))
        }
        // No letter grid beside the results any more: the one keyboard is the whole typing surface.
        content.addView(resultsPane(), LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f
        ))
        root.addView(content, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f).apply {
            topMargin = app.theme.px(20f)
        })

        setContentView(root)
        contentRoot = root

        Motion.enter(app.theme, root)
        if (seededQuery.isNotBlank()) {
            query.append(seededQuery.take(LetterPad.MAX_QUERY))
            scheduleSearch()
        } else {
            renderRecents()
        }
        renderQuery()
        queryShell.postDelayed({
            if (!isFinishing && !isDestroyed) queryShell.requestFocus()
        }, 120)
    }

    private fun topBar(): View {
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(app.theme.gutter, 0, app.theme.gutter, 0)
            setBackgroundColor(app.theme.surface)
        }
        val back = Views.text(app, "li", 26f, app.theme.ink, "‹", bold = true, gravity = Gravity.CENTER)
        back.setPadding(app.theme.px(16f), app.theme.px(6f), app.theme.px(16f), app.theme.px(6f))
        back.isFocusable = true
        back.isClickable = true
        back.setOnClickListener { finish() }
        Focus.attach(back, back, app, app.theme.px(10f), scale = false, elevate = false)
        bar.addView(back, LinearLayout.LayoutParams(app.theme.px(56f), app.theme.px(50f)))

        val title = Views.text(app, "li", 26f, app.theme.ink, "Search", bold = true)
        title.setPadding(app.theme.px(20f), 0, 0, 0)
        bar.addView(title)
        bar.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
        status = Views.text(app, "meta", 19f, app.theme.ink2, "Type a title", maxLines = 1)
        bar.addView(status)
        return bar
    }

    private fun resultsPane(): View {
        val pane = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, 0, 0, 0)
        }
        resultHeading = Views.text(app, "li", 26f, wallInk, "Search the catalogue", bold = true)
        resultHeading.setPadding(0, 0, 0, app.theme.px(12f))
        pane.addView(resultHeading)
        val resultHost = FrameLayout(this)
        gridManager = GridLayoutManager(this@SearchActivity, 4)
        results = RecyclerView(this).apply {
            layoutManager = gridManager
            setHasFixedSize(true)
            itemAnimator = null
            clipToPadding = false
            clipChildren = false
            visibility = View.INVISIBLE
            // The focused tile's glass slab steps out while the grid moves and returns when it
            // settles (GlassKit.slabScrolling).
            addOnScrollListener(object : RecyclerView.OnScrollListener() {
                override fun onScrollStateChanged(rv: RecyclerView, state: Int) {
                    GlassKit.slabScrolling(rv, app, state != RecyclerView.SCROLL_STATE_IDLE)
                }
            })
            // Calculate columns from the available width so cards never overlap.
            // Increased spacing for a less crowded, Netflix-like grid.
            addOnLayoutChangeListener { _, _, _, w, _, _, _, _, _ ->
                if (w <= 0) return@addOnLayoutChangeListener
                val cols = (w / (app.theme.px(230f) + app.theme.px(32f))).coerceAtLeast(1)
                if (gridManager.spanCount != cols) gridManager.spanCount = cols
            }
        }
        resultHost.addView(results, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))
        emptyResults = Views.text(app, "sub", 22f, wallFaint,
            if (remoteTarget) "Press OK on the field to type a title" else "Type a title to search",
            gravity = Gravity.CENTER, maxLines = 2)
        emptyResults.setPadding(app.theme.px(32f), 0, app.theme.px(32f), 0)
        resultHost.addView(emptyResults, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))
        recentSearches = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
        }
        resultHost.addView(recentSearches, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
        ))
        pane.addView(resultHost, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        return pane
    }

    /**
     * A phone typed (or dictated) these letters. They join the query exactly the way the on-screen
     * keyboard's presses do — the same debounce, the same generation guard — instead of restarting
     * the search from scratch.
     */
    override fun onRemoteText(text: String): Boolean {
        pad.appendText(text)
        return true
    }

    private fun renderQuery() {
        if (!remoteTarget) {
            // The OS keyboard owns what is typed here; repaint only what arrived from elsewhere
            // (a recents tap, the phone, a deep link) so the field never fights the user's cursor.
            val wanted = query.toString()
            if (queryView.text?.toString().orEmpty() != wanted) queryView.setText(wanted)
            return
        }
        if (query.isEmpty()) {
            queryView.text = "Type a title…"
            queryView.setTextColor(wallFaint)
        } else {
            queryView.text = query.toString() + "▌"
            queryView.setTextColor(wallInk)
        }
    }

    /**
     * The touch variant of the query surface (template.search gives touch hardware the OS keyboard):
     * a real field, so a tap raises the system keyboard and the page simply resizes beneath it. What
     * the field holds is the same one buffer every writer uses — the keypad, a phone, a deep link —
     * so every edit still reports through the one path above.
     */
    private fun touchField(): EditText = EditText(this).apply {
        isSingleLine = true
        setTextColor(wallInk)
        setHintTextColor(wallFaint)
        setHint("Type a title…")
        background = Views.rounded(app.theme.surface2, app.theme.radius("field", 14f))
        setPadding(app.theme.px(24f), 0, app.theme.px(24f), 0)
        setTextSize(TypedValue.COMPLEX_UNIT_PX, app.theme.px(38f).toFloat())
        showSoftInputOnFocus = true
        imeOptions = EditorInfo.IME_ACTION_SEARCH
        setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEARCH || actionId == EditorInfo.IME_ACTION_DONE) {
                // The field submits: flush the debounced search now instead of waiting out the pause.
                handler.removeCallbacks(searchNow)
                runSearch()
                true
            } else {
                false
            }
        }
        addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) { pad.setQuery(s?.toString().orEmpty()) }
        })
    }

    /**
     * The single on-screen keypad this screen owns (template.search keyboard.on-screen): the query
     * plate's OK opens it, the D-pad walks its keys and OK presses one key, BACK closes it and leaves
     * the query underneath untouched. No firmware keyboard is ever raised over the page.
     */
    private fun openKeypad() {
        TvKeypad.prompt(this, app, "Search", query.toString()) { text ->
            pad.setQuery(text.trim())
        }
    }

    /**
     * Poster-shaped placeholder cards shown while the hub is thinking, not a blank page.
     * Netflix-style skeleton: muted rectangular plates in a grid that breathe softly.
     */
    private fun showSearchSkeleton() {
        if (skeletonGrid != null) return
        val pane = results.parent as? View ?: return
        val host = pane.parent as? FrameLayout ?: return
        val theme = app.theme
        val cardW = theme.px(200f)
        val cardH = theme.px(290f)
        val cols = 3
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            alpha = 0.35f
        }
        for (row in 0 until 2) {
            val rail = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            for (col in 0 until cols) {
                val card = View(this).apply {
                    background = Views.rounded(theme.surface2, theme.radius("card", 6f))
                }
                rail.addView(card, LinearLayout.LayoutParams(cardW, cardH).apply {
                    marginEnd = theme.px(20f)
                    marginStart = if (col == 0) 0 else theme.px(20f)
                })
            }
            box.addView(rail, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = theme.px(24f) })
        }
        skeletonGrid = box
        host.addView(box, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ))
        // Soft breathing animation on the skeleton.
        box.animate().alpha(0.15f).setDuration(800).withEndAction(object : Runnable {
            override fun run() {
                if (skeletonGrid !== box || isFinishing || isDestroyed) return
                box.animate().alpha(0.35f).setDuration(800).withEndAction(this).start()
            }
        }).start()
    }

    /** Remove the skeleton overlay when real results arrive. */
    private fun hideSearchSkeleton() {
        skeletonGrid?.let {
            it.animate().alpha(0f).setDuration(200).withEndAction {
                (it.parent as? ViewGroup)?.removeView(it)
            }.start()
            skeletonGrid = null
        }
    }

    /**
     * True while the shared keypad holds the remote. Its sheet is added to the window outside this
     * screen's view tree, so a focus chain that walks past [contentRoot] means the page does not own
     * the next key — Back belongs to the sheet, not to the query below it.
     */
    private fun keypadHasRemote(): Boolean {
        if (!::contentRoot.isInitialized) return false
        var view: View? = currentFocus
        while (view != null && view !== contentRoot) {
            val parent = view.parent
            if (parent !is View) return true
            view = parent
        }
        return false
    }

    private fun scheduleSearch() {
        handler.removeCallbacks(searchNow)
        // A pending quiet retry belongs to the old letters; the new ones will run their own search.
        retrySearch?.let { handler.removeCallbacks(it) }
        retrySearch = null
        searchGen++
        completedQuery = null
        val q = query.toString().trim()
        recentSearches.visibility = View.GONE
        if (q.length < 2) {
            results.adapter = null
            results.visibility = View.INVISIBLE
            emptyResults.visibility = View.VISIBLE
            resultHeading.text = "Search the catalogue"
            emptyResults.text = if (q.isEmpty())
                if (remoteTarget) "Press OK on the field to type a title" else "Type a title to search"
            else "One more character to search"
            status.text = if (q.isEmpty()) "Type a title" else "One more character…"
            if (q.isEmpty()) renderRecents()
            return
        }
        resultHeading.text = "Results"
        emptyResults.visibility = View.VISIBLE
        emptyResults.text = "Searching…"
        results.visibility = View.INVISIBLE
        status.text = "Searching…"
        handler.postDelayed(searchNow, 320)
    }

    private fun runSearch(queryText: String = query.toString().trim(), attempt: Int = 1) {
        val q = queryText
        if (q.length < 2) return
        val gen = ++searchGen
        // Show skeleton placeholders while waiting for the hub to answer.
        showSearchSkeleton()
        api.search(profileId, q) { answered, error ->
            if (gen != searchGen || isFinishing || isDestroyed) return@search
            val items = answered ?: emptyList()
            // The hub client answers a failed request with an empty list and the reason beside it, so
            // an empty list alone cannot say "nothing matches". Reading it that way left this screen
            // showing an empty grid under "Nothing found" when the hub had never been asked anything —
            // the viewer's "search shows nothing". Show the hub's own words, and say what to do next.
            if (error != null) {
                hideSearchSkeleton()
                results.adapter = null
                results.visibility = View.INVISIBLE
                emptyResults.visibility = View.VISIBLE
                emptyResults.text = "The hub did not answer this search. Ask it again."
                status.text = error
                return@search
            }
            if (items.isEmpty() && attempt == 1) {
                // A hub that has just woken answers the first search before its source catalogues have
                // filled, and that thin answer used to be the last word on screen. One quiet retry is
                // what the shelves and the detail page already do for the same race.
                status.text = "Searching…"
                val retry = Runnable {
                    retrySearch = null
                    if (!isFinishing && !isDestroyed && query.toString().trim() == q) runSearch(q, 2)
                }
                retrySearch = retry
                handler.postDelayed(retry, 900)
                return@search
            }
            completedQuery = q
            hideSearchSkeleton()
            status.text = when {
                items.isEmpty() -> "Nothing found for \"$q\""
                items.size == 1 -> "1 title"
                else -> "${items.size} titles"
            }
            if (items.isEmpty()) {
                // An empty result set still needs a sentence in the pane: an invisible grid over the
                // pack's wall reads as a broken page, not as a library with nothing of that name.
                results.adapter = null
                results.visibility = View.INVISIBLE
                emptyResults.visibility = View.VISIBLE
                emptyResults.text = "Nothing in this library answers \"$q\""
            } else {
                results.adapter = ResultAdapter(items)
                results.visibility = View.VISIBLE
                emptyResults.visibility = View.GONE
            }
        }
    }

    private fun open(item: Item) {
        rememberCurrentSearch()
        startActivity(
            Intent(this, DetailActivity::class.java)
                .putExtra(DetailActivity.EXTRA_PROFILE, profileId)
                .putExtra(DetailActivity.EXTRA_IDENTITY, item.identity)
        )
    }

    private fun rememberCurrentSearch() {
        val text = completedQuery ?: return
        if (text == query.toString().trim()) app.prefs.rememberSearch(profileId, text)
    }

    private fun renderRecents() {
        recentSearches.removeAllViews()
        val recent = app.prefs.recentSearches(profileId)
        recentSearches.visibility = if (recent.isEmpty()) View.GONE else View.VISIBLE
        emptyResults.visibility = if (recent.isEmpty()) View.VISIBLE else View.GONE
        resultHeading.text = if (recent.isEmpty()) "Search the catalogue" else "Recent searches"
        if (recent.isEmpty()) return

        fun add(label: String, action: () -> Unit) {
            val row = Screens.row(this, app, label, "", "", chevron = false, onClick = action)
            recentSearches.addView(row, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = app.theme.px(8f) })
        }
        for (term in recent) add(term) { pad.setQuery(term) }
        add("Clear search history") {
            app.prefs.clearRecentSearches(profileId)
            queryShell.requestFocus()
            renderRecents()
        }
    }

    override fun onStop() {
        if (::profileId.isInitialized && ::pad.isInitialized) rememberCurrentSearch()
        super.onStop()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (CardActionSheet.isOpen()) {
            if (event.keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
                CardActionSheet.close()
                return true
            }
            return super.dispatchKeyEvent(event)
        }
        if (event.keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_DOWN) {
            // While the shared keypad is up, Back closes the sheet; it must not also clear the query
            // underneath, which would leave a dismissed keyboard and an emptied search.
            if (!keypadHasRemote() && query.isNotEmpty()) {
                rememberCurrentSearch()
                pad.setQuery("")
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    private inner class ResultAdapter(private val items: List<Item>) : RecyclerView.Adapter<ResultHolder>() {
        private val theme = app.theme
        private val cardW = theme.px(230f)
        private val cardH = theme.px(345f)

        override fun getItemCount(): Int = items.size

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ResultHolder {
            val card = FrameLayout(this@SearchActivity).apply {
                layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, cardH).apply {
                    // Generous margins so posters breathe and the focused lockup's halo is never clipped.
                    marginEnd = theme.px(28f)
                    bottomMargin = theme.px(44f)
                }
                isFocusable = true
                isClickable = true
                clipChildren = false
            }
            val glowPad = theme.focusGlowInset
            val ringOn = View(this@SearchActivity)
            card.addView(ringOn, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT,
            ).apply {
                leftMargin = -glowPad; topMargin = -glowPad; rightMargin = -glowPad; bottomMargin = -glowPad
            })
            val art = ImageView(this@SearchActivity).apply {
                scaleType = ImageView.ScaleType.CENTER_CROP
                setBackgroundColor(theme.surface2)
                clipToOutline = true
                outlineProvider = object : android.view.ViewOutlineProvider() {
                    override fun getOutline(v: View, outline: android.graphics.Outline) {
                        outline.setRoundRect(0, 0, v.width, v.height, theme.radius("card", 6f).toFloat())
                    }
                }
            }
            card.addView(art, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            card.addView(View(this@SearchActivity).apply {
                background = GradientDrawable(
                    GradientDrawable.Orientation.BOTTOM_TOP,
                    intArrayOf(Color.argb(230, 0, 0, 0), Color.TRANSPARENT),
                )
            }, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, theme.px(100f)).apply { gravity = Gravity.BOTTOM })
            val name = Views.text(app, "caption", 18f, theme.ink, "", bold = true, maxLines = 2)
            name.setPadding(theme.px(10f), 0, theme.px(10f), theme.px(8f))
            card.addView(name, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                gravity = Gravity.BOTTOM
            })
            val logo = ImageView(this@SearchActivity).apply {
                scaleType = ImageView.ScaleType.FIT_CENTER
                visibility = View.GONE
            }
            card.addView(logo, FrameLayout.LayoutParams(cardW - theme.px(24f), theme.px(64f)).apply {
                gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                bottomMargin = theme.px(8f)
            })
            val badge = Views.text(app, "meta", 12f, Color.WHITE, "", bold = true, maxLines = 1)
            badge.setPadding(theme.px(7f), theme.px(3f), theme.px(7f), theme.px(3f))
            badge.background = Views.rounded(Color.argb(185, 8, 8, 8), theme.px(5f))
            card.addView(badge, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                gravity = Gravity.TOP or Gravity.START
                leftMargin = theme.px(8f); topMargin = theme.px(8f)
            })
            Focus.attach(card, ringOn, app, theme.radius("card", 6f), animateScale = false,
                elevate = false, glowInset = glowPad)
            GlassKit.onGlassFocus(card, art, app, theme.radius("card", 6f))
            return ResultHolder(card, art, name, logo, badge)
        }

        override fun onBindViewHolder(holder: ResultHolder, position: Int) {
            val item = items[position]
            holder.itemView.contentDescription = CardActions.announcement(app, profileId, item, buildString {
                append(item.title)
                if (item.year > 0) append(", ").append(item.year)
                if (item.match > 0) append(", ").append(item.match).append("% match")
                append(", open details")
            })
            holder.name.text = item.title
            holder.name.visibility = View.VISIBLE
            holder.logo.visibility = View.GONE
            val facts = ArrayList<String>()
            // Search results are deliberately terse in scene packs, while cinema/console packs
            // put a compact status badge over the art. Keep that policy in the pack so a new
            // theme does not need another id check here.
            if (theme.packString("searchBadges", "show") == "show") {
                if (item.isNew) facts.add("NEW")
                if (item.match > 0) facts.add("${item.match}%")
            }
            holder.badge.text = facts.joinToString(" · ")
            holder.badge.visibility = if (facts.isEmpty()) View.GONE else View.VISIBLE
            // A source that stores its own art hands back a hub-relative path, and the image loader has
            // no base to resolve it against — the tile then stays blank while the row is really there.
            // Every other screen absolutizes first, so the search grid does too.
            val art = item.poster ?: item.backdrop
            BrowseImages.load(holder.art, if (art.isNullOrBlank()) null else api.absolute(art), cardW)
            if (!item.logo.isNullOrBlank()) {
                holder.logo.visibility = View.VISIBLE
                BrowseImages.load(holder.logo, api.absolute(item.logo ?: ""), cardW) { ok ->
                    holder.logo.visibility = if (ok) View.VISIBLE else View.GONE
                    holder.name.visibility = if (ok) View.GONE else View.VISIBLE
                }
            }
            holder.itemView.setOnClickListener { open(item) }
            // The same hold the home shelves answer: it opens the choice sheet, and the viewer's OK
            // on a row is what joins or leaves the profile's list.
            holder.itemView.isLongClickable = !item.isLive()
            holder.itemView.setOnLongClickListener {
                CardActions.holdSheet(this@SearchActivity, app, api, profileId, item,
                    canDismissContinue = false)
                true
            }
        }
    }

    override fun onBackPressed() {
        // The hold sheet owns the page while it is up; Back closes it rather than leaving the search.
        if (CardActionSheet.isOpen()) {
            CardActionSheet.close()
            return
        }
        super.onBackPressed()
    }

    private inner class ResultHolder(
        view: View, val art: ImageView, val name: TextView,
        val logo: ImageView, val badge: TextView,
    ) : RecyclerView.ViewHolder(view)

    companion object {
        const val EXTRA_PROFILE = "profile"
        /** A query typed on the paired phone, so the TV opens with the search already running. */
        const val EXTRA_QUERY = "query"
    }
}
