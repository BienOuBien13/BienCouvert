package com.biencouvert.app;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;

/**
 * Activité du navigateur intégré — POC collecte documentaire (pilote MAIF).
 *
 * Principe :
 * - Une WebView DÉDIÉE, séparée de la WebView principale de Capacitor :
 *   l'appli BienCouvert ne charge JAMAIS de page tierce dans sa WebView
 *   principale (le pont JS Capacitor y serait exposé). Ici, aucun pont JS :
 *   pas de addJavascriptInterface, pas d'accès du site à l'appli. Les
 *   seules données qui sortent sont le résultat du script de scan
 *   (lecture seule : type de page, session, liens de documents) via
 *   evaluateJavascript, et les PDF téléchargés côté natif.
 * - L'utilisateur se connecte LUI-MÊME (mot de passe + 2FA éventuelle) :
 *   l'activité ne remplit rien, ne lit rien, ne stocke aucun identifiant.
 *   Les cookies de session restent dans le CookieManager de la WebView.
 * - User-Agent : celui par défaut de la WebView (contient « ; wv »).
 *   NE PAS le falsifier pour faire croire à Chrome : c'est détectable
 *   autrement (en-tête X-Requested-With, fingerprint JS), ça viole
 *   l'esprit des règles des sites, et ça peut casser du jour au lendemain.
 *   Si MAIF refuse la WebView, le POC doit le DÉTECTER (marqueurs
 *   « navigateur non pris en charge ») et proposer le repli manuel —
 *   pas le masquer.
 * - Navigation limitée aux hôtes maif.fr : tout lien externe s'ouvre dans
 *   le navigateur du téléphone. Les liens PDF directs sont interceptés
 *   (shouldOverrideUrlLoading + DownloadListener) et remis au collecteur
 *   au lieu d'atterrir dans le dossier Téléchargements public (illisible
 *   par l'appli en scoped storage, et hors de son contrôle).
 */
public class InAppBrowserActivity extends Activity {

    private static final String TAG = "InAppBrowserActivity";

    public static final String EXTRA_URL = "extra_url";
    public static final String EXTRA_INSURER_CODE = "extra_insurer_code";
    public static final String EXTRA_INSURER_NAME = "extra_insurer_name";

    /** Hôtes autorisés à rester dans la WebView (pilote MAIF uniquement). */
    private static final Set<String> ALLOWED_HOSTS = new HashSet<>();
    static {
        ALLOWED_HOSTS.add("www.maif.fr");
        ALLOWED_HOSTS.add("maif.fr");
        ALLOWED_HOSTS.add("espace.maif.fr");
        ALLOWED_HOSTS.add("moncompte.maif.fr");
    }

    private WebView webView;
    private TextView statusView;
    private String insurerName = "MAIF";
    private String insurerCode = "MAI01";
    private final InAppBrowserSession session = InAppBrowserSession.getInstance();
    private InAppBrowserSession.StateListener stateListener;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        String startUrl = getIntent().getStringExtra(EXTRA_URL);
        insurerCode = getIntent().getStringExtra(EXTRA_INSURER_CODE);
        if (insurerCode == null) insurerCode = "MAI01";
        insurerName = getIntent().getStringExtra(EXTRA_INSURER_NAME);
        if (insurerName == null) insurerName = "MAIF";
        if (startUrl == null || startUrl.isEmpty()) startUrl = "https://www.maif.fr/";

        // --- Interface : barre de titre + WebView (construite en code,
        //     pour ne pas ajouter de layout XML au POC) -----------------
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.setBackgroundColor(Color.WHITE);

        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setOrientation(LinearLayout.HORIZONTAL);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(24, 24, 24, 24);
        toolbar.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        statusView = new TextView(this);
        statusView.setText("Ouverture de " + insurerName + "…");
        statusView.setTextSize(15);
        statusView.setTextColor(Color.parseColor("#0f172a"));
        LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        statusView.setLayoutParams(statusParams);
        toolbar.addView(statusView);

        Button closeButton = new Button(this);
        closeButton.setText("Fermer");
        closeButton.setOnClickListener(v -> finish());
        toolbar.addView(closeButton);
        root.addView(toolbar);

        webView = new WebView(this);
        LinearLayout.LayoutParams webParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);
        webView.setLayoutParams(webParams);
        root.addView(webView);

        setContentView(root);

        // --- Réglages WebView -------------------------------------------
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSaveFormData(false); // ne pas conserver les formulaires
        // User-Agent : volontairement INCHANGÉ (voir javadoc ci-dessus).
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, false);
        cookieManager.flush();

        webView.setWebViewClient(new InAppWebViewClient());
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress < 100 && statusView != null
                        && !session.getState().loggedIn) {
                    statusView.setText("Chargement de " + insurerName + "… " + newProgress + " %");
                }
            }
        });
        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent,
                                        String contentDisposition, String mimetype,
                                        long contentLength) {
                // Un téléchargement déclenché par l'utilisateur dans la
                // WebView : on le remet au collecteur (fetch natif avec les
                // cookies de session) au lieu du DownloadManager système,
                // qui écrirait dans Téléchargements (public, illisible par
                // l'appli, hors de son contrôle).
                session.dispatchManualDownload(url, URLUtil.guessFileName(url, contentDisposition, mimetype));
            }
        });

        session.setWebView(webView, this);
        session.setBrowserActivity(this);
        stateListener = state -> runOnUiThread(() -> updateStatus(state));
        session.addStateListener(stateListener);

        // Bouton retour Android : historique WebView d'abord, sinon fermer.
        getOnBackPressedDispatcher().addCallback(this, new androidx.activity.OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    finish();
                }
            }
        });

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            // Reprise : si une URL a été sauvegardée (activité tuée pendant
            // une 2FA par SMS, par exemple), on y retourne — les cookies
            // persistés par CookieManager rouvrent la session si MAIF
            // reconnaît l'appareil (« appareils de confiance »).
            String lastUrl = session.loadLastUrl(this);
            webView.loadUrl(lastUrl != null ? lastUrl : startUrl);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) webView.saveState(outState);
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) webView.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onDestroy() {
        if (stateListener != null) session.removeStateListener(stateListener);
        session.clearBrowserActivity();
        CookieManager.getInstance().flush();
        session.clearWebView();
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private void updateStatus(InAppBrowserSession.PageState state) {
        if (statusView == null) return;
        if (state.blocked) {
            statusView.setText("⚠️ " + insurerName + " refuse ce navigateur — voir le repli proposé.");
        } else if (state.loginPage) {
            statusView.setText("Connectez-vous chez " + insurerName + " — BienCouvert ne voit pas vos identifiants.");
        } else if (state.loggedIn) {
            int n = state.documents != null ? state.documents.length() : 0;
            statusView.setText("Connecté à " + insurerName + " — " + n + " document(s) visible(s) sur cette page.");
        } else {
            statusView.setText(insurerName + " — en attente de connexion…");
        }
    }

    private class InAppWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();
            String url = uri.toString();
            // Lien PDF direct : on l'intercepte pour le collecteur.
            if (url.toLowerCase().matches(".*\\.pdf([?#].*)?$")) {
                session.dispatchManualDownload(url, uri.getLastPathSegment());
                return true;
            }
            if (ALLOWED_HOSTS.contains(host)) return false; // navigation interne
            // Lien externe (aide, CGU du site, FranceConnect…) : navigateur du téléphone.
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception e) {
                Log.w(TAG, "open external", e);
            }
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            session.saveLastUrl(InAppBrowserActivity.this, url, insurerCode);
            // Scan de la page (lecture seule) → état partagé.
            String scanJs = session.getScanJs();
            if (scanJs == null || scanJs.isEmpty()) return;
            session.evaluateJs(scanJs, value -> {
                if (value == null) return;
                try {
                    Object parsed = new org.json.JSONTokener(value).nextValue();
                    if (parsed instanceof String) {
                        session.updateStateFromScan(new JSONObject((String) parsed));
                    }
                } catch (Exception e) {
                    Log.w(TAG, "scan parse", e);
                }
            });
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            if (request.isForMainFrame()) {
                Log.w(TAG, "page error: " + error.getErrorCode());
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                        WebResourceResponse errorResponse) {
            super.onReceivedHttpError(view, request, errorResponse);
            if (request.isForMainFrame() && errorResponse != null) {
                Log.w(TAG, "HTTP error: " + errorResponse.getStatusCode());
            }
        }
    }
}
