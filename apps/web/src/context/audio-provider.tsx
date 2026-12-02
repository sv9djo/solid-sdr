import type {
  AudioStreamController,
  AudioStreamTxController,
  DaxIqAudioStreamController,
  DaxRxAudioStreamController,
  RemoteAudioTxStreamController,
} from "@repo/flexlib";
import { createMicrophones } from "@solid-primitives/devices";
import { ReactiveMap } from "@solid-primitives/map";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type ParentComponent,
  untrack,
} from "solid-js";
import { showToast } from "~/components/ui/toast";
import { DaxAudioSink } from "~/lib/dax-audio-sink";
import { DaxAudioTx } from "~/lib/dax-audio-tx";
import { DaxIqAudioSink } from "~/lib/dax-iq-audio-sink";
import { createPermission } from "~/lib/permission";
import { RemoteTxGain } from "~/lib/remote-tx-gain";
import { ycSetAudioBlocked, ycSetAudioPlayer } from "~/lib/yc-audio";
import { ycMixResume, ycMixSetSink, ycMixSetStream } from "~/lib/yc-mix";
import { ycTciSetStream } from "~/lib/yc-tci";
import { setYcTxGain } from "~/lib/yc-voice";
import { synchronizeMaps } from "~/lib/utils";
import { AudioContext } from "./audio";
import useFlexRadio from "./flexradio";
import { usePreferences } from "./preferences";
import { useRtc } from "./rtc";

export const AudioProvider: ParentComponent = (props) => {
  const { remoteAudioRxStream: rtcRemoteAudioRxStream, setRemoteAudioTxTrack } =
    useRtc();
  const { state, radio } = useFlexRadio();
  const { preferences } = usePreferences();
  const inputs = createMicrophones();
  const audioPermission = createPermission("microphone");

  const daxSinks = new ReactiveMap<number, DaxAudioSink>();
  const daxIqSinks = new ReactiveMap<number, DaxIqAudioSink>();
  const [daxTxController, setDaxTxController] =
    createSignal<AudioStreamTxController>();
  const [daxTxStream, setDaxTxStream] = createSignal<MediaStream | undefined>();
  const [remoteAudioTxStream, setRemoteAudioTxStream] = createSignal<
    MediaStream | undefined
  >();
  const [remoteAudioElement, setRemoteAudioElement] = createSignal<
    HTMLAudioElement | undefined
  >();
  const [remoteAudioRxStreamId, setRemoteAudioRxStreamId] = createSignal<
    string | undefined
  >();
  const [remoteAudioTxStreamId, setRemoteAudioTxStreamId] = createSignal<
    string | undefined
  >();
  const daxRxControllers = new ReactiveMap<
    number,
    DaxRxAudioStreamController
  >();
  const daxIqControllers = new ReactiveMap<
    number,
    DaxIqAudioStreamController
  >();

  const daxRxStreamIdsByChannel = new ReactiveMap<number, string>();
  const daxIqStreamIdsByChannel = new ReactiveMap<number, string>();

  createEffect(() =>
    batch(() => {
      const channels = new Map<number, string>();
      for (const stream of Object.values(state.status.audioStream).filter(
        (s) => s.clientHandle === state.clientHandleInt && s.type === "dax_rx",
      )) {
        if (stream.daxChannel !== undefined)
          channels.set(stream.daxChannel, stream.id);
      }
      synchronizeMaps(daxRxStreamIdsByChannel, channels);
    }),
  );

  createEffect(() =>
    batch(() => {
      const channels = new Map<number, string>();
      for (const stream of Object.values(state.status.audioStream).filter(
        (s) => s.clientHandle === state.clientHandleInt && s.type === "dax_iq",
      )) {
        if (stream.daxChannel !== undefined)
          channels.set(stream.daxChannel, stream.id);
      }
      synchronizeMaps(daxIqStreamIdsByChannel, channels);
    }),
  );

  // Prompt for microphone permission when any audio feature is enabled
  createEffect(() => {
    if (audioPermission() === "granted") return;
    const audioEnabled =
      preferences.remoteAudio.rx.enabled ||
      preferences.dax.tx.enabled ||
      Object.values(preferences.dax.rx).some((c) => c.enabled) ||
      Object.values(preferences.dax.iq).some((c) => c.enabled);
    if (!audioEnabled) return;
    navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
      for (const t of stream.getTracks()) t.stop();
    });
  });

  // Track which radio audio stream IDs belong to this client
  createEffect(() =>
    batch(() => {
      setRemoteAudioRxStreamId(
        Object.values(state.status.audioStream).find(
          (s) =>
            s.clientHandle === state.clientHandleInt &&
            s.type === "remote_audio_rx",
        )?.streamId,
      );
      setRemoteAudioTxStreamId(
        Object.values(state.status.audioStream).find(
          (s) =>
            s.clientHandle === state.clientHandleInt &&
            s.type === "remote_audio_tx",
        )?.streamId,
      );
    }),
  );

  // Play remote audio RX via programmatic Audio element (no JSX needed)
  createEffect(() => {
    const stream = rtcRemoteAudioRxStream();
    if (!stream) {
      setRemoteAudioElement(undefined);
      return;
    }
    const audio = new Audio();
    audio.autoplay = true;
    audio.setAttribute("playsinline", "");
    audio.srcObject = stream;
    setRemoteAudioElement(audio);
    // Youth Console 7.2.2: iPhone/iPad start audio only from a tap inside this frame, and a tap
    // on a plain area fires no "click" there: try on every tap or key until it plays, and show
    // "Tap for audio" while the browser holds it back.
    const unlockEvents = ["click", "touchend", "pointerup", "keydown"] as const;
    const stopListening = () => {
      for (const ev of unlockEvents) window.removeEventListener(ev, play, true);
    };
    const play = () => {
      ycMixResume();
      audio
        .play()
        .then(() => {
          ycSetAudioBlocked(false);
          stopListening();
        })
        .catch((e: unknown) => {
          if ((e as DOMException)?.name === "NotAllowedError") ycSetAudioBlocked(true);
          else console.error(e);
        });
    };
    const listen = () => {
      for (const ev of unlockEvents) window.addEventListener(ev, play, true);
    };
    listen();
    ycSetAudioPlayer(play);
    ycMixSetStream(audio, stream); // v8 SO2R: the console's mixer (ears, levels), idle until asked
    ycTciSetStream(stream); // v8 TCI audio through YC Link, idle until asked
    play();
    // Youth Console 8.2.5: an incoming phone call on iPhone/iPad pauses this audio (and the
    // browser's audio), and nothing started it again: the radio stayed silent until a reload.
    // Now a pause we did not ask for tries to play again at once and, if the browser wants a tap
    // first, shows "Tap for audio" and plays on the next tap or key. iOS can also leave the element
    // "playing" but silent after the call: coming back to the page there re-attaches the stream.
    let gone = false;
    const IOS =
      /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);
    let lastRestart = 0;
    const restart = (reattach: boolean) => {
      // at most once a second: while the call still holds the audio, each try is paused again
      if (gone || Date.now() - lastRestart < 1000) return;
      lastRestart = Date.now();
      if (reattach) {
        audio.srcObject = null;
        audio.srcObject = stream;
      }
      listen(); // the same handler is not added twice
      play();
    };
    const onPause = () => restart(false);
    let hiddenAt = 0;
    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt && Date.now() - hiddenAt > 1500;
      hiddenAt = 0;
      if (audio.paused) restart(false);
      else if (IOS && away) restart(true);
    };
    const onShow = () => audio.paused && restart(false);
    audio.addEventListener("pause", onPause);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onShow);
    window.addEventListener("focus", onShow);
    onCleanup(() => {
      gone = true;
      audio.removeEventListener("pause", onPause);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onShow);
      window.removeEventListener("focus", onShow);
      stopListening();
      ycSetAudioPlayer(undefined);
      ycMixSetStream(undefined, undefined);
      ycTciSetStream(undefined);
      audio.srcObject = null;
      setRemoteAudioElement(undefined);
    });
  });

  // Update output device when preference changes
  createEffect(() => {
    const audio = remoteAudioElement() as
      | (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> })
      | undefined;
    ycMixSetSink(preferences.remoteAudio.rx.outputDeviceId);
    if (!audio?.setSinkId) return;
    audio.setSinkId(preferences.remoteAudio.rx.outputDeviceId).catch(() => {});
  });

  // Create/destroy remote audio RX radio stream
  createEffect((promise?: Promise<AudioStreamController>) => {
    if (!state.clientHandle || !preferences.remoteAudio.rx.enabled) {
      return undefined;
    }
    if (remoteAudioRxStreamId()) {
      onCleanup(() =>
        promise?.then((stream) => radio()?.audioStream(stream.id)?.close()),
      );
      return promise;
    }
    return radio()?.createRemoteAudioRxStream({ compression: "OPUS" });
  });

  // Create/destroy remote audio TX radio stream
  createEffect((promise?: Promise<RemoteAudioTxStreamController>) => {
    if (
      !state.clientHandle ||
      !preferences.remoteAudio.rx.enabled ||
      !preferences.remoteAudio.tx.enabled
    ) {
      return undefined;
    }
    if (remoteAudioTxStreamId()) {
      onCleanup(() =>
        promise?.then((stream) => radio()?.audioStream(stream.id)?.close()),
      );
      return promise;
    }
    return radio()?.createRemoteAudioTxStream({ compression: "OPUS" });
  });

  // getUserMedia constraints for remote audio TX
  const preferredInputDevice = createMemo(() => {
    const constraints = {
      deviceId: preferences.remoteAudio.tx.inputDeviceId,
      autoGainControl: preferences.remoteAudio.tx.autoGainControl,
      echoCancellation: preferences.remoteAudio.tx.echoCancellation,
      noiseSuppression: preferences.remoteAudio.tx.noiseSuppression,
      voiceIsolation: preferences.remoteAudio.tx.voiceIsolation,
    } as MediaTrackConstraints;
    const device = inputs().find((d) => d.deviceId === constraints.deviceId);
    if (device) {
      constraints.deviceId = { exact: device.deviceId };
      constraints.groupId = { exact: device.groupId };
    }
    return constraints;
  });

  const [remoteTxGain, setRemoteTxGain] = createSignal<RemoteTxGain>();

  createEffect(() => {
    if (!remoteAudioTxStreamId()) return;
    const graph = new RemoteTxGain(untrack(() => state.status.radio.micLevel));
    setRemoteTxGain(graph);
    setYcTxGain(graph);
    setRemoteAudioTxStream(graph.stream);
    setRemoteAudioTxTrack(graph.stream.getAudioTracks()[0] ?? null);
    onCleanup(() => {
      setRemoteTxGain(undefined);
      setYcTxGain(undefined);
      setRemoteAudioTxStream(undefined);
      setRemoteAudioTxTrack(null);
      void graph.close();
    });
  });

  createEffect(() => {
    const graph = remoteTxGain();
    if (!graph) return;
    let active = true;
    const promise = navigator.mediaDevices.getUserMedia({
      audio: preferredInputDevice() ?? true,
    });
    promise
      .then((input) => {
        if (!active) {
          for (const track of input.getTracks()) track.stop();
          return;
        }
        return graph.setInput(input);
      })
      .catch((err) =>
        console.error("[audio] failed to get remote tx stream", err),
      );
    onCleanup(() => {
      active = false;
    });
  });

  createEffect(() => {
    const micLevel = state.status.radio.micLevel;
    if (!Number.isFinite(micLevel)) return;
    remoteTxGain()?.setMicLevel(micLevel);
  });

  // Create/destroy DAX RX radio streams for each channel
  for (let channel = 1; channel <= 16; channel++) {
    const daxChannel = channel;

    createEffect(() => {
      if (!state.clientHandle || !preferences.dax.rx[daxChannel]?.enabled)
        return;
      const promise = radio()?.createDaxRxAudioStream({ daxChannel });
      promise?.then((controller) =>
        daxRxControllers.set(daxChannel, controller),
      );
      onCleanup(() =>
        promise?.then((stream) => {
          // Use the captured daxChannel local, not stream.daxChannel: on
          // disconnect the store snapshot is already gone, so reading the
          // getter would throw FlexStateUnavailableError.
          daxRxControllers.delete(daxChannel);
          radio()?.audioStream(stream.id)?.close();
        }),
      );
    });

    createEffect(() => {
      const controller = daxRxControllers.get(daxChannel);
      if (!controller) return;
      const sink = new DaxAudioSink();
      sink.init().catch(console.error);
      const subscription = controller?.on("data", (event) => sink.play(event));
      daxSinks.set(daxChannel, sink);

      onCleanup(() => {
        subscription?.unsubscribe();
        daxSinks.delete(daxChannel);
        void sink.close().catch(console.error);
      });
    });

    createEffect(() => {
      const sink = daxSinks.get(daxChannel);
      if (!sink) return;
      sink
        .setOutputDevice(
          preferences.dax.rx[daxChannel]?.outputDeviceId ?? "default",
        )
        .catch(console.error);
    });

    createEffect(() => {
      const sink = daxSinks.get(daxChannel);
      if (!sink) return;
      sink.setChannelMode(
        preferences.dax.rx[daxChannel]?.channelMode ?? "both",
      );
    });

    createEffect(() => {
      daxRxControllers
        .get(daxChannel)
        ?.setRxGain(preferences.dax.rx[daxChannel].gain);
    });
  }

  // Create/destroy DAX IQ radio streams + sinks per channel
  for (let channel = 1; channel <= 4; channel++) {
    const iqChannel = channel;

    // Stream lifecycle: preference enabled flag drives create/close.
    // Initial sampleRate is read without tracking so subsequent rate changes
    // go through setSampleRate (in the rate-sync effect below) instead of
    // tearing the stream down and recreating it.
    createEffect(() => {
      if (!state.clientHandle || !preferences.dax.iq[iqChannel]?.enabled)
        return;
      const initialRate = untrack(
        () => preferences.dax.iq[iqChannel].sampleRate,
      );
      const promise = radio()?.createDaxIqStream({
        daxIqChannel: iqChannel,
        sampleRate: initialRate,
      });
      promise?.then((controller) =>
        daxIqControllers.set(iqChannel, controller),
      );
      onCleanup(() =>
        promise?.then((stream) => {
          // Use the captured daxChannel local, not stream.daxChannel: on
          // disconnect the store snapshot is already gone, so reading the
          // getter would throw FlexStateUnavailableError.
          daxIqControllers.delete(iqChannel);
          radio()?.audioStream(stream.id)?.close();
        }),
      );
    });

    // Sink lifecycle: tied to the configured sample rate (changing rate
    // recreates the sink because AudioContext can't change rate post-construction).
    createEffect(() => {
      const rate = preferences.dax.iq[iqChannel]?.sampleRate;
      if (!rate) return;
      const controller = daxIqControllers.get(iqChannel);
      if (!controller) return;
      const sink = new DaxIqAudioSink({ sampleRate: rate });
      sink.init().catch(console.error);
      const subscription = controller?.on("data", (event) => sink.play(event));
      daxIqSinks.set(iqChannel, sink);

      onCleanup(() => {
        subscription?.unsubscribe();
        daxIqSinks.delete(iqChannel);
        void sink.close().catch(console.error);
      });
    });

    // Output device sync
    createEffect(() => {
      const sink = daxIqSinks.get(iqChannel);
      if (!sink) return;
      sink
        .setOutputDevice(preferences.dax.iq[iqChannel].outputDeviceId)
        .catch(console.error);
    });

    // Sample rate sync — push the preference rate to the radio when it differs.
    createEffect(() => {
      const streamId = daxIqStreamIdsByChannel.get(iqChannel);
      if (!streamId) return;
      const stream = state.status.audioStream[streamId];
      if (!stream) return;
      const desired = preferences.dax.iq[iqChannel]?.sampleRate;
      if (!desired || stream.daxIqRate === desired) return;
      const controller = daxIqControllers.get(iqChannel);
      if (controller) {
        (controller as DaxIqAudioStreamController)
          .setSampleRate(desired)
          .catch(console.error);
      }
    });
  }

  // getUserMedia constraints for DAX TX
  const preferredDaxInputDevice = createMemo(() => {
    const constraints = {
      deviceId: preferences.dax.tx.inputDeviceId,
      autoGainControl: preferences.dax.tx.autoGainControl,
      echoCancellation: preferences.dax.tx.echoCancellation,
      noiseSuppression: preferences.dax.tx.noiseSuppression,
      voiceIsolation: preferences.dax.tx.voiceIsolation,
      latency: 0,
      channelCount: 2,
    } as MediaTrackConstraints;
    const device = inputs().find((d) => d.deviceId === constraints.deviceId);
    if (device) {
      constraints.deviceId = { exact: device.deviceId };
      constraints.groupId = { exact: device.groupId };
    }
    return constraints;
  });

  // Create/destroy DAX TX radio stream controller
  createEffect(() => {
    if (!state.clientHandle || !preferences.dax.tx.enabled) return;
    const promise = radio()?.createDaxTxAudioStream();
    promise?.then(setDaxTxController);
    onCleanup(() => {
      setDaxTxController(undefined);
      promise?.then((controller) => controller.close().catch(() => {}));
    });
  });

  // Capture microphone for DAX TX and start DaxAudioTx
  const [daxTxInstance, setDaxTxInstance] = createSignal<
    DaxAudioTx | undefined
  >();

  createEffect((lastCleanupPromise: Promise<void>) => {
    const controller = daxTxController();
    if (!controller) return Promise.resolve();

    const constraints = {
      audio: { ...preferredDaxInputDevice() },
    };

    const streamPromise = lastCleanupPromise.then(() =>
      navigator.mediaDevices.getUserMedia(constraints),
    );

    const daxPromise = streamPromise.then(async (stream) => {
      setDaxTxStream(stream);
      const tx = new DaxAudioTx(
        controller,
        preferences.dax.tx.reducedBandwidth,
        stream,
        preferences.dax.tx.channelMode,
      );
      await tx.start();
      setDaxTxInstance(tx);
      return tx;
    });

    Promise.all([streamPromise, daxPromise]).catch((error) => {
      const description =
        error.name === "OverconstrainedError"
          ? `Constraint not satisfied: ${error.constraint}`
          : String(error);
      showToast({
        title: "Failed to start DAX TX",
        description,
        variant: "error",
      });
    });

    const { promise: cleanupPromise, resolve } = Promise.withResolvers<void>();

    onCleanup(() => {
      setDaxTxInstance(undefined);
      daxPromise.then((tx) => tx?.close().catch(console.error));
      streamPromise.then((stream) => {
        setDaxTxStream(undefined);
        for (const t of stream.getTracks()) t.stop();
        resolve();
      });
    });

    return cleanupPromise;
  }, Promise.resolve());

  // Sync channel mode to running DaxAudioTx instance
  createEffect(() => {
    daxTxInstance()?.setChannelMode(preferences.dax.tx.channelMode);
  });

  return (
    <AudioContext.Provider
      value={{
        daxSinks,
        daxIqSinks,
        daxTxStream,
        remoteAudioTxStream,
        remoteAudioRxStream: () => rtcRemoteAudioRxStream() ?? undefined,
      }}
    >
      {props.children}
    </AudioContext.Provider>
  );
};
