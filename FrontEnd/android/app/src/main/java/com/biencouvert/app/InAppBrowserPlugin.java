package com.biencouvert.app;

import android.app.Activity;
import android.content.Intent;
import android.util.Base64;
import android.util.Log;
import android.webkit.CookieManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Plugin Capacitor local « InAppBrowser » — navigateur intégré (POC collecte
 * documentaire, pilote MAIF).
 *
 * Pourquoi un plugin maison et pas @capacitor/browser :
 * - @capacitor/browser ouvre un Chrome Custom Tab : l'appli ne voit ni
 *   l'URL, ni le contenu de la page, et ne peut pas injecter de JavaScript
 *   (limite confirmée par les mainteneurs Capacitor, issue #3044 : « That's
 *   not provided by SFSafariViewController nor by Chrome Custom Tabs…
 *   create a Capacitor plugin that uses a webview »). Pour EXPLORER les
 *   rubriques d'un espace assureur, il faut une vraie WebView.
 * - Alternative existante : @capgo/capacitor-inappbrowser v8.x (compatible
 *   Capacitor 8) avec openWebView() + executeScript(). Le plugin maison
 *   évite une nouvelle dépendance npm et donne le contrôle complet
 *   (cookies, téléchargements, navigation) ; si l'équipe préfère le
 *   plugin Capgo, l'interface JS (services/inAppBrowser.ts) est la même.
 *
 * Architecture :
 * - La WebView vit dans InAppBrowserActivity (activité dédiée, séparée de
 *   la WebView principale de Capacitor — qui ne charge jamais de page
 *   tierce). Aucun pont JS (pas de addJavascriptInterface) : la seule
 *   donnée qui sort de la page est le résultat du script de scan
 *   (lecture seule) via evaluateJavascript.
 * - Les PDF sont téléchargés CÔTÉ NATIF avec les cookies de session
 *   (CookieManager → en-tête Cookie), jamais via le DownloadManager
 *   système (qui écrirait dans Téléchargements, public et illisible par
 *   l'appli en scoped storage). Repli pour les liens blob:/POST : fetch
 *   dans la page, par morceaux de 256 Ko (la limite de transaction
 *   Binder ~1 Mo interdit de renvoyer un gros base64 en une fois).
 * - Les cookies ne sont JAMAIS exposés au JavaScript (pas de méthode
 *   getCookies) : ils restent côté natif, attachés uniquement aux hôtes
 *   maif.fr / à l'hôte d'origine du document.
 * - Aucun mot de passe n'est lu, journalisé ou transmis : l'utilisateur
 *   se connecte lui-même dans la WebView.
 *
 * Cycle de vie : open() lance l'activité (startActivityForResult) et
 * garde l'appel en vie (setKeepAlive) ; la fermeture (bouton natif,
 * retour, ou close()) résout l'appel avec l'état final. La collecte
 * (startCollection) tourne en tâche de fond et émet des événements
 * 'collectionProgress' ; l'état de la page est relayé en continu via
 * l'événement 'inAppBrowserState'.
 */
@CapacitorPlugin(name = "InAppBrowser")
public class InAppBrowserPlugin extends Plugin {

    private static final String TAG = "InAppBrowser";
    private static final int REQUEST_BROWSER = 0xB10C;
    private static final int MAX_FILES_PER_SYNC = 10;
    private static final long MAX_FILE_BYTES = 4L * 1024 * 1024; // miroir de multer côté serveur
    private static final int MAX_REDIRECTS = 5;
    private static final int CHUNK_SIZE = 256 * 1024; // base64 par morceaux (limite Binder ~1 Mo)
    private static final int EVAL_TIMEOUT_SECONDS = 20;

    private final InAppBrowserSession session = InAppBrowserSession.getInstance();
    private PluginCall openCall = null;
    private InAppBrowserSession.StateListener stateListener = null;

    // ------------------------------------------------------------------
    // Ouverture / fermeture
    // ------------------------------------------------------------------

    /**
     * Ouvre le navigateur intégré sur l'URL donnée.
     * Options : { url, insurerCode, insurerName, scanJs } — scanJs est le
     * script de scan (lecture seule) fourni par le front (services/
     * inAppScanJs.ts) ; il est stocké dans la session et exécuté à chaque
     * fin de chargement de page par l'activité.
     */
    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("URL manquante");
            return;
        }
        String insurerCode = call.getString("insurerCode", "MAI01");
        String insurerName = call.getString("insurerName", "MAIF");
        String scanJs = call.getString("scanJs");
        if (scanJs == null || scanJs.isEmpty()) {
            call.reject("Script de scan manquant (inAppScanJs)");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activité indisponible");
            return;
        }
        session.setScanJs(scanJs);
        session.resetStop();
        session.setCollecting(false);

        stateListener = state -> {
            JSObject data = new JSObject();
            try {
                data.put("state", new JSObject(state.toJson().toString()));
            } catch (Exception e) {
                Log.w(TAG, "state event", e);
            }
            notifyListeners("inAppBrowserState", data, false);
        };
        session.addStateListener(stateListener);
        session.setManualDownloadListener((dlUrl, fileName) -> {
            // Téléchargement déclenché à la main par l'utilisateur dans la
            // WebView : on le collecte comme les autres (tâche de fond).
            new Thread(() -> collectOne(dlUrl, fileName, "AUTRE", fileName, true)).start();
        });

        Intent intent = new Intent(activity, InAppBrowserActivity.class);
        intent.putExtra(InAppBrowserActivity.EXTRA_URL, url);
        intent.putExtra(InAppBrowserActivity.EXTRA_INSURER_CODE, insurerCode);
        intent.putExtra(InAppBrowserActivity.EXTRA_INSURER_NAME, insurerName);
        openCall = call;
        call.setKeepAlive(true);
        startActivityForResult(call, intent, REQUEST_BROWSER);
    }

    @Override
    protected void handleOnActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQUEST_BROWSER) return;
        if (stateListener != null) {
            session.removeStateListener(stateListener);
            stateListener = null;
        }
        session.setManualDownloadListener(null);
        if (openCall != null) {
            JSObject result = new JSObject();
            try {
                result.put("closed", true);
                result.put("resultCode", resultCode);
                result.put("state", new JSObject(session.getState().toJson().toString()));
            } catch (Exception e) {
                Log.w(TAG, "close result", e);
            }
            openCall.resolve(result);
            openCall = null;
        }
    }

    /** Ferme le navigateur intégré (depuis le JS : bouton « Arrêter »). */
    @PluginMethod
    public void close(PluginCall call) {
        session.requestStop();
        session.finishBrowserActivity();
        call.resolve();
    }

    /** Demande l'arrêt de la collecte en cours (sans fermer le navigateur). */
    @PluginMethod
    public void stop(PluginCall call) {
        session.requestStop();
        call.resolve();
    }

    /** État courant : page, session, documents visibles, collecte en cours. */
    @PluginMethod
    public void getState(PluginCall call) {
        try {
            JSObject result = new JSObject();
            result.put("state", new JSObject(session.getState().toJson().toString()));
            result.put("collecting", session.isCollecting());
            result.put("collectedCount", session.listCollectedFiles().size());
            result.put("hasWebView", session.hasWebView());
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Impossible de lire l'état du navigateur");
        }
    }

    // ------------------------------------------------------------------
    // Collecte
    // ------------------------------------------------------------------

    /**
     * Lance la collecte des documents visibles sur la page courante
     * (liste issue du dernier scan). Télécharge chaque PDF côté natif,
     * calcule son SHA-256, l'enregistre dans le cache privé. Émet
     * 'collectionProgress' par document. Résout avec le récapitulatif.
     * L'ENVOI vers le serveur est fait côté JS (apiFetch, cookie httpOnly
     * + CSRF) à partir de readCollectedFile() — le plugin ne connaît pas
     * les identifiants BienCouvert.
     */
    @PluginMethod
    public void startCollection(PluginCall call) {
        if (session.isCollecting()) {
            call.reject("Collecte déjà en cours");
            return;
        }
        JSONArray documents = session.getState().documents;
        if (documents == null || documents.length() == 0) {
            call.reject("Aucun document visible sur la page courante");
            return;
        }
        session.setCollecting(true);
        session.resetStop();
        new Thread(() -> {
            JSObject summary = new JSObject();
            JSArray downloaded = new JSArray();
            JSArray failed = new JSArray();
            int total = Math.min(documents.length(), MAX_FILES_PER_SYNC);
            try {
                for (int i = 0; i < total; i++) {
                    if (session.isStopRequested()) break;
                    JSONObject doc = documents.optJSONObject(i);
                    if (doc == null) continue;
                    String url = doc.optString("url", "");
                    String title = doc.optString("title", "Document");
                    String type = doc.optString("documentType", "AUTRE");
                    String fileName = doc.optString("fileName", "");
                    if (fileName == null || fileName.isEmpty()) fileName = "document.pdf";
                    if (url.isEmpty()) {
                        failed.put(failedEntry(url, fileName, "URL manquante"));
                        continue;
                    }
                    String id = collectOne(url, fileName, type, title, false);
                    if (id != null) {
                        InAppBrowserSession.CollectedFile f = session.getCollectedFile(id);
                        if (f != null) downloaded.put(new JSObject(f.toJson().toString()));
                        emitProgress(i + 1, total, url, fileName, "downloaded", null);
                    } else {
                        failed.put(failedEntry(url, fileName, "Téléchargement impossible"));
                        emitProgress(i + 1, total, url, fileName, "failed", "Téléchargement impossible");
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "startCollection", e);
            } finally {
                session.setCollecting(false);
            }
            try {
                summary.put("downloaded", downloaded);
                summary.put("failed", failed);
                summary.put("total", total);
                summary.put("stopped", session.isStopRequested());
            } catch (Exception e) {
                Log.w(TAG, "summary", e);
            }
            // Résoudre depuis le thread UI (exigence Capacitor) ; si
            // l'activité a disparu entre-temps, résoudre directement.
            Activity activity = getActivity();
            if (activity != null) {
                activity.runOnUiThread(() -> call.resolve(summary));
            } else {
                call.resolve(summary);
            }
        }).start();
    }

    private void emitProgress(int done, int total, String url, String fileName,
                              String status, String error) {
        try {
            JSObject data = new JSObject();
            data.put("done", done);
            data.put("total", total);
            data.put("url", url);
            data.put("fileName", fileName);
            data.put("status", status);
            if (error != null) data.put("error", error);
            notifyListeners("collectionProgress", data, false);
        } catch (Exception e) {
            Log.w(TAG, "progress", e);
        }
    }

    private JSObject failedEntry(String url, String fileName, String reason) {
        JSObject o = new JSObject();
        try {
            o.put("url", url);
            o.put("fileName", fileName);
            o.put("reason", reason);
        } catch (Exception e) {
            Log.w(TAG, "failedEntry", e);
        }
        return o;
    }

    /**
     * Télécharge UN document et l'enregistre dans le cache privé.
     * Retourne l'id du fichier collecté, ou null en cas d'échec.
     * Stratégie : fetch natif avec cookies d'abord (liens GET classiques) ;
     * repli fetch dans la page (blob:/POST) sinon.
     */
    private String collectOne(String url, String fileName, String documentType,
                              String title, boolean manual) {
        try {
            byte[] bytes = fetchPdfNative(url);
            if (bytes == null) {
                bytes = fetchPdfInPage(url);
            }
            if (bytes == null || bytes.length == 0) return null;
            return registerBytes(url, fileName, documentType, title, bytes);
        } catch (Exception e) {
            Log.w(TAG, "collectOne " + url, e);
            return null;
        }
    }

    private String registerBytes(String url, String fileName, String documentType,
                                 String title, byte[] bytes) throws Exception {
        File dir = session.getCacheSubdir();
        if (dir == null) return null;
        String cacheFileName = UUID.randomUUID() + ".pdf";
        try (FileOutputStream out = new FileOutputStream(new File(dir, cacheFileName))) {
            out.write(bytes);
        }
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(bytes);
        StringBuilder hex = new StringBuilder();
        for (byte b : hash) hex.append(String.format("%02x", b));
        return session.registerCollectedFile(url, fileName, documentType, title,
                bytes.length, hex.toString(), cacheFileName);
    }

    /**
     * Fetch natif avec les cookies de session. Redirections suivies à la
     * main (max 5) : les cookies ne sont attachés qu'aux hôtes maif.fr et
     * à l'hôte d'origine — jamais à un tiers. Un corps HTML (page de
     * connexion) ou un contenu non-PDF est rejeté.
     */
    private byte[] fetchPdfNative(String startUrl) {
        try {
            URL original = new URL(startUrl);
            String originalHost = original.getHost() == null ? "" : original.getHost().toLowerCase();
            String current = startUrl;
            for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
                URL url = new URL(current);
                String host = url.getHost() == null ? "" : url.getHost().toLowerCase();
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(20000);
                conn.setReadTimeout(60000);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Accept", "application/pdf,*/*;q=0.8");
                String ua = session.getUserAgent();
                if (ua != null) conn.setRequestProperty("User-Agent", ua);
                if (host.endsWith(".maif.fr") || host.equals("maif.fr") || host.equals(originalHost)) {
                    String cookies = CookieManager.getInstance().getCookie(current);
                    if (cookies != null && !cookies.isEmpty()) {
                        conn.setRequestProperty("Cookie", cookies);
                    }
                }
                int code = conn.getResponseCode();
                if (code >= 300 && code < 400) {
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (location == null || location.isEmpty() || hop == MAX_REDIRECTS) return null;
                    current = new URL(url, location).toString();
                    continue;
                }
                if (code != 200) {
                    conn.disconnect();
                    return null;
                }
                String contentType = conn.getHeaderField("Content-Type");
                if (contentType == null) contentType = "";
                try (InputStream in = conn.getInputStream();
                     ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[8192];
                    long total = 0;
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        total += read;
                        if (total > MAX_FILE_BYTES) return null; // trop gros (4 Mo max)
                        out.write(buffer, 0, read);
                    }
                    byte[] bytes = out.toByteArray();
                    if (bytes.length == 0) return null;
                    if (contentType.contains("text/html")) return null; // page de connexion, pas un PDF
                    if (!isPdf(bytes) && !contentType.contains("pdf")) return null;
                    return bytes;
                } finally {
                    conn.disconnect();
                }
            }
            return null;
        } catch (Exception e) {
            Log.w(TAG, "fetchPdfNative " + startUrl, e);
            return null;
        }
    }

    private boolean isPdf(byte[] bytes) {
        return bytes.length >= 4
                && bytes[0] == '%' && bytes[1] == 'P' && bytes[2] == 'D' && bytes[3] == 'F';
    }

    /**
     * Repli : fetch DANS la page (cookies automatiques, gère blob: et les
     * liens POST). Le base64 est découpé en morceaux de 256 Ko côté JS
     * (window.__bcPdfChunks) car la limite de transaction Binder (~1 Mo)
     * interdit de renvoyer un gros base64 en une seule fois.
     */
    private byte[] fetchPdfInPage(String url) {
        try {
            String fetchJs = "(function(){"
                    + "return fetch(" + JSONObject.quote(url) + ", {credentials: 'include'})"
                    + ".then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })"
                    + ".then(function(buf){"
                    + "var bytes = new Uint8Array(buf);"
                    + "var binary = '';"
                    + "var CH = 8192;"
                    + "for (var i = 0; i < bytes.length; i += CH) {"
                    + "binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));"
                    + "}"
                    + "var b64 = btoa(binary);"
                    + "window.__bcPdfChunks = [];"
                    + "for (var j = 0; j < b64.length; j += " + CHUNK_SIZE + ") {"
                    + "window.__bcPdfChunks.push(b64.slice(j, j + " + CHUNK_SIZE + "));"
                    + "}"
                    + "return window.__bcPdfChunks.length;"
                    + "}).catch(function(e){ return -1; });"
                    + "})()";
            String countRaw = evalSync(fetchJs);
            if (countRaw == null) return null;
            int count = parseJsInt(countRaw);
            if (count <= 0) return null;
            StringBuilder b64 = new StringBuilder();
            for (int i = 0; i < count; i++) {
                String chunkRaw = evalSync("window.__bcPdfChunks[" + i + "]");
                if (chunkRaw == null) return null;
                Object parsed = new JSONTokener(chunkRaw).nextValue();
                if (!(parsed instanceof String)) return null;
                b64.append((String) parsed);
            }
            evalSync("window.__bcPdfChunks = []");
            byte[] bytes = Base64.decode(b64.toString(), Base64.DEFAULT);
            if (bytes.length == 0 || bytes.length > MAX_FILE_BYTES) return null;
            if (!isPdf(bytes)) return null;
            return bytes;
        } catch (Exception e) {
            Log.w(TAG, "fetchPdfInPage " + url, e);
            return null;
        }
    }

    /** Exécute du JS dans la page et attend le résultat (max 20 s). */
    private String evalSync(String js) {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>(null);
        session.evaluateJs(js, value -> {
            result.set(value);
            latch.countDown();
        });
        try {
            latch.await(EVAL_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return result.get();
    }

    private int parseJsInt(String raw) {
        try {
            Object parsed = new JSONTokener(raw).nextValue();
            if (parsed instanceof Number) return ((Number) parsed).intValue();
            return Integer.parseInt(String.valueOf(parsed).trim());
        } catch (Exception e) {
            return -1;
        }
    }

    // ------------------------------------------------------------------
    // Lecture des fichiers collectés (pour l'envoi côté JS)
    // ------------------------------------------------------------------

    /** Lit un fichier collecté et le rend en base64 (≤ 4 Mo). */
    @PluginMethod
    public void readCollectedFile(PluginCall call) {
        String id = call.getString("id");
        if (id == null || id.isEmpty()) {
            call.reject("Id de fichier collecté manquant");
            return;
        }
        InAppBrowserSession.CollectedFile f = session.getCollectedFile(id);
        if (f == null) {
            call.reject("Fichier collecté introuvable");
            return;
        }
        File dir = session.getCacheSubdir();
        if (dir == null) {
            call.reject("Cache indisponible");
            return;
        }
        File file = new File(dir, f.cacheFileName);
        if (!file.exists()) {
            call.reject("Fichier collecté introuvable");
            return;
        }
        try (FileInputStream in = new FileInputStream(file);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
            JSObject result = new JSObject();
            result.put("base64", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
            result.put("fileName", f.fileName);
            result.put("size", f.size);
            result.put("sha256", f.sha256);
            call.resolve(result);
        } catch (Exception e) {
            Log.e(TAG, "readCollectedFile", e);
            call.reject("Impossible de lire le fichier collecté");
        }
    }

    /** Liste les fichiers collectés (métadonnées, sans contenu). */
    @PluginMethod
    public void listCollectedFiles(PluginCall call) {
        try {
            JSArray files = new JSArray();
            for (InAppBrowserSession.CollectedFile f : session.listCollectedFiles()) {
                files.put(new JSObject(f.toJson().toString()));
            }
            JSObject result = new JSObject();
            result.put("files", files);
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Impossible de lister les fichiers collectés");
        }
    }

    /** Supprime les fichiers collectés indiqués (après envoi réussi). */
    @PluginMethod
    public void clearCollectedFiles(PluginCall call) {
        try {
            JSArray ids = call.getArray("ids");
            List<String> idList = null;
            if (ids != null) {
                idList = new ArrayList<>();
                for (int i = 0; i < ids.length(); i++) idList.add(ids.getString(i));
            }
            session.clearCollectedFiles(idList);
            call.resolve();
        } catch (Exception e) {
            call.reject("Impossible de nettoyer les fichiers collectés");
        }
    }
}
