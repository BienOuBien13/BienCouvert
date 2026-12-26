package com.biencouvert.app;

import android.content.ContentResolver;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;

import androidx.core.content.IntentCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

/**
 * Plugin Capacitor local « ShareReceiver » — réception des PDF partagés
 * depuis une autre appli Android (MAIF, Fichiers, Gmail…).
 *
 * Principe :
 * - Android lance MainActivity avec une intention ACTION_SEND / SEND_MULTIPLE
 *   (filtre déclaré dans AndroidManifest.xml, PDF uniquement).
 * - Capacitor dispatche l'intention vers {@link #handleOnNewIntent} — y
 *   compris au démarrage à froid (BridgeActivity.load() appelle
 *   onNewIntent(getIntent())) : implémenter UNIQUEMENT ce hook, sinon le
 *   partage serait traité deux fois.
 * - Chaque PDF est copié immédiatement dans le cache de l'appli (les URI
 *   content:// ne restent lisibles que tant que l'autorisation accordée par
 *   l'appli émettrice est valide) puis listé via getPendingShares(), lu en
 *   base64 via readSharedFile(), et supprimé via clearSharedFiles().
 * - Les partages reçus pendant que l'appli est ouverte émettent l'événement
 *   « shareReceived » (retainUntilConsumed : conservé jusqu'au premier
 *   listener JS).
 *
 * Sécurité : seuls les flux EXTRA_STREAM des intentions SEND de type
 * application/pdf sont lus. Aucun mot de passe, aucun identifiant, aucun
 * autre fichier du téléphone n'est touché. Limites : 10 fichiers max,
 * 4 Mo max par fichier (miroir de multer côté serveur).
 *
 * Ce plugin ne surveille PAS le dossier Téléchargements : c'est impossible
 * sur Android 10+ sans MANAGE_EXTERNAL_STORAGE (accès à tous les fichiers),
 * que le Play Store refuse aux applis qui ne sont pas des gestionnaires de
 * fichiers. Le partage (1 geste) est la voie faisable.
 */
@CapacitorPlugin(name = "ShareReceiver")
public class ShareReceiverPlugin extends Plugin {

    private static final String TAG = "ShareReceiver";
    private static final String PREFS_NAME = "biencouvert_share";
    private static final String PREFS_KEY = "pending_shares";
    private static final String CACHE_SUBDIR = "shared-pdfs";
    private static final int MAX_FILES = 10;
    private static final long MAX_FILE_BYTES = 4L * 1024 * 1024;

    // ------------------------------------------------------------------
    // Réception de l'intention de partage
    // ------------------------------------------------------------------

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action)
                && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            return;
        }
        // Le filtre du manifeste limite déjà aux PDF ; on revérifie.
        String type = intent.getType();
        if (type == null || !type.equals("application/pdf")) return;

        ArrayList<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri uri = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (uri != null) uris.add(uri);
        } else {
            ArrayList<Uri> list =
                    IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (list != null) uris.addAll(list);
        }
        if (uris.isEmpty()) return;

        // Copie hors du thread UI (un PDF peut faire plusieurs Mo).
        new Thread(() -> {
            int added = storeSharedUris(uris);
            if (added > 0) {
                JSObject data = new JSObject();
                data.put("count", added);
                notifyListeners("shareReceived", data, true);
            }
        }).start();
    }

    // ------------------------------------------------------------------
    // Méthodes appelées depuis le JavaScript (services/shareReceiver.ts)
    // ------------------------------------------------------------------

    /** Liste les partages en attente (métadonnées uniquement, sans contenu). */
    @PluginMethod
    public void getPendingShares(PluginCall call) {
        try {
            JSONArray pending = readPending();
            JSArray shares = new JSArray();
            for (int i = 0; i < pending.length(); i++) {
                JSONObject entry = pending.getJSONObject(i);
                JSObject share = new JSObject();
                share.put("id", entry.getString("id"));
                share.put("name", entry.getString("name"));
                share.put("size", entry.getLong("size"));
                share.put("receivedAt", entry.getLong("receivedAt"));
                shares.put(share);
            }
            JSObject result = new JSObject();
            result.put("shares", shares);
            call.resolve(result);
        } catch (Exception e) {
            Log.e(TAG, "getPendingShares", e);
            call.reject("Impossible de lire les partages en attente");
        }
    }

    /** Lit un fichier partagé et le rend en base64 (fichiers ≤ 4 Mo). */
    @PluginMethod
    public void readSharedFile(PluginCall call) {
        String id = call.getString("id");
        if (id == null || id.isEmpty()) {
            call.reject("Id de fichier partagé manquant");
            return;
        }
        try {
            JSONObject entry = findPending(id);
            if (entry == null) {
                call.reject("Fichier partagé introuvable");
                return;
            }
            File file = new File(getCacheSubdir(), entry.getString("fileName"));
            if (!file.exists()) {
                removePending(id);
                call.reject("Fichier partagé introuvable");
                return;
            }
            byte[] bytes = readAllBytes(file);
            JSObject result = new JSObject();
            result.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
            call.resolve(result);
        } catch (Exception e) {
            Log.e(TAG, "readSharedFile", e);
            call.reject("Impossible de lire le fichier partagé");
        }
    }

    /** Supprime les fichiers partagés indiqués (après envoi réussi). */
    @PluginMethod
    public void clearSharedFiles(PluginCall call) {
        try {
            JSArray ids = call.getArray("ids");
            if (ids != null) {
                for (int i = 0; i < ids.length(); i++) {
                    removePending(ids.getString(i));
                }
            }
            call.resolve();
        } catch (Exception e) {
            Log.e(TAG, "clearSharedFiles", e);
            call.reject("Impossible de nettoyer les fichiers partagés");
        }
    }

    // ------------------------------------------------------------------
    // Stockage local (cache + SharedPreferences)
    // ------------------------------------------------------------------

    /** Copie les URI partagées dans le cache et les enregistre. Retourne le nombre ajouté. */
    private int storeSharedUris(List<Uri> uris) {
        int added = 0;
        try {
            JSONArray pending = readPending();
            Set<String> known = new HashSet<>();
            for (int i = 0; i < pending.length(); i++) {
                JSONObject e = pending.getJSONObject(i);
                known.add(e.getString("name") + "|" + e.getLong("size"));
            }
            ContentResolver resolver = getContext().getContentResolver();
            for (Uri uri : uris) {
                if (pending.length() >= MAX_FILES) break;
                String displayName = queryDisplayName(resolver, uri);
                String safeName = sanitizeFileName(displayName);
                File dest = new File(getCacheSubdir(), UUID.randomUUID() + "_" + safeName);
                long size = copyWithLimit(resolver, uri, dest);
                if (size < 0) {
                    // Fichier vide, trop gros (> 4 Mo) ou illisible : ignoré.
                    dest.delete();
                    continue;
                }
                String key = safeName + "|" + size;
                if (known.contains(key)) {
                    dest.delete();
                    continue;
                }
                known.add(key);
                JSONObject entry = new JSONObject();
                entry.put("id", UUID.randomUUID().toString());
                entry.put("name", safeName);
                entry.put("size", size);
                entry.put("fileName", dest.getName());
                entry.put("receivedAt", System.currentTimeMillis());
                pending.put(entry);
                added++;
            }
            writePending(pending);
        } catch (Exception e) {
            Log.e(TAG, "storeSharedUris", e);
        }
        return added;
    }

    /**
     * Copie le flux de l'URI vers le fichier de destination.
     * Retourne la taille copiée, ou -1 si le fichier est vide, trop gros ou illisible.
     */
    private long copyWithLimit(ContentResolver resolver, Uri uri, File dest) {
        byte[] buffer = new byte[8192];
        long total = 0;
        try (InputStream in = resolver.openInputStream(uri);
             OutputStream out = new FileOutputStream(dest)) {
            if (in == null) return -1;
            int read;
            while ((read = in.read(buffer)) != -1) {
                total += read;
                if (total > MAX_FILE_BYTES) return -1;
                out.write(buffer, 0, read);
            }
            out.flush();
        } catch (IOException e) {
            Log.w(TAG, "copyWithLimit", e);
            return -1;
        }
        return total > 0 ? total : -1;
    }

    private String queryDisplayName(ContentResolver resolver, Uri uri) {
        String fallback = uri.getLastPathSegment();
        if (fallback == null || fallback.isEmpty()) fallback = "document.pdf";
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME},
                null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) {
                    String name = cursor.getString(index);
                    if (name != null && !name.isEmpty()) return name;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "queryDisplayName", e);
        }
        return fallback;
    }

    /** Ne garde que les caractères sûrs pour un nom de fichier ; force .pdf. */
    private String sanitizeFileName(String name) {
        String safe = name.replaceAll("[^A-Za-z0-9._-]", "_");
        if (safe.isEmpty()) safe = "document.pdf";
        if (!safe.toLowerCase().endsWith(".pdf")) safe += ".pdf";
        return safe;
    }

    private File getCacheSubdir() {
        File dir = new File(getContext().getCacheDir(), CACHE_SUBDIR);
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS_NAME, android.content.Context.MODE_PRIVATE);
    }

    private JSONArray readPending() {
        try {
            String raw = prefs().getString(PREFS_KEY, "[]");
            return new JSONArray(raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private void writePending(JSONArray pending) {
        prefs().edit().putString(PREFS_KEY, pending.toString()).apply();
    }

    private JSONObject findPending(String id) {
        try {
            JSONArray pending = readPending();
            for (int i = 0; i < pending.length(); i++) {
                JSONObject entry = pending.getJSONObject(i);
                if (id.equals(entry.getString("id"))) return entry;
            }
        } catch (Exception e) {
            Log.w(TAG, "findPending", e);
        }
        return null;
    }

    /** Supprime une entrée (fichier cache + métadonnées). */
    private void removePending(String id) {
        try {
            JSONArray pending = readPending();
            JSONArray kept = new JSONArray();
            for (int i = 0; i < pending.length(); i++) {
                JSONObject entry = pending.getJSONObject(i);
                if (id.equals(entry.getString("id"))) {
                    new File(getCacheSubdir(), entry.getString("fileName")).delete();
                } else {
                    kept.put(entry);
                }
            }
            writePending(kept);
        } catch (Exception e) {
            Log.w(TAG, "removePending", e);
        }
    }

    private byte[] readAllBytes(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] bytes = new byte[(int) file.length()];
            int offset = 0;
            int read;
            while (offset < bytes.length
                    && (read = in.read(bytes, offset, bytes.length - offset)) != -1) {
                offset += read;
            }
            return bytes;
        }
    }
}
