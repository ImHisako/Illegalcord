/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import type { PluginNative } from "@utils/types";
import { showToast } from "@webpack/common";

import type { SoundCloudTrack } from "./native";

export const Native = IS_WEB ? undefined : VencordNative.pluginHelpers.IllegalcordDynamicIsland as PluginNative<typeof import("./native")> | undefined;
const logger = new Logger("IllegalcordDynamicIsland");

export function watchSoundCloud(consumer: "island" | "rpc", update: (track: SoundCloudTrack | null) => void) {
    if (!Native?.waitForChange) {
        showToast({ text: "Restart Discord completely to load SoundCloud support.", variant: "critical" });
        return;
    }

    let stopped = false;
    void Native.configure(true, consumer).then(async initial => {
        let state: typeof initial | null = initial;
        while (!stopped && state) {
            update(state.track);
            if (state.error) {
                showToast({ text: state.error, variant: "critical" });
                return;
            }
            state = await Native.waitForChange(consumer, state.revision);
        }
    }).catch(error => {
        if (stopped) return;
        update(null);
        logger.error("Could not read SoundCloud playback from WebNowPlaying.", error);
        showToast({ text: "Could not connect to WebNowPlaying. Restart Discord and try again.", variant: "critical" });
    });

    return () => {
        stopped = true;
        void Native.configure(false, consumer).catch(() => logger.warn("Could not stop WebNowPlaying."));
    };
}
