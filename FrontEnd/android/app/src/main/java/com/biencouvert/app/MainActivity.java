package com.biencouvert.app;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

/**
 * Activité principale — BienCouvert (Capacitor).
 *
 * Le plugin ShareReceiverPlugin y est enregistré : il reçoit les intentions
 * ACTION_SEND / SEND_MULTIPLE (partage de PDF depuis une autre appli) et les
 * transmet au JavaScript (page /partage). L'enregistrement se fait AVANT
 * super.onCreate, comme le recommande la documentation Capacitor pour les
 * plugins locaux à l'appli.
 */
public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShareReceiverPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onNewIntent(Intent intent) {
        setIntent(intent);
        super.onNewIntent(intent);
    }
}
