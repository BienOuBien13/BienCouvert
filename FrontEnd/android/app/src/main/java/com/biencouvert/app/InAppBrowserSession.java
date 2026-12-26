package com.biencouvert.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.ValueCallback;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Session partagée entre l'activité du navigateur intégré (qui possède la
 * WebView) et le plugin Capacitor (qui pilote la collecte depuis le JS).
 *
 * Règles :
 * - La WebView n'est JAMAIS exposée au JavaScript de l'appli : seul le
 *   plugin, côté natif, appelle evaluateJs() — et uniquement pour le script
 *   de scan en lecture seule (voir InAppBrowserScan.js).
 * - La référence WebView est effacée dans onDestroy de l'activité (sinon
 *   fuite mémoire). Toutes les méthodes tolèrent une WebView absente.
 * - Aucun cookie, aucun mot de passe, aucune donnée de la page n'est
 *   exposée au JS : seuls transitent l'état (connecté / type de page /
 *   documents trouvés) et les fichiers PDF téléchargés (base64, via le
 *   plugin).
 */
public class InAppBrowserSession {

    private static final String TAG = "InAppBrowserSession";
    private static final String PREFS_NAME = "biencouvert_inapp";
    private static final String PREFS_LAST_URL = "last_url";
    private static final String PREFS_LAST_INSURER = "last_insurer";

    private static final InAppBrowserSession INSTANCE = new InAppBrowserSession();

    public static InAppBrowserSession getInstance() {
        return INSTANCE;
    }

    /** État courant de la page, tel que remonté par le dernier scan. */
    public static class PageState {
        public String url = "";
        public boolean loggedIn = false;
        public boolean loginPage = false;
        public String pageKind = "other"; // login | documents | contracts | other
        public boolean blocked = false;
        public String blockedReason = null;
        public JSONArray documents = new JSONArray();
        public int selectorVersion = 1;
        public long scannedAt = 0;

        public JSONObject toJson() {
            try {
                JSONObject o = new JSONObject();
                o.put("url", url);
                o.put("loggedIn", loggedIn);
                o.put("loginPage", loginPage);
                o.put("pageKind", pageKind);
                o.put("blocked", blocked);
                o.put("blockedReason", blockedReason == null ? JSONObject.NULL : blockedReason);
                o.put("documents", documents);
                o.put("selectorVersion", selectorVersion);
                o.put("scannedAt", scannedAt);
                return o;
            } catch (Exception e) {
                return new JSONObject();
            }
        }
    }

    /** Un fichier PDF téléchargé par le collecteur (cache privé de l'appli). */
    public static class CollectedFile {
        public final String id;
        public final String sourceUrl;
        public final String fileName;
        public final String documentType;
        public final String title;
        public final long size;
        public final String sha256;
        public final String cacheFileName;

        public CollectedFile(String id, String sourceUrl, String fileName, String documentType,
                             String title, long size, String sha256, String cacheFileName) {
            this.id = id;
            this.sourceUrl = sourceUrl;
            this.fileName = fileName;
            this.documentType = documentType;
            this.title = title;
            this.size = size;
            this.sha256 = sha256;
            this.cacheFileName = cacheFileName;
        }

        public JSONObject toJson() {
            try {
                JSONObject o = new JSONObject();
                o.put("id", id);
                o.put("sourceUrl", sourceUrl);
                o.put("fileName", fileName);
                o.put("documentType", documentType);
                o.put("title", title);
                o.put("size", size);
                o.put("sha256", sha256);
                return o;
            } catch (Exception e) {
                return new JSONObject();
            }
        }
    }

    /** Écouteurs d'état (le plugin s'y abonne pour relayer vers le JS). */
    public interface StateListener {
        void onStateChanged(PageState state);
    }

    /** Un téléchargement déclenché à la main dans la WebView (clic sur un
     * lien PDF, DownloadListener) : remis au collecteur au lieu du
     * DownloadManager système. */
    public interface ManualDownloadListener {
        void onManualDownload(String url, String fileName);
    }

    private ManualDownloadListener manualDownloadListener;

    public void setManualDownloadListener(ManualDownloadListener listener) {
        this.manualDownloadListener = listener;
    }

    public void dispatchManualDownload(String url, String fileName) {
        ManualDownloadListener l = manualDownloadListener;
        if (l != null) {
            try {
                l.onManualDownload(url, fileName);
            } catch (Exception e) {
                Log.w(TAG, "manualDownload", e);
            }
        }
    }

    private WebView webView;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final PageState state = new PageState();
    private final List<StateListener> listeners = new CopyOnWriteArrayList<>();
    /** Activité du navigateur (référence faible : effacée dans onDestroy). */
    private java.lang.ref.WeakReference<android.app.Activity> browserActivityRef;
    private final Map<String, CollectedFile> collectedFiles = new HashMap<>();
    private volatile boolean stopRequested = false;
    private volatile boolean collecting = false;
    private String userAgent = null;
    private Context appContext;
    /** Script de scan (lecture seule) fourni par le front à l'ouverture. */
    private String scanJs = null;

    private InAppBrowserSession() {}

    /** Script de scan courant (défini par le front à l'ouverture). */
    public synchronized String getScanJs() {
        return scanJs;
    }

    public synchronized void setScanJs(String scanJs) {
        this.scanJs = scanJs;
    }

    // ------------------------------------------------------------------
    // WebView
    // ------------------------------------------------------------------

    public synchronized void setWebView(WebView webView, Context context) {
        this.webView = webView;
        this.appContext = context.getApplicationContext();
        if (webView != null) {
            try {
                this.userAgent = webView.getSettings().getUserAgentString();
            } catch (Exception e) {
                Log.w(TAG, "getUserAgentString", e);
            }
        }
    }

    public synchronized void clearWebView() {
        this.webView = null;
    }

    public synchronized boolean hasWebView() {
        return webView != null;
    }

    /** Activité du navigateur (pour la fermer depuis le plugin). */
    public synchronized void setBrowserActivity(android.app.Activity activity) {
        this.browserActivityRef = new java.lang.ref.WeakReference<>(activity);
    }

    public synchronized void clearBrowserActivity() {
        this.browserActivityRef = null;
    }

    /** Ferme l'activité du navigateur si elle existe encore. */
    public void finishBrowserActivity() {
        java.lang.ref.WeakReference<android.app.Activity> ref;
        synchronized (this) {
            ref = browserActivityRef;
        }
        final android.app.Activity activity = ref != null ? ref.get() : null;
        if (activity == null) return;
        activity.runOnUiThread(activity::finish);
    }

    public String getUserAgent() {
        return userAgent;
    }

    /**
     * Exécute du JavaScript dans la page et rend le résultat (chaîne JSON)
     * via le callback — toujours sur le thread UI. Le callback reçoit null
     * si la WebView n'existe plus. Ne JAMAIS y faire passer de mot de passe
     * ni de cookie : uniquement le script de scan en lecture seule.
     */
    public void evaluateJs(final String js, final ValueCallback<String> callback) {
        final WebView wv;
        synchronized (this) {
            wv = webView;
        }
        if (wv == null) {
            if (callback != null) callback.onReceiveValue(null);
            return;
        }
        mainHandler.post(() -> {
            try {
                wv.evaluateJavascript(js, callback);
            } catch (Exception e) {
                Log.w(TAG, "evaluateJavascript", e);
                if (callback != null) callback.onReceiveValue(null);
            }
        });
    }

    // ------------------------------------------------------------------
    // État de la page
    // ------------------------------------------------------------------

    public synchronized PageState getState() {
        return state;
    }

    /** Met à jour l'état depuis le JSON rendu par le script de scan. */
    public void updateStateFromScan(JSONObject scan) {
        if (scan == null) return;
        synchronized (this) {
            state.url = scan.optString("url", state.url);
            state.loggedIn = scan.optBoolean("loggedIn", false);
            state.loginPage = scan.optBoolean("loginPage", false);
            state.pageKind = scan.optString("pageKind", "other");
            state.blocked = scan.optBoolean("blocked", false);
            state.blockedReason = scan.isNull("blockedReason") ? null : scan.optString("blockedReason", null);
            state.documents = scan.optJSONArray("documents");
            if (state.documents == null) state.documents = new JSONArray();
            state.selectorVersion = scan.optInt("selectorVersion", 1);
            state.scannedAt = System.currentTimeMillis();
        }
        notifyListeners();
    }

    public void addStateListener(StateListener listener) {
        if (listener != null) listeners.add(listener);
    }

    public void removeStateListener(StateListener listener) {
        listeners.remove(listener);
    }

    private void notifyListeners() {
        for (StateListener l : listeners) {
            try {
                l.onStateChanged(state);
            } catch (Exception e) {
                Log.w(TAG, "listener", e);
            }
        }
    }

    // ------------------------------------------------------------------
    // Arrêt / collecte
    // ------------------------------------------------------------------

    public void requestStop() {
        stopRequested = true;
    }

    public boolean isStopRequested() {
        return stopRequested;
    }

    public void resetStop() {
        stopRequested = false;
    }

    public boolean isCollecting() {
        return collecting;
    }

    public void setCollecting(boolean collecting) {
        this.collecting = collecting;
    }

    // ------------------------------------------------------------------
    // Fichiers collectés (cache privé)
    // ------------------------------------------------------------------

    public File getCacheSubdir() {
        if (appContext == null) return null;
        File dir = new File(appContext.getCacheDir(), "inapp-pdfs");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    public synchronized String registerCollectedFile(String sourceUrl, String fileName,
                                                     String documentType, String title,
                                                     long size, String sha256, String cacheFileName) {
        String id = UUID.randomUUID().toString();
        collectedFiles.put(id, new CollectedFile(id, sourceUrl, fileName, documentType,
                title, size, sha256, cacheFileName));
        return id;
    }

    public synchronized CollectedFile getCollectedFile(String id) {
        return collectedFiles.get(id);
    }

    public synchronized List<CollectedFile> listCollectedFiles() {
        return new ArrayList<>(collectedFiles.values());
    }

    /** Supprime les fichiers indiqués (cache + registre). */
    public synchronized void clearCollectedFiles(List<String> ids) {
        File dir = getCacheSubdir();
        if (ids == null) {
            for (CollectedFile f : collectedFiles.values()) {
                if (dir != null) new File(dir, f.cacheFileName).delete();
            }
            collectedFiles.clear();
            return;
        }
        for (String id : ids) {
            CollectedFile f = collectedFiles.remove(id);
            if (f != null && dir != null) new File(dir, f.cacheFileName).delete();
        }
    }

    // ------------------------------------------------------------------
    // Persistance légère (reprise de session après destruction)
    // ------------------------------------------------------------------

    public void saveLastUrl(Context context, String url, String insurerCode) {
        try {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(PREFS_LAST_URL, url)
                    .putString(PREFS_LAST_INSURER, insurerCode)
                    .apply();
        } catch (Exception e) {
            Log.w(TAG, "saveLastUrl", e);
        }
    }

    public String loadLastUrl(Context context) {
        try {
            return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .getString(PREFS_LAST_URL, null);
        } catch (Exception e) {
            return null;
        }
    }
}
