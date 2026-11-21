package com.scenix.tv.core

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.net.URI
import java.util.Collections
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** One hub this TV can talk to, and the name the owner gave it. The name is what a person reads. */
data class HubAddress(val url: String, val name: String) {
    /** What to show when the hub announced no name: its host, which is still recognisable. */
    fun display(): String = name.ifBlank { runCatching { java.net.URI(url).host }.getOrNull() ?: url }
}

/**
 * The client half of pairing: ask the local network who is a
 * Scenix hub, and list the answers by name.
 *
 * The hub answers an SSDP `M-SEARCH` for [SSDP_TARGET] over UDP 1900 with:
 *   LOCATION:  the address its `/app/v1` contract is served from — `http://<hub-host>:8788/`
 *   X-Scenix-Name: the name the owner typed when they installed the hub (optional)
 * `SERVER:` is used as a last resort so a hub that names itself some other way still shows up as
 * something other than an address.
 *
 * Two things make this work on a TV rather than only on a emulator: the multicast lock (Android
 * drops group traffic on Wi-Fi unless a client holds it) and a second copy of the search sent as a
 * limited broadcast, because some firmwares do not forward the group address to their own clients.
 *
 * Neither of those is enough on its own, and on at least one real household it found nothing while
 * the hub was up and reachable. Measured there, from a laptop on the same /24, against a hub whose
 * `/healthz` answered instantly and whose `ss -lunp` showed node bound to `0.0.0.0:1900`:
 *   M-SEARCH → 239.255.255.250:1900  2 replies, both from the router's UPnP stack, 0 from the hub
 *   M-SEARCH → 192.168.0.255:1900    4 replies, all from that router,           0 from the hub
 *   M-SEARCH → 255.255.255.255:1900  4 replies, all from that router,           0 from the hub
 *   M-SEARCH → the hub box:1900     0 replies (direct unicast to the hub box)
 * and the hub's own counter, which is incremented inside its reply path, stayed at
 * `discovery.answered = 0` across every one of those probes — the request never reached the socket.
 * A plain datagram on udp/19000 arrived no better, while tcp/8788 to the same box was fine, so the
 * network drops inbound UDP rather than the hub forgetting to answer. On a Sony BRAVIA the same
 * search additionally has to survive Wi-Fi multicast delivery, which several firmwares do not do at
 * all for their own clients.
 *
 * So the announcement is treated as one source of candidates rather than the only one. Alongside it,
 * every address this TV already knows — typed into HUB ADDRESS, selected once, remembered as the last
 * one that worked, or found before — and a bounded sweep of the /24 this television is standing on are
 * asked the one question the app already trusts: does `/healthz` name itself as a Scenix hub
 * ([HubProbe]). Nothing here invents a second handshake, and nothing here names a machine: the group
 * address and port are protocol constants, the sweep is derived from the interface the TV is actually
 * using, and every address in an answer came from the network or from what the viewer typed.
 */
object HubDiscovery {

    private const val TAG = "ScenixDiscover"

    /** The SSDP group address and port — protocol constants, not a household value. */
    private const val GROUP = "239.255.255.250"
    private const val PORT = 1900

    /** Header a hub uses to carry the owner's name for itself. Absent means "no name given". */
    private const val NAME_HEADER = "X-Scenix-Name"

    /**
     * How an already-known address is probed. Measured against a loaded hub, `GET /healthz` took
     * 855 ms cold and 16–80 ms warm for 11 kB of status, so an address a person already wrote down
     * gets the long window: making them search twice because the hub was busy answering for another
     * screen is the failure this whole path exists to avoid.
     */
    private const val KNOWN_PROBE_MS = 2_500

    /**
     * A /24 sweep costs one connect per address, and most addresses answer nothing at all: a closed port
     * fails in well under a millisecond on a LAN, so the window only ever pays for the addresses where
     * something is actually listening. It must therefore be long enough to read a real hub's report.
     * Measured on 2026-11-21 against the household hub (the box at `:8788`, whose `/healthz` carries
     * 794 live-channel health entries): a 350 ms window judged it dead — the TCP connect succeeded, the
     * body simply had not finished arriving — while the same URL answered in full when asked by hand a
     * second later. A quiet network pays nothing extra for this; a loaded hub stops looking broken.
     */
    private const val SWEEP_PROBE_MS = 900

    /** The whole sweep's end date. 253 addresses at 48 at a time finishes in ~2 s on a warm table. */
    private const val SWEEP_BUDGET_MS = 2_000L

    /** 48 concurrent health asks: enough to finish a /24 inside its budget, small enough that a TV
     *  still paints the rows as they arrive instead of blocking on the sweep. */
    private const val PROBE_CONCURRENCY = 48

    @Volatile private var running = false
    private val main = Handler(Looper.getMainLooper())

    /** One search in flight at a time; a second call while scanning is dropped. */
    fun isScanning(): Boolean = running

    /**
     * Send the search, listen for [timeoutMs], answer on the main thread with what answered.
     * An empty list is an honest answer: no hub is announcing itself here.
     */
    fun scan(context: Context, target: String, timeoutMs: Int, onResult: (List<HubAddress>) -> Unit) {
        scan(context, target, timeoutMs, emptyList(), null, onResult)
    }

    /**
     * The same search with the two additions the network above needs:
     *  - [seeds]: addresses worth probing without waiting for an announcement — whatever is sitting in
     *    the HUB ADDRESS field right now, plus whatever this TV has paired before. They are probed
     *    first, so the address a person can already see on screen never depends on UDP arriving.
     *  - [onFound]: each hub as it is confirmed, on the main thread, so a page paints rows while the
     *    rest of the sweep is still running instead of showing nothing until every probe has answered.
     *
     * [onResult] still fires once with the complete list, which is what keeps the existing callers and
     * the scan generation/watchdog logic working unchanged.
     */
    fun scan(
        context: Context,
        target: String,
        timeoutMs: Int,
        seeds: List<String>,
        onFound: ((HubAddress) -> Unit)? = null,
        onResult: (List<HubAddress>) -> Unit,
    ) {
        if (running) {
            onResult(emptyList())
            return
        }
        running = true
        val app = context.applicationContext
        Thread({
            val found = try { search(app, target, timeoutMs, seeds, onFound) } catch (t: Throwable) {
                Log.w(TAG, "LAN search failed", t); emptyList()
            }
            Log.i(TAG, "LAN search found ${found.size} hub(s)")
            main.post {
                running = false
                onResult(found)
            }
        }, "scenix-discover").apply { isDaemon = true }.start()
    }

    /** Blocking: the search, then the listen window. Runs off the main thread. */
    private fun search(
        app: Context,
        target: String,
        timeoutMs: Int,
        seeds: List<String>,
        onFound: ((HubAddress) -> Unit)?,
    ): List<HubAddress> {
        // Ordered, and kept ordered: the address a viewer can read on the screen is answered and
        // painted before an anonymous sweep of 250 neighbours can add anything.
        val out = LinkedHashMap<String, HubAddress>()
        fun accept(hub: HubAddress) {
            if (hub.url.isEmpty()) return
            val held = out[hub.url]
            // A name is worth more than a probe: an announcement that carried one upgrades an entry the
            // sweep had already confirmed by address alone.
            if (held == null) {
                out[hub.url] = hub
                onFound?.let { cb -> main.post { cb(hub) } }
            } else if (held.name.isBlank() && hub.name.isNotBlank()) {
                out[hub.url] = HubAddress(hub.url, hub.name)
                onFound?.let { cb -> main.post { cb(out.getValue(hub.url)) } }
            }
        }

        // The listen window runs beside the probes rather than before them. Where UDP never arrives it
        // is pure dead time, and where it does arrive it must not hold up an answer this TV can get by
        // asking directly. The multicast lock lives inside [announce], around both send and receive.
        val announced = java.util.concurrent.atomic.AtomicReference(emptyList<HubAddress>())
        val listener = Thread({
            announced.set(try { announce(app, target, timeoutMs) } catch (t: Throwable) {
                Log.w(TAG, "search aborted: ${t.message}"); emptyList()
            })
        }, "scenix-ssdp").apply { isDaemon = true }
        // Started apart from its construction so the handle stays a Thread: [join] below is what bounds
        // the listen window, and `.apply{}.start()` would have left the expression as Unit.
        listener.start()

        val known = knownCandidates(app, seeds)
        probeAll(known, KNOWN_PROBE_MS, KNOWN_PROBE_MS.toLong() + 500L).forEach(::accept)

        val swept = sweepCandidates(known)
        // One port's sweep fits its budget; a second remembered port is a second sweep, and a hub on
        // a non-default port must not be missed because the first port's neighbours used the time.
        val ports = swept.mapNotNull { runCatching { URI(it.url).port }.getOrNull()?.takeIf { p -> p > 0 } }
            .distinct().size.coerceAtLeast(1)
        probeAll(swept, SWEEP_PROBE_MS, SWEEP_BUDGET_MS * ports).forEach(::accept)

        // Close the announcement out within its own window; a listener stuck in receive cannot be
        // allowed to hold the whole search past the page's watchdog.
        listener.join(timeoutMs + 1_500L)
        val already = out.keys
        val fromAnnounce = announced.get().filter { it.url !in already }
        if (fromAnnounce.isNotEmpty()) probeAll(fromAnnounce, KNOWN_PROBE_MS, 1_500L).forEach(::accept)
        if (out.isEmpty()) {
            // The number that gets read out loud is "found 0 hub(s)". Say what was actually asked, so a
            // quiet network can be told apart from a search that never left the television.
            Log.i(
                TAG,
                "asked ${known.size} known + ${swept.size} local addresses, " +
                    "${announced.get().size} announced itself, none answered as a Hub",
            )
        }
        return out.values.toList()
    }

    /**
     * Addresses this TV already has a reason to try, in trusted order: what the viewer is looking at in
     * the field, what was selected before, what last worked, and everything found on an earlier search.
     * The remembered ones are taken straight from [Prefs] so both entry points — the pairing page and
     * the watcher's first-run pass — get the same honesty without either caller having to remember to
     * pass them.
     */
    private fun knownCandidates(app: Context, seeds: List<String>): List<HubAddress> {
        val prefs = Prefs(app)
        val out = LinkedHashMap<String, HubAddress>()
        fun add(raw: String?, name: String = "") {
            val url = normalise(raw ?: return) ?: return
            val held = out[url]
            if (held == null || (held.name.isBlank() && name.isNotBlank())) out[url] = HubAddress(url, name)
        }
        seeds.forEach { add(it) }
        add(prefs.hubUrl(""))
        add(prefs.hubLastWorking())
        for (hub in prefs.discoveredHubs()) add(hub.url, hub.name)
        return out.values.toList()
    }

    /**
     * Every address on this television's own /24 that could be serving a hub, lowest host number first.
     * The prefix comes off the interface the TV is actually using, so nothing about this household is
     * baked in; ascending order matters because [probeAll] starts tasks in list order, and a hub given
     * a low or reserved lease is answered in the first wave rather than at the end of the budget.
     *
     * The port list is not just the product default. A Hub may legitimately be run anywhere — `PORT=`
     * is an operator's choice — and the address this TV already paired with carries that choice with it.
     * Measured in this household on 2026-11-21, when the hub box took a new DHCP lease: asking all 253
     * neighbours on `:8788` while the hub was answering `/healthz` on `:8793` produced "found 0 hub(s)"
     * and a dead-looking app, even though the hub was one room away. So every port this TV has already
     * been told about is swept beside the default one.
     */
    private fun sweepCandidates(known: List<HubAddress>): List<HubAddress> {
        val alreadyProbed = known.map { it.url }.toSet()
        val ours = LinkedHashSet<String>()
        val prefixes = LinkedHashSet<String>()
        try {
            for (nif in Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp || nif.isLoopback) continue
                for (addr in Collections.list(nif.inetAddresses)) {
                    val v4 = addr as? Inet4Address ?: continue
                    if (v4.isLoopbackAddress || v4.isLinkLocalAddress) continue
                    val bytes = v4.address
                    if (bytes.size != 4) continue
                    ours += v4.hostAddress.orEmpty()
                    prefixes += "${bytes[0].toInt() and 0xff}.${bytes[1].toInt() and 0xff}.${bytes[2].toInt() and 0xff}"
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "no local /24 to sweep: ${t.message}")
            return emptyList()
        }
        val ports = LinkedHashSet<Int>()
        ports += PhonePairing.HUB_PORT
        for (hub in known) URI(hub.url).let { if (it.port > 0) ports += it.port }
        val out = ArrayList<HubAddress>()
        for (prefix in prefixes) {
            for (host in 1..254) {
                // The TV's own address is its standalone server, not a hub; and an address already
                // asked with the long window must not be asked twice.
                if ("$prefix.$host" in ours) continue
                for (port in ports) {
                    val url = "http://$prefix.$host:$port"
                    if (url in alreadyProbed) continue
                    out.add(HubAddress(url, ""))
                }
            }
        }
        return out
    }

    /**
     * Ask every candidate the one question that counts, in parallel, and stop asking at [budgetMs]
     * whatever is left over. [Executors.invokeAll] with a timeout cancels what has not finished, which
     * is what keeps a /24 of quiet addresses from stretching into minutes on a cold ARP table — the
     * same sweep measured 0.6–1.2 s warm and past 3 s cold. Results keep the order they were asked in.
     */
    private fun probeAll(candidates: List<HubAddress>, probeTimeoutMs: Int, budgetMs: Long): List<HubAddress> {
        if (candidates.isEmpty()) return emptyList()
        val pool = Executors.newFixedThreadPool(minOf(PROBE_CONCURRENCY, candidates.size))
        return try {
            pool.invokeAll(
                candidates.map { hub ->
                    Callable { if (HubProbe.healthy(hub.url, timeoutMs = probeTimeoutMs)) hub else null }
                },
                budgetMs,
                TimeUnit.MILLISECONDS,
            ).mapNotNull { f -> runCatching { if (f.isCancelled) null else f.get() }.getOrNull() }
        } finally {
            pool.shutdownNow()
        }
    }

    /**
     * The SSDP half: send the search twice as a group address and as a limited broadcast, and keep the
     * multicast lock across the sending and the listening — Android drops group traffic on Wi-Fi for a
     * client that does not hold it, and releasing before the listen window closes is what makes the
     * answers arrive as nothing at all. Returns every answer that carried a usable `LOCATION:`; each
     * one is still only a claim, so [probeAll] decides whether it is a hub.
     */
    private fun announce(app: Context, target: String, timeoutMs: Int): List<HubAddress> {
        val wifi = app.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        val lock = wifi?.createMulticastLock("scenix-hub-search")
        lock?.setReferenceCounted(true)
        val out = LinkedHashMap<String, HubAddress>()
        var socket: DatagramSocket? = null
        try {
            lock?.acquire()
            socket = DatagramSocket().apply {
                broadcast = true
                soTimeout = 500
            }
            val group = InetAddress.getByName(GROUP)
            val body = request(target).toByteArray(Charsets.UTF_8)
            var sent = 0
            val deadline = System.currentTimeMillis() + timeoutMs
            while (System.currentTimeMillis() < deadline) {
                if (sent < 2) {  // two copies, a second apart: one UDP packet on Wi-Fi is not a promise
                    socket.send(DatagramPacket(body, body.size, InetSocketAddress(group, PORT)))
                    socket.send(DatagramPacket(body, body.size, InetSocketAddress(InetAddress.getByName("255.255.255.255"), PORT)))
                    sent++
                }
                val buf = ByteArray(2048)
                val dp = DatagramPacket(buf, buf.size)
                try {
                    socket.receive(dp)
                } catch (e: SocketTimeoutException) {
                    continue
                }
                parse(String(dp.data, 0, dp.length, Charsets.UTF_8))?.let {
                    if (it.url.isNotEmpty()) out.putIfAbsent(it.url, it)
                }
            }
        } finally {
            socket?.close()
            try { lock?.release() } catch (t: Throwable) { /* already released */ }
        }
        return out.values.toList()
    }

    private fun request(target: String): String = buildString {
        append("M-SEARCH * HTTP/1.1\r\n")
        append("HOST: ").append(GROUP).append(':').append(PORT).append("\r\n")
        // `ssdp:discover` is the name the protocol actually defines. A responder that checks the header
        // instead of ignoring it drops a request carrying anything else, and a hub that never gets the
        // question can never answer it.
        append("MAN: \"ssdp:discover\"\r\n")
        append("MX: 1\r\n")
        append("ST: ").append(target).append("\r\n")
        append("USER-AGENT: Scenix/0.1 (Android TV)\r\n")
        append("\r\n")
    }

    /** Parse one reply. Any packet carrying a `LOCATION:` counts, so an unsolicited announce works too. */
    private fun parse(text: String): HubAddress? {
        var location: String? = null
        var name: String? = null
        var server: String? = null
        for (line in text.split("\r\n", "\n")) {
            val idx = line.indexOf(':')
            if (idx <= 0) continue
            val key = line.substring(0, idx).trim().lowercase()
            val value = line.substring(idx + 1).trim()
            if (value.isEmpty()) continue
            when (key) {
                "location" -> if (location == null) location = value
                "x-scenix-name" -> if (name == null) name = value
                "server" -> if (server == null) server = value
            }
        }
        val url = normalise(location ?: return null) ?: return null
        return HubAddress(url, (name ?: server ?: "").take(60))
    }

    /**
     * Accept `http://host:port/`, a bare `host:port`, and never anything but http(s). Public because a
     * typed address goes through the same door as an announced one: someone should be able to write
     * `host:8788` on the remote and get a hub.
     */
    fun normalise(raw: String?): String? {
        var u = raw?.trim()?.trimEnd('/') ?: return null
        if (u.isEmpty()) return null
        if (!u.startsWith("http://", true) && !u.startsWith("https://", true)) u = "http://$u"
        val uri = runCatching { java.net.URI(u) }.getOrNull() ?: return null
        val host = uri.host ?: return null
        if (host.isBlank()) return null
        val scheme = if (uri.scheme.equals("https", true)) "https" else "http"
        val port = if (uri.port > 0) ":${uri.port}" else ""
        return "$scheme://$host$port"
    }
}
