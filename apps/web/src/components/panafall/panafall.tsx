import { createMousePosition } from "@solid-primitives/mouse";
import { createPointerListeners } from "@solid-primitives/pointer";
import { createWindowSize } from "@solid-primitives/resize-observer";
import { debounce } from "@solid-primitives/scheduled";
import {
  batch,
  type ComponentProps,
  createEffect,
  createSignal,
  For,
  type JSX,
  onCleanup,
  Show,
  splitProps,
  type ValidComponent,
} from "solid-js";
import { createStore } from "solid-js/store";
import { useControls } from "~/context/controls";
import useFlexRadio from "~/context/flexradio";
import { usePanafall } from "~/context/panafall";
import { usePreferences } from "~/context/preferences";
import { ycRestricted } from "~/lib/yc-role";
import {
  cn,
  frequencyToLabel,
  roundToDecimals,
  roundToDevicePixels,
} from "~/lib/utils";
import MaterialSymbolsAddCommentOutlineRounded from "~icons/material-symbols/add-comment-outline-rounded";
import ArrowCollapseHorizontal from "~icons/mdi/arrow-collapse-horizontal";
import ArrowExpandHorizontal from "~icons/mdi/arrow-expand-horizontal";
import MdiFilterPlus from "~icons/mdi/filter-plus";
import { LicenseGate } from "../license-gate";
import { CreateProfileDialog } from "../settings/profile-settings";
import { Button } from "../ui/button";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuPortal,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../ui/context-menu";
import { Resizable, ResizablePanel } from "../ui/resizable";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { PanafallControl } from "./controls";
import { Panadapter } from "./panadapter";
import { Scale } from "./scale";
import { Waterfall } from "./waterfall";

type PanafallButtonProps<T extends ValidComponent = "button"> = ComponentProps<
  typeof TooltipTrigger<T>
> &
  ComponentProps<typeof Button<T>> & {
    tooltip?: JSX.Element;
    class?: JSX.ElementClass;
  };

export function PanafallButton(props: PanafallButtonProps) {
  const [local, others] = splitProps(props, ["class", "tooltip"]);
  return (
    <Tooltip>
      <TooltipTrigger
        as={Button}
        size="icon"
        variant="ghost"
        class={cn(
          "aspect-square fancy-bg-background size-control pointer-coarse:border pointer-coarse:[&_svg]:size-6",
          local.class,
        )}
        {...others}
      />
      <Show when={local.tooltip}>
        <TooltipContent>{local.tooltip}</TooltipContent>
      </Show>
    </Tooltip>
  );
}

type PanafallToggleButtonProps = ComponentProps<typeof TooltipTrigger> &
  ComponentProps<typeof Toggle> & {
    tooltip?: JSX.Element;
    class?: JSX.ElementClass;
  };

export function PanafallToggleButton(props: PanafallToggleButtonProps) {
  const [local, others] = splitProps(props, ["class", "tooltip"]);
  return (
    <Tooltip>
      <TooltipTrigger
        as={Toggle}
        size="icon"
        variant="ghost"
        class={cn(
          "aspect-square size-control pointer-coarse:border fancy-bg-background data-pressed:fancy-bg-primary data-pressed:text-primary-foreground pointer-coarse:text-xl",
          local.class,
        )}
        {...others}
      />
      <Show when={local.tooltip}>
        <TooltipContent>{local.tooltip}</TooltipContent>
      </Show>
    </Tooltip>
  );
}

export function Panafall(props: { index: number }) {
  const { preferences, setPreferences } = usePreferences();
  const { radio, state } = useFlexRadio();
  const [clickRef, setClickRef] = createSignal<HTMLElement>();
  const [createProfile, setCreateProfile] = createSignal(false);

  const [dragState, setDragState] = createStore({
    down: false,
    dragging: false,
    downX: 0,
    originX: 0,
    originFreq: 0,
  });
  const pos = createMousePosition(() => clickRef() ?? window);
  const windowSize = createWindowSize();

  const {
    panadapter,
    waterfall,
    panadapterController,
    waterfallController,
    pxPerMHz,
    pxToMHz,
    mhzToPx,
    xToFreq,
    clientXToCellX,
    visibleInsets,
    setPanafallControlsRef,
    panadapterWrapperSize,
    setPanafallPortalRef,
    panafallPortalRef,
    dragOffset,
    setDragOffset,
    clickTuneAt,
  } = usePanafall();

  /** Cell-local mouse x, converted once per position change. */
  const cellPosX = () => clientXToCellX(pos.x);

  const { dispatch } = useControls();

  createEffect(
    (lastSize: { width: number; height: number }) => {
      if (
        windowSize.width !== lastSize.width ||
        windowSize.height !== lastSize.height
      ) {
        batch(() => {
          setDragState({
            down: false,
            dragging: false,
            downX: 0,
            originX: 0,
            originFreq: 0,
          });
          setDragOffset(0);
        });
      }
      return { ...windowSize };
    },
    { width: 0, height: 0 },
  );

  const _setPanCenter = (newCenter: number) => {
    newCenter = parseFloat(newCenter.toFixed(6));
    if (newCenter === panadapter()?.centerFrequencyMHz) {
      if (!dragState.down) setDragState("originX", 0);
      return;
    }
    panadapterController()?.setCenterFrequency(newCenter);
  };

  // eslint-disable-next-line solid/reactivity
  const _setPanCenterDebounced = debounce(_setPanCenter, 100);

  const setPanCenter = (newCenter: number, debounce: boolean = false) => {
    if (debounce) {
      return _setPanCenterDebounced(newCenter);
    }
    _setPanCenterDebounced.clear();
    return _setPanCenter(newCenter);
  };

  const fitPanadapterToPanafallBounds = () => {
    const pan = panadapter();
    const { left: boundsLeft, width: boundsWidth } = visibleInsets();

    const fullWidth = panadapterWrapperSize.width;
    if (!fullWidth) return;
    const currentCenter = pan.centerFrequencyMHz;
    const currentBandwidth = pan.bandwidthMHz;

    const targetBandwidth = (currentBandwidth * fullWidth) / boundsWidth;
    const targetMhzPerPixel = targetBandwidth / fullWidth;
    const boundsCenterX = boundsLeft + boundsWidth / 2;
    const targetCenter =
      currentCenter - (boundsCenterX - fullWidth / 2) * targetMhzPerPixel;

    panadapterController().update({
      centerFrequencyMHz: targetCenter,
      bandwidthMHz: targetBandwidth,
    });
  };

  const expandPanafallBoundsToFullPanadapter = () => {
    const pan = panadapter();
    const { left: boundsLeft, width: boundsWidth } = visibleInsets();

    const fullWidth = panadapterWrapperSize.width;
    if (!fullWidth) return;
    const currentCenter = pan.centerFrequencyMHz;
    const currentBandwidth = pan.bandwidthMHz;
    const mhzPerPixel = currentBandwidth / fullWidth;
    const boundsRight = boundsLeft + boundsWidth;
    const boundedLeftFrequency =
      currentCenter + (boundsLeft - fullWidth / 2) * mhzPerPixel;
    const boundedRightFrequency =
      currentCenter + (boundsRight - fullWidth / 2) * mhzPerPixel;

    const targetBandwidth = boundedRightFrequency - boundedLeftFrequency;
    const targetCenter = (boundedLeftFrequency + boundedRightFrequency) / 2;

    panadapterController().update({
      centerFrequencyMHz: targetCenter,
      bandwidthMHz: targetBandwidth,
    });
  };

  const finalizeDrag = (event: PointerEvent) => {
    if (event.button !== 0 && event.type !== "pointerleave") return;
    if (!dragState.down) return;
    batch(() => {
      setDragState("down", false);
      if (!dragState.dragging) {
        setDragState("originX", 0);
        return;
      }
      setDragState("dragging", false);
      if (!preferences.smoothScroll) {
        setDragState("originX", 0);
        return;
      }
      const newOffset = clientXToCellX(event.x) - dragState.originX;
      const freq = dragState.originFreq - pxToMHz(newOffset);
      setPanCenter(freq);
    });
  };

  createPointerListeners({
    target: clickRef,
    onDown({ button, x, pointerId }) {
      if (button !== 0) return; // Only left mouse button
      // Youth Console 8 (10-25): keep the pointer for the whole drag. Without it a spot label,
      // the slice flag or a TNF sliding under the cursor counts as leaving, and the drag stops.
      try {
        clickRef()?.setPointerCapture(pointerId);
      } catch {}

      setDragState({
        down: true,
        downX: clientXToCellX(x),
        originFreq: panadapter()?.centerFrequencyMHz,
      });
    },
    onMove(event) {
      if (!dragState.down || pinch) return;
      if (!dragState.dragging) {
        // Youth Console 8 (11-09): a hand never holds the mouse still. Without this dead zone one
        // pixel of jitter inside a (double) click started a pan drag, the pan moved under the
        // pointer and the double click then tuned beside the signal.
        if (Math.abs(clientXToCellX(event.x) - dragState.downX) < 5) return;
        // Carry on from a translate still on screen; a stale originX from an earlier drag made
        // the pan jump by kHz.
        setDragState({
          dragging: true,
          originX: dragState.downX - dragOffset(),
        });
      }
      const newOffset = clientXToCellX(event.x) - dragState.originX;
      const freq = dragState.originFreq - pxToMHz(newOffset);
      if (preferences.smoothScroll) {
        setDragOffset(newOffset);
      }
      setPanCenter(freq, preferences.smoothScroll);
    },
    onUp: finalizeDrag,
    onLeave: finalizeDrag,
  });

  // ---- Youth Console 7.2.2: SmartSDR-style zoom ----
  // Drag left/right on the frequency scale (right = in, left = out), pinch with two fingers on a
  // touch screen, or Ctrl+wheel (also a trackpad pinch): the frequency under the pointer stays put.
  let zoomPending: { bw: number; anchorFreq: number; anchorX: number } | undefined;
  let zoomTimer: ReturnType<typeof setTimeout> | undefined;
  let zoomSentAt = 0;
  const sendZoom = () => {
    zoomTimer = undefined;
    const z = zoomPending;
    zoomPending = undefined;
    const ctrl = panadapterController();
    const width = panadapterWrapperSize.width;
    if (!z || !ctrl || !width) return;
    const min = ctrl.minBandwidthMHz > 0 ? ctrl.minBandwidthMHz : 0.001;
    const max = ctrl.maxBandwidthMHz > 0 ? ctrl.maxBandwidthMHz : 14;
    const bw = Math.min(max, Math.max(min, z.bw));
    const center = z.anchorFreq - (z.anchorX / width - 0.5) * bw;
    zoomSentAt = Date.now();
    void ctrl
      .update({ centerFrequencyMHz: parseFloat(center.toFixed(6)), bandwidthMHz: bw })
      .catch((e) => console.warn("[yc] zoom", e));
  };
  /** Zooms to bandwidth bw (MHz) keeping anchorFreq at cell x anchorX; at most ~12 commands a second. */
  const zoomTo = (bw: number, anchorFreq: number, anchorX: number) => {
    if (!Number.isFinite(bw) || bw <= 0) return;
    zoomPending = { bw, anchorFreq, anchorX };
    if (zoomTimer) return;
    zoomTimer = setTimeout(sendZoom, Math.max(0, 80 - (Date.now() - zoomSentAt)));
  };
  const onScaleZoomDrag = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const bw0 = panadapter()?.bandwidthMHz;
    if (!bw0) return;
    const anchorX = clientXToCellX(e.clientX);
    const anchorFreq = xToFreq(anchorX);
    const x0 = e.clientX;
    const y0 = e.clientY;
    let zooming = false;
    const move = (m: PointerEvent) => {
      const dx = m.clientX - x0;
      if (!zooming) {
        if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(m.clientY - y0)) return;
        zooming = true;
      }
      zoomTo(bw0 * 2 ** (-dx / 120), anchorFreq, anchorX);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  // Two fingers on the panadapter or waterfall: pinch zoom (one finger still drags as before).
  const touches = new Map<number, number>();
  let pinch: { dist: number; bw: number; anchorFreq: number; anchorX: number } | undefined;
  const pinchDist = () => {
    const xs = [...touches.values()];
    return Math.abs(xs[0] - xs[1]);
  };
  createEffect(() => {
    const el = clickRef();
    if (!el) return;
    const down = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      touches.set(e.pointerId, e.clientX);
      if (touches.size !== 2) return;
      const xs = [...touches.values()];
      const anchorX = clientXToCellX((xs[0] + xs[1]) / 2);
      const bw = panadapter()?.bandwidthMHz;
      pinch = bw ? { dist: Math.max(pinchDist(), 20), bw, anchorFreq: xToFreq(anchorX), anchorX } : undefined;
      // The first finger's pan drag stops here.
      batch(() => {
        setDragState({ down: false, dragging: false, originX: 0 });
        setDragOffset(0);
      });
    };
    const move = (e: PointerEvent) => {
      if (!touches.has(e.pointerId)) return;
      touches.set(e.pointerId, e.clientX);
      if (pinch && touches.size === 2) zoomTo(pinch.bw * (pinch.dist / Math.max(pinchDist(), 20)), pinch.anchorFreq, pinch.anchorX);
    };
    const end = (e: PointerEvent) => {
      touches.delete(e.pointerId);
      if (touches.size < 2) pinch = undefined;
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    onCleanup(() => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", end);
      el.removeEventListener("pointercancel", end);
    });
  });
  onCleanup(() => clearTimeout(zoomTimer));

  const updateScroll = (prevCenter: number, newCenter: number) => {
    if (dragOffset() === 0) {
      return;
    }
    const deltaPx = mhzToPx(newCenter - prevCenter);
    let offset =
      preferences.smoothScroll && dragState.down ? dragOffset() + deltaPx : 0;
    let originX = dragState.down ? dragState.originX - deltaPx : 0;
    if (Math.abs(deltaPx) > (panadapterWrapperSize.width ?? 0)) {
      // this typically happens when changing bands
      offset = 0;
      originX = (panadapterWrapperSize.width ?? 0) / 2;
    }
    batch(() => {
      setDragOffset(offset);
      setDragState({ originX, originFreq: newCenter });
    });
  };

  createEffect((prev?: { center?: number; pxPerMHz?: number }) => {
    const prevCenter = prev?.center;
    const prevPxPerMHz = prev?.pxPerMHz;
    const newCenter = panadapter()?.centerFrequencyMHz;
    if (prevPxPerMHz !== pxPerMHz()) {
      // bandwidth changed or screen resize
      setDragOffset(0);
    } else if (prevCenter && newCenter && prevCenter !== newCenter) {
      updateScroll(prevCenter, newCenter);
    }
    return { center: newCenter, pxPerMHz: pxPerMHz() };
  });

  return (
    <div class="relative size-full overflow-clip">
      <div
        class="absolute inset-0 overflow-visible bg-background"
        ref={setPanafallPortalRef}
        style={{
          "--drag-offset": `${dragOffset()}px`,
        }}
      >
        <Show when={panadapter()}>
          {(pan) => (
            <>
              <Show when={radio()}>
                {(radio) => (
                  <CreateProfileDialog
                    radio={radio()}
                    kind="global"
                    open={createProfile()}
                    onOpenChange={setCreateProfile}
                  />
                )}
              </Show>
              <div class="relative size-full overflow-visible select-none">
                <Resizable
                  class="size-full overflow-visible select-none"
                  orientation="vertical"
                  sizes={preferences.panadapterSizes[props.index]}
                  initialSizes={[0.25, 0.75]}
                  onSizesChange={(sizes) => {
                    if (sizes?.length !== 2) return;
                    const cellHeight = panafallPortalRef()?.clientHeight ?? 0;
                    if (!cellHeight) return;
                    const targetHeight = roundToDevicePixels(
                      sizes[0] * cellHeight,
                    );
                    const panHeight = roundToDecimals(
                      targetHeight / cellHeight,
                      6,
                    );
                    if (
                      Number.isNaN(panHeight) ||
                      panHeight ===
                        preferences.panadapterSizes[props.index]?.[0]
                    ) {
                      return;
                    }
                    setPreferences("panadapterSizes", props.index, [
                      panHeight,
                      1 - panHeight,
                    ]);
                  }}
                >
                  <ResizablePanel
                    class="overflow-clip select-none"
                    minSize="16px"
                  >
                    <Panadapter
                      pan={pan()}
                      waterfall={waterfall()}
                      controller={panadapterController()}
                    />
                  </ResizablePanel>
                  <Scale pan={pan()} onZoomDrag={onScaleZoomDrag} />
                  <ResizablePanel class="overflow-clip select-none">
                    <Show when={waterfall()}>
                      <Waterfall
                        pan={pan()}
                        waterfall={waterfall()}
                        controller={waterfallController()}
                      />
                    </Show>
                  </ResizablePanel>
                </Resizable>
                <ContextMenu>
                  <ContextMenuTrigger
                    classList={{
                      "cursor-grabbing": dragState.dragging,
                      "cursor-crosshair": !dragState.dragging,
                    }}
                    class="absolute inset-0 select-none touch-none"
                    onWheel={(e: WheelEvent) => {
                      // Ctrl+wheel and a trackpad pinch (the browser adds Ctrl) zoom.
                      if (e.ctrlKey && e.deltaY) {
                        e.preventDefault();
                        const bw = panadapter()?.bandwidthMHz;
                        const x = clientXToCellX(e.clientX);
                        if (bw) zoomTo(bw * Math.exp(Math.max(-1, Math.min(1, e.deltaY * 0.01))), xToFreq(x), x);
                        return;
                      }
                      // Solid binds the handler once, so read the preference on every turn.
                      if (!preferences.mousewheelTuning || !e.deltaY) return;
                      e.preventDefault();
                      const delta = (
                        preferences.invertMousewheelTuning
                          ? e.deltaY < 0
                          : e.deltaY > 0
                      )
                        ? 1
                        : -1;
                      dispatch({
                        target: "slice.frequency",
                        op: "adjust",
                        delta,
                      });
                    }}
                    onDblClick={(e: PointerEvent) => {
                      if (dragState.dragging) return;
                      setDragState("originX", 0);
                      clickTuneAt(e.clientX);
                    }}
                    ref={setClickRef}
                  />
                  <ContextMenuPortal>
                    <ContextMenuContent>
                      <ContextMenuGroup>
                        <ContextMenuItem
                          class="pl-8"
                          onSelect={() => {
                            radio()?.requestSlice({
                              panadapterStreamId: pan().streamId,
                              frequencyMHz: roundToDecimals(
                                xToFreq(cellPosX()),
                                3,
                              ),
                            });
                          }}
                        >
                          <div class="absolute left-2 flex size-3.5 items-center justify-center">
                            <MaterialSymbolsAddCommentOutlineRounded />
                          </div>
                          Create Slice at{" "}
                          {`${roundToDecimals(xToFreq(cellPosX()), 3)}`} MHz
                        </ContextMenuItem>
                        <ContextMenuItem
                          class="pl-8"
                          onSelect={() => {
                            radio()?.createTnf(
                              roundToDecimals(xToFreq(cellPosX()), 6),
                            );
                          }}
                        >
                          <div class="absolute left-2 flex size-3.5 items-center justify-center">
                            <MdiFilterPlus />
                          </div>
                          {`Create TNF at ${Math.round(xToFreq(cellPosX()) * 1_000_000).toLocaleString("de-DE")} Hz`}
                        </ContextMenuItem>
                      </ContextMenuGroup>
                      {/* Youth Console 7.2.2: global profiles and auto-save are the admin's. */}
                      <Show when={!ycRestricted()}>
                      <ContextMenuSeparator />
                      <ContextMenuGroup>
                        <ContextMenuSub overlap>
                          <ContextMenuSubTrigger>Profile</ContextMenuSubTrigger>
                          <ContextMenuPortal>
                            <ContextMenuSubContent>
                              <ContextMenuGroup>
                                <Show
                                  when={state.status.radio.profileGlobalList.find(
                                    (profile) =>
                                      profile ===
                                      state.status.radio.profileGlobalSelection,
                                  )}
                                >
                                  {(profile) => (
                                    <ContextMenuItem
                                      onSelect={() =>
                                        radio()?.saveGlobalProfile(profile())
                                      }
                                    >
                                      {`Save ${profile()}`}
                                    </ContextMenuItem>
                                  )}
                                </Show>
                                <ContextMenuItem
                                  onSelect={() => setCreateProfile(true)}
                                >
                                  Create New...
                                </ContextMenuItem>
                              </ContextMenuGroup>
                              <ContextMenuSeparator />
                              <ContextMenuGroup>
                                <ContextMenuCheckboxItem
                                  checked={state.status.radio.profileAutoSave}
                                  onChange={(checked) => {
                                    radio()?.setProfileAutoSave(checked);
                                  }}
                                >
                                  Enable Profile Auto-Save
                                </ContextMenuCheckboxItem>
                              </ContextMenuGroup>
                              <ContextMenuSeparator />
                              <ContextMenuRadioGroup
                                value={
                                  state.status.radio.profileGlobalSelection
                                }
                                onChange={(profile) =>
                                  radio()?.loadGlobalProfile(profile)
                                }
                              >
                                <For
                                  each={Array.from(
                                    state.status.radio.profileGlobalList,
                                  )}
                                >
                                  {(profile) => (
                                    <ContextMenuRadioItem value={profile}>
                                      {profile}
                                    </ContextMenuRadioItem>
                                  )}
                                </For>
                              </ContextMenuRadioGroup>
                            </ContextMenuSubContent>
                          </ContextMenuPortal>
                        </ContextMenuSub>
                      </ContextMenuGroup>
                      </Show>
                      <ContextMenuSeparator />
                      <ContextMenuGroup>
                        <ContextMenuCheckboxItem
                          checked={state.status.radio.tnfEnabled}
                          onChange={(checked) => {
                            radio()?.setTnfEnabled(checked);
                          }}
                        >
                          Globally Enable TNFs
                        </ContextMenuCheckboxItem>
                        <ContextMenuSeparator />
                        <ContextMenuCheckboxItem
                          checked={preferences.showTuningGuide}
                          onChange={(checked) => {
                            setPreferences("showTuningGuide", checked);
                          }}
                        >
                          Show Tuning Guide
                        </ContextMenuCheckboxItem>
                        <ContextMenuCheckboxItem
                          checked={preferences.spots.enabled}
                          onChange={(checked) => {
                            setPreferences("spots", "enabled", checked);
                          }}
                        >
                          Show Spots
                        </ContextMenuCheckboxItem>
                        <LicenseGate feature="PANADAPTER_VISUALS">
                          <ContextMenuCheckboxItem
                            checked={preferences.showDisplayMarkers}
                            onChange={(checked) => {
                              setPreferences("showDisplayMarkers", checked);
                            }}
                          >
                            Show Band Plan
                          </ContextMenuCheckboxItem>
                        </LicenseGate>
                        <ContextMenuCheckboxItem
                          checked={preferences.showTxFilterInPan}
                          onChange={(checked) => {
                            setPreferences("showTxFilterInPan", checked);
                          }}
                        >
                          Show TX Filter
                        </ContextMenuCheckboxItem>
                      </ContextMenuGroup>
                    </ContextMenuContent>
                  </ContextMenuPortal>
                </ContextMenu>
              </div>
              <PanafallControl>
                <div class="absolute bottom-2 left-2 grid grid-cols-2 gap-1 text-xs">
                  <PanafallToggleButton
                    pressed={pan().isBandZoomOn}
                    onChange={(pressed) =>
                      panadapterController()?.setBandZoom(pressed)
                    }
                    tooltip="Band Zoom"
                  >
                    B
                  </PanafallToggleButton>
                  <PanafallToggleButton
                    pressed={pan().isSegmentZoomOn}
                    onChange={(pressed) =>
                      panadapterController()?.setSegmentZoom(pressed)
                    }
                    tooltip="Segment Zoom"
                  >
                    S
                  </PanafallToggleButton>
                  <PanafallButton
                    disabled={pan().bandwidthMHz >= pan().maxBandwidthMHz}
                    onClick={() => {
                      const ctrl = panadapterController();
                      const newBandwidth = Math.min(
                        ctrl.bandwidthMHz * 2,
                        ctrl.maxBandwidthMHz,
                      );
                      ctrl.setBandwidth(newBandwidth);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      fitPanadapterToPanafallBounds();
                    }}
                    tooltip={
                      <>
                        Zoom Out (from {frequencyToLabel(pan().bandwidthMHz)} to{" "}
                        {frequencyToLabel(
                          Math.min(
                            pan().bandwidthMHz * 2,
                            pan().maxBandwidthMHz,
                          ),
                        )}
                        )
                      </>
                    }
                  >
                    <ArrowCollapseHorizontal />
                  </PanafallButton>
                  <PanafallButton
                    disabled={pan().bandwidthMHz <= pan().minBandwidthMHz}
                    onClick={() => {
                      const ctrl = panadapterController();
                      const newBandwidth = Math.max(
                        ctrl.bandwidthMHz / 2,
                        ctrl.minBandwidthMHz,
                      );
                      ctrl.setBandwidth(newBandwidth);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      expandPanafallBoundsToFullPanadapter();
                    }}
                    tooltip={
                      <>
                        Zoom In (from {frequencyToLabel(pan().bandwidthMHz)} to{" "}
                        {frequencyToLabel(
                          Math.max(
                            pan().bandwidthMHz / 2,
                            pan().minBandwidthMHz,
                          ),
                        )}
                        )
                      </>
                    }
                  >
                    <ArrowExpandHorizontal />
                  </PanafallButton>
                </div>
              </PanafallControl>
              <Show
                when={
                  preferences.showTuningGuide &&
                  pos.sourceType === "mouse" &&
                  pos.isInside
                }
              >
                <div
                  class="absolute inset-y-0 w-px translate-x-(--cursor-x) pointer-events-none will-change-transform pointer-coarse:hidden z-(--z-chrome)"
                  classList={{
                    "backdrop-invert-100":
                      preferences.enableTransparencyEffects,
                    "border-x border-l-foreground border-r-background opacity-75":
                      !preferences.enableTransparencyEffects,
                  }}
                  style={{
                    "--cursor-x": `${cellPosX()}px`,
                    "--cursor-y": `${pos.y}px`,
                  }}
                >
                  <div class="absolute border rounded-md fancy-bg-popover py-1 px-2 text-xs top-4 translate-y-(--cursor-y) pointer-events-none -translate-x-1/2 whitespace-nowrap font-mono z-(--z-chrome) shadow shadow-black">
                    {`${Math.round(xToFreq(cellPosX()) * 1_000_000).toLocaleString("de-DE")} Hz`}
                  </div>
                </div>
              </Show>
            </>
          )}
        </Show>
      </div>
      <div
        ref={setPanafallControlsRef}
        class="absolute top-0 left-(--cell-inset-left) right-(--cell-inset-right) bottom-(--cell-inset-bottom) pointer-events-none *:pointer-events-auto transition-[left,right] duration-200 ease-linear"
      />
    </div>
  );
}
