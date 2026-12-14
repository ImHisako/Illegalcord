/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Paragraph } from "@components/Paragraph";
import { EquicordDevs } from "@utils/constants";
import { Logger } from "@utils/Logger";
import definePlugin from "@utils/types";
import type { Activity } from "@vencord/discord-types";
import { ActivityFlags, ActivityType } from "@vencord/discord-types/enums";
import { ApplicationAssetUtils, FluxDispatcher, MaskedLink } from "@webpack/common";

import type { SoundCloudTrack } from "../IllegalcordDynamicIsland/native";
import { watchSoundCloud } from "../IllegalcordDynamicIsland/soundCloud";

const logger = new Logger("SoundcloudRPC");
const APPLICATION_ID = "1108588077900898414";
const SOCKET_ID = "SoundcloudRPC";

let stopWatching: (() => void) | undefined;
let lastTrack: SoundCloudTrack | null = null;

function setActivity(activity: Activity | null) {
    FluxDispatcher.dispatch({ type: "LOCAL_ACTIVITY_UPDATE", activity, socketId: SOCKET_ID });
}

async function update(track: SoundCloudTrack | null) {
    if (!track?.playing) {
        if (lastTrack) setActivity(null);
        lastTrack = null;
        return;
    }

    lastTrack = track;
    const activity: Activity = {
        application_id: APPLICATION_ID,
        name: "SoundCloud",
        type: ActivityType.LISTENING,
        details: track.title,
        state: track.artist || "SoundCloud",
        flags: ActivityFlags.INSTANCE
    };
    if (track.cover) {
        try {
            const [cover] = await ApplicationAssetUtils.fetchAssetIds(APPLICATION_ID, [track.cover]);
            if (cover) activity.assets = { large_image: cover, large_text: track.title };
        } catch {
            logger.warn("Could not load SoundCloud artwork.");
        }
    }
    if (track === lastTrack) setActivity(activity);
}

function SoundCloudSetup() {
    return (
        <>
            <Paragraph>Install the WebNowPlaying browser extension to show SoundCloud tracks on your Discord profile.</Paragraph>
            <Paragraph>
                Download it for <MaskedLink href="https://addons.mozilla.org/en-US/firefox/addon/webnowplaying">Firefox / Waterfox</MaskedLink>
                {" or "}<MaskedLink href="https://chrome.google.com/webstore/detail/webnowplaying/jfakgfcdgpghbbefmdfjkbdlibjgnbli">Chrome / Brave / Edge</MaskedLink>.
            </Paragraph>
            <Paragraph>In WebNowPlaying settings, open Adapters and add an enabled custom adapter on port <strong>8975</strong>. Reload any SoundCloud tab that was open before installing the extension.</Paragraph>
        </>
    );
}

export default definePlugin({
    name: "SoundcloudRPC",
    description: "Shows SoundCloud playback from WebNowPlaying as Discord Rich Presence.",
    authors: [EquicordDevs.irritably],
    tags: ["Activity", "Media"],
    settingsAboutComponent: SoundCloudSetup,

    start() {
        stopWatching = watchSoundCloud("rpc", update);
    },
    stop() {
        stopWatching?.();
        stopWatching = undefined;
        lastTrack = null;
        setActivity(null);
    }
});
