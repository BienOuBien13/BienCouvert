package com.biencouvert.app;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

/**
 * Activité principale — BienCouvert (Capacitor).
 *
 * Deux plugins locaux y sont enregistrés (AVANT super.onCreate, comme le
 * recommande la documentation Capacitor) :
 * - ShareReceiverPlugin : réception des PDF partagés (ACTION_SEND).
 * - InAppBrowserPlugin : navigateur intégré (POC collecte MAIF).
 *
 * Ce fichier REMPLACE à la fois la version de main (activité vide) et
 * celle du livrable « partage automatique mobile » (qui n'enregistrait
 * que ShareReceiverPlugin). Ordre de push : appliquer d'abord le
 * livrable partage (ShareReceiverPlugin.java), puis celui-ci.
 */
public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShareReceiverPlugin.class);
        registerPlugin(InAppBrowserPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onNewIntent(Intent intent) {
        setIntent(intent);
        super.onNewIntent(intent);
    }
}
