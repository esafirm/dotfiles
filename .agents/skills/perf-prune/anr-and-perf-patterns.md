# ANR & Performance Sweep Patterns

Reference checklist for `perf-prune`. Read alongside the ladder and
verification rules in `SKILL.md`. Grep hits are **leads, not findings** —
always trace callers, thread context, frequency, and lifecycle before rating.

---

## 1. ANR & Main-Thread Blocking

High-signal leads (verify they are reachable from main / UI / lifecycle entry points):

- **Explicit blocking waits:** `runBlocking`, `.await()` on blocking bridges,
  `CountDownLatch.await`, `Future.get`, `CompletableFuture.join`,
  `Thread.join`, `Thread.sleep`, `Semaphore.acquire`, `ConditionVariable.block`,
  `wait()`.
- **Synchronous disk / DB / preferences:**
  - First `getSharedPreferences(...).get*` blocks main until the XML file
    finishes loading from disk.
  - `SharedPreferences.Editor.apply()` writes async, **but** queues a pending
    fsync that `QueuedWork.waitToFinish()` flushes synchronously on
    `Activity.onPause`, `onStop`, and `Service.onStop` (classic hidden ANR on
    slow flash). `commit()` blocks immediately.
  - Room/SQLite `allowMainThreadQueries()`, synchronous DAO calls, file I/O
    (`File.exists`, `readText`, `readBytes`, `mkdirs`, `listFiles`,
    `FileInputStream`/`OutputStream`, zip/tar, protobuf/JSON parse of large
    payloads).
  - DataStore accessed via `runBlocking { dataStore.data.first() }`.
- **Locks & deadlocks:** `synchronized`, `ReentrantLock`, `Mutex` (when used
  with `runBlocking`), lazy `by lazy` (default `SYNCHRONIZED` mode — safe,
  but blocks main if a background thread is mid-init inside the initializer!),
  `synchronized` held across I/O, callbacks, or binder calls (priority
  inversion / AB-BA deadlock).
- **Hidden Binder / IPC stalls on main:**
  - `PackageManager` (`getPackageInfo`, `queryIntentActivities`,
    `getApplicationInfo`), `ActivityManager` (`getRunningAppProcesses`,
    `getMemoryInfo`), `ConnectivityManager`, `TelephonyManager`,
    `AccountManager`, `ClipboardManager`, `ContentResolver.query`,
    `KeyStore.getInstance`, `SharedPreferences` across processes.
  - `CookieManager.getInstance()`, `WebView` construction, `WebSettings` init
    (triggers Chromium/WebView package loading & Binder on main).
  - `MediaMetadataRetriever`, `MediaCodec`, `AudioManager` synchronous queries,
    `LocationManager.getLastKnownLocation`.
- **Component & OS deadlines:**
  - `BroadcastReceiver.onReceive`: ~10s foreground / ~60s background limit; check
    for synchronous work without `goAsync()` or handoff to `WorkManager`/worker.
  - `Service.onCreate` / `onStartCommand`: runs on main; verify
    `startForeground()` is called immediately without waiting on I/O, DI, or
    network.
  - `JobService.onStartJob` / `InputEvent` / `Choreographer` callbacks doing
    synchronous work.
- **Classloading, native, & reflection:** `System.loadLibrary`,
  `DexClassLoader`, broad classpath/annotation reflection, large enum/regex
  `<clinit>` blocks, heavy Gson/Moshi/Jackson reflection adapter setup on main.

## 2. Cold Start & Eager Initialization

- **`Application.attachBaseContext` & `onCreate`:** every SDK init, DI graph
  eager binding, file check, remote-config/feature-flag read, DB open, or
  logging/crash-reporting setup before first frame.
- **`ContentProvider`s (declared in merged manifest):** run *before*
  `Application.onCreate`. Check app-owned providers and third-party SDK
  auto-init providers. Check `androidx.startup.InitializationProvider` entries
  and dependency chains (one slow initializer drags the whole chain).
- **Splash / launcher `Activity.onCreate` / `onStart` / `onResume`:** blocking
  auth/session reads, synchronous deep-link parsing, inflating heavy layouts
  before needed, synchronous first-screen data fetches, `setKeepOnScreenCondition`
  stuck waiting on non-essential network/config.
- **DI eager singletons & multi-bindings:** `eager` / `init` blocks, startup
  sets (`Set<Initializable>` / `ApplicationListener`), constructors that do
  I/O, launch unbounded work, or build heavy graphs on the first injected call.
- **Late-but-still-startup:** work triggered on first `onResume`, first
  `LaunchedEffect`, or right after TTID that starves CPU/I/O while the user
  interacts (shows up as input-dispatch ANRs or terrible TTFD).

## 3. Jank, Compose & Rendering

- **Compose recomposition & phase reads:**
  - Reading high-frequency state (`LazyListState.firstVisibleItemScrollOffset`,
    `ScrollState.value`, animation `value`, pointer offset) inside composition
    instead of layout/draw lambdas (`offset { }`, `graphicsLayer { }`,
    `drawBehind`).
  - Missing `key` or `contentType` on `LazyColumn`/`LazyRow`/`LazyGrid` items.
  - Heavy work un-`remember`ed in composables: `.filter/.sorted/.map`, regex,
    `SimpleDateFormat`/`DateTimeFormatter`, `Json`, string formatting,
    `Brush`/`Path`/`Paint` creation in draw or composition.
  - Unstable parameters or lambdas triggering broad parent recompositions
    (verify with Compose compiler reports/metrics when available, not guesses).
  - `derivedStateOf` wrapping state that changes at the same rate (wasteful), or
    missing `derivedStateOf` on scroll-threshold booleans (stormy).
  - `BoxWithConstraints` / `SubcomposeLayout` / intrinsic measurements nested
    inside lazy items.
- **Classic Views & RecyclerView:**
  - Missing `DiffUtil` / calling `notifyDataSetChanged()`.
  - `onBindViewHolder` doing I/O, image decoding, date/regex parsing, or heavy
    allocation; missing recycled view pool or `setHasFixedSize`.
  - Deep nested `LinearLayout` with weights, `ConstraintLayout` chains
    thrashing measure passes, `requestLayout()` loops.
- **Graphics & bitmaps:**
  - `BitmapFactory.decode*` on main or without `inSampleSize` / target size.
  - Huge raster drawables in wrong density bucket or oversized vectors
    (VectorDrawable parsing/rasterization cost).
  - Unnecessary `saveLayer`, `alpha < 1` forcing offscreen layers, wide
    `RenderEffect`/blur, `LAYER_TYPE_SOFTWARE`, heavy shadows inside scrolling
    lists.
  - `Canvas` allocations inside `onDraw` / `drawBehind`.

## 4. Memory, Leaks & GC Pressure

- **Retained UI / Context refs:** `object`/singleton/companion holding
  `Activity`, `Fragment`, `View`, `Drawable`, or non-application `Context`;
  `Fragment` holding view/binding refs past `onDestroyView`.
- **Unremoved registrations:** listeners, callbacks, `ContentObserver`,
  `BroadcastReceiver`, `ConnectivityManager.NetworkCallback`,
  `OnGlobalLayoutListener`, `SensorEventListener`, `ActivityLifecycleCallbacks`
  without matching unregister on the symmetric lifecycle hook.
- **Coroutine & Rx leaks:** `GlobalScope`, hand-created `CoroutineScope` never
  cancelled, `Disposable`/`Subscription` never disposed, `Flow.collect` in UI
  without lifecycle gating (`repeatOnLifecycle` / `collectAsStateWithLifecycle`).
- **Unbounded growth:** `HashMap`/`MutableList`/`Channel` caches, event/log
  buffers, retry queues, image caches without size/eviction bounds.
- **Allocation churn / GC pauses:** temporary objects (`String`, `List`, lambdas,
  autoboxed primitives, `Regex`) created inside tight loops, scroll callbacks,
  frame callbacks, or audio/DSP callbacks.
- **Assets & native memory:** unclosed `Cursor`, `InputStream`, `ParcelFileDescriptor`,
  `MediaPlayer`, `MediaCodec`, `Bitmap.recycle`/pool misuse, large in-memory
  blobs loaded fully (`readBytes()`) instead of streamed.

## 5. Concurrency, I/O & Background Work

- **Dispatcher misuse:**
  - Blocking I/O (`File`, JDBC/SQLite, sync HTTP, `Thread.sleep`) on
    `Dispatchers.Default` (starves CPU pool) or `Dispatchers.Main`.
  - Heavy CPU work (sorting, JSON/XML parsing, crypto, bitmap/audio math) on
    `Dispatchers.IO` or `Dispatchers.Main`.
  - `suspend fun` that blocks internally without `withContext(io/default)`
    (violates main-safety).
- **Swallowed cancellation:** `catch (e: Exception)` or `runCatching { ... }`
  inside coroutines that catches `CancellationException`, keeping dead work
  running after navigation or lifecycle stop.
- **Polling, retries, & loops:** tight `while (true)` + `delay`, missing
  backoff/jitter, overlapping refreshes without cancelling the previous `Job`
  (`Job.cancel()` / `collectLatest`), duplicate simultaneous network requests.
- **N+1 & chatty I/O:** DB/preference/network calls inside `forEach`/`map`,
  per-row transactions instead of batched transactions, missing pagination on
  unbounded lists.
- **Wake/power:** `WakeLock` without timeout/release, sticky services, frequent
  exact alarms, background location/sensor listeners left active.

## 6. Build, Shipping & Config

- Missing or stale **Baseline Profiles** / Startup Profiles for release builds.
- R8 / ProGuard minification or `shrinkResources` disabled, or overly broad
  `-keep` rules bloating dex, memory, and cold-start classloading.
- Debug/inspection libraries (LeakCanary, Chucker, Flipper, verbose HTTP body
  interceptors, `StrictMode` crashers, heavy timber trees) shipping in release.
- Uncompressed/oversized native `.so` libraries or assets inflating APK/install/mmap.
- Perf-relevant lint checks suppressed (`@SuppressLint` / baseline / disabled
  rules in lint config).

---

## False-Positive Filter (Check Before Rating `Sure`)

Drop or downgrade when any of these holds:

- **Off-main or non-runtime:** test code, `androidTest`, `main()` CLI, build
  scripts, or code proven to execute only on a background dispatcher/thread.
- **Warm-cache / rare path:** `getSharedPreferences` after initial warm read
  (though `apply()` writes still carry `QueuedWork` risk); `PackageManager`
  call memoized behind a lazy/singleton and off startup; one-time migration
  gated by version check.
- **Tiny bounded work:** `synchronized` on an in-memory field never held across
  I/O/callbacks; `.map`/`.filter` on a 3-item list outside draw/scroll;
  unstable param in a leaf that rarely recomposes.
- **Intentional blocking:** `runBlocking` explicitly bridged at a non-main
  framework boundary (e.g. a `WorkManager` sync worker or interceptor thread).
- **Behind a disabled flag or dead code:** report as **Delete**, not Unblock or
  Optimize.
- **Debug-only measurements:** slow startup/jank observed only on debug builds,
  attached debugger, or cold emulator right after install — never proof of
  production slowness.
